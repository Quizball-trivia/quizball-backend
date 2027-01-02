import { z } from 'zod';
import { NotFoundError } from '../../core/errors.js';
import { currentFootballerNames, holdersOfText, namesPending } from '../footballers/footballers.names.js';
import { TRIAL_GAMES } from './harness.answer-trial.games.js';

// A typed answer tried on a question of a game, by the game's own rules (harness.answer-trial.games.ts has one entry per
// game). A person in HQ picks the game and the question; the Answer Tester does the same every day. Nothing is stored,
// no player's game is touched, and no AI is asked.

/** unclear: the game would ask for more, or have it checked. no_data: the game knows the name but not whether it fits. not_ready: this server still loads the names. */
export type TrialVerdict = 'accepted' | 'refused' | 'unclear' | 'no_data' | 'not_ready';
export interface Trial { verdict: TrialVerdict; /** Whom or what the game took the text for. */ means: string | null; note: string; /** Refused, though the game knows a footballer of this name. */ known?: true; /** Our list lacks it: only the live check could still take it, while a player waits. */ unlisted?: true }

/** many: several right answers. closed: a full list, so a new name is never right. one: a single right answer. */
export type AnswerKind = 'many' | 'closed' | 'one';
export interface TrialTitle { id: string; /** The day players get it; null: it can come up any day. */ day: string | null; title: string }
export interface TrialQuestion extends TrialTitle {
  kind: AnswerKind;
  /** The question in words, for an agent that must not see our answers; null: it is a picture. */
  ask: string | null;
  /** What makes an answer right, when each part has to be proved by a sentence of its own with one of its `names` in it. */
  conditions?: ReadonlyArray<{ say: string; names: readonly string[] }>;
  /** The answers the question holds, best known first; not all of them where there are thousands. */
  answers: readonly string[];
  /** How many it holds; null: they are worked out from facts. */
  total: number | null;
  judge(typed: string): Trial | Promise<Trial>;
}
export interface TrialGame {
  id: string; name: string;
  /** How it is played and what counts, for a person and for the agent. */
  about: string;
  /** The answers are footballers: until their names are loaded a refusal means nothing. */
  people: boolean;
  /** Played in the evening: on the day itself its questions are still to come. */
  evening?: true;
  /** `any`: a random part of those without a day, for the Answer Tester; a person gets them in a fixed order. */
  list(query: { q?: string; from: string; limit: number; any?: boolean }): Promise<TrialTitle[]>;
  open(id: string): Promise<TrialQuestion | null>;
}

const SHOWN = 40;
const ANSWERS_SHOWN = 60;
export const trialGameParamSchema = z.object({ game: z.string().regex(/^[a-z0-9_-]{2,40}$/) });
export const trialQuestionsQuerySchema = z.object({ q: z.string().trim().min(1).max(80).optional() });
export const trialBodySchema = z.object({ question: z.string().trim().min(1).max(200), typed: z.string().trim().min(1).max(80) }).strict();
export type TrialBody = z.infer<typeof trialBodySchema>;

/** Today in Georgia, the day every daily list is read from. */
export const trialToday = (now = new Date()): string => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tbilisi' }).format(now);

export function trialGame(id: string): TrialGame {
  const game = TRIAL_GAMES.find((g) => g.id === id);
  if (!game) throw new NotFoundError('No such game to try');
  return game;
}

/** A refusal while the names are still loading says nothing about the answer. */
export async function tryOn(game: Pick<TrialGame, 'people'>, question: Pick<TrialQuestion, 'judge'>, typed: string): Promise<Trial> {
  const said = await question.judge(typed);
  if (said.verdict === 'accepted' || !game.people) return said;
  const names = currentFootballerNames();
  if (!names || namesPending(names, typed)) return { verdict: 'not_ready', means: null, note: '' };
  // A game often names only the footballers of its own question.
  if (said.verdict !== 'refused' || said.means || holdersOfText(names, typed).length === 0) return said;
  return { ...said, known: true, note: said.note || 'The game knows a footballer of this name, but he is not an answer here.' };
}

export const answerTrial = {
  games: () => TRIAL_GAMES.map(({ id, name, about }) => ({ id, name, about })),

  questions: async (gameId: string, q?: string) => ({ questions: await trialGame(gameId).list({ q, from: trialToday(), limit: SHOWN }) }),

  async question(gameId: string, id: string): Promise<TrialQuestion> {
    const question = await trialGame(gameId).open(id);
    if (!question) throw new NotFoundError('This question is not there any more');
    return question;
  },

  async try(gameId: string, { question: id, typed }: TrialBody) {
    const game = trialGame(gameId);
    const question = await answerTrial.question(gameId, id);
    const { kind, answers, total, title, day } = question;
    return { ...(await tryOn(game, question, typed)), question: { id, title, day, kind, total, answers: answers.slice(0, ANSWERS_SHOWN) } };
  },
};
