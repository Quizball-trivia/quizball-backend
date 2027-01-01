/**
 * A solo quiz about the podcast: one attempt each, the result of every answer at once, and a leaderboard (most right,
 * then fastest). Questions are handed out one at a time on the server's clock, so leaving and coming back neither
 * stops the clock nor gives a second look; a question's answer and clip leave the server only once it is settled.
 */
import { getOrLoadJson } from '../../core/json-cache.js';
import { ConflictError, NotFoundError } from '../../core/errors.js';
import { podcastQuizRepo, type PodcastQuizRepo, type QuizRow, type RunRow } from './podcast-quiz.repo.js';
import { ANSWER_SECONDS, publicQuestion, settle, solution, type Answer } from './podcast-quiz.rules.js';
import type { PodcastQuizBoard, PodcastQuizOverview, PodcastQuizQuestionView, PodcastQuizResult } from './podcast-quiz.schemas.js';

const BOARD_ROWS = 100;
/** Fewer answers than this say nothing about a question. */
const SHARE_MIN = 5;
const SHARE_CACHE_SECONDS = 30;

type Share = { index: number; answered: number; right: number };
interface Deps { repo: PodcastQuizRepo; cachedShares: (slug: string, load: () => Promise<Share[]>) => Promise<Share[]> }

export function createPodcastQuizService({ repo, cachedShares }: Deps) {
  async function quizOf(slug: string, tx?: Parameters<PodcastQuizRepo['openQuiz']>[1]): Promise<QuizRow> {
    const quiz = await repo.openQuiz(slug, tx);
    if (!quiz) throw new NotFoundError('No such quiz');
    return quiz;
  }

  async function youOf(slug: string, userId: string, run: RunRow) {
    return {
      answered: run.answers.length,
      correct: run.correct,
      time_ms: run.time_ms,
      done: run.done,
      results: run.answers.map((a) => a.ok),
      rank: run.done ? (await repo.place(slug, userId))?.rank ?? null : null,
    };
  }

  return {
    async overview(slug: string, userId: string | null): Promise<PodcastQuizOverview> {
      const quiz = await quizOf(slug);
      const [players, run] = await Promise.all([repo.players(slug), userId ? repo.run(slug, userId) : null]);
      return {
        slug, title: quiz.title, total: quiz.questions.length, seconds: ANSWER_SECONDS, players,
        you: run && userId ? await youOf(slug, userId, run) : null,
      };
    },

    /** Opens the player's next question, or returns the one already open with the time it has left. */
    async question(slug: string, userId: string, index: number): Promise<PodcastQuizQuestionView> {
      await quizOf(slug);
      return repo.withTx(async (tx) => {
        if (index === 0) await repo.createRun(tx, slug, userId);
        // Read only now: from the first run on, a reload can no longer swap the questions.
        const quiz = await quizOf(slug, tx);
        const run = await repo.lockRun(tx, slug, userId);
        const q = quiz.questions[index];
        if (!run || !q || run.done || run.answers.length !== index) throw new ConflictError('That is not your next question');
        if (run.open_ms == null) await repo.openQuestion(tx, run.id);
        return {
          index, total: quiz.questions.length, ...publicQuestion(run.id, q),
          left_ms: Math.max(0, Math.round(ANSWER_SECONDS * 1000 - (run.open_ms ?? 0))),
        };
      });
    },

    /** Settles the open question. Sent again (a lost reply), it returns the first result and changes nothing. */
    async answer(slug: string, userId: string, index: number, answer: Answer): Promise<PodcastQuizResult> {
      const quiz = await quizOf(slug);
      const q = quiz.questions[index];
      const run = await repo.withTx(async (tx) => {
        const locked = await repo.lockRun(tx, slug, userId);
        if (!locked || !q) throw new ConflictError('That is not your open question');
        if (index < locked.answers.length) return locked;
        if (index > locked.answers.length || locked.open_ms == null) throw new ConflictError('That is not your open question');
        const settled = settle(locked.id, q, answer, locked.open_ms);
        const last = index === quiz.questions.length - 1;
        await repo.settle(tx, locked.id, settled, last);
        return {
          ...locked, answers: [...locked.answers, settled], done: last,
          correct: locked.correct + (settled.ok ? 1 : 0), time_ms: locked.time_ms + settled.ms,
        };
      });
      const mine = run.answers[index]!;
      const share = (await cachedShares(slug, () => repo.shares(slug))).find((s) => s.index === index);
      return {
        index, correct: mine.ok, timed_out: mine.a === null, answer: mine.a, solution: solution(run.id, q!),
        right_share: share && share.answered >= SHARE_MIN ? share.right / share.answered : null,
        you: await youOf(slug, userId, run),
      };
    },

    async leaderboard(slug: string, userId: string | null): Promise<PodcastQuizBoard> {
      await quizOf(slug);
      const [players, rows, me] = await Promise.all([repo.players(slug), repo.board(slug, BOARD_ROWS), userId ? repo.place(slug, userId) : null]);
      const row = ({ user_id, ...r }: (typeof rows)[number]) => ({ ...r, is_you: user_id === userId });
      return { players, rows: rows.map(row), me: me ? row(me) : null };
    },
  };
}

export const podcastQuizService = createPodcastQuizService({
  repo: podcastQuizRepo,
  cachedShares: (slug, load) => getOrLoadJson(`podcast-quiz:${slug}:shares`, SHARE_CACHE_SECONDS, load),
});
