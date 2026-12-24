import { config } from '../../core/config.js';
import { logger } from '../../core/logger.js';
import { sql, type TransactionSql } from '../../db/index.js';
import { db } from '../rank/rank.db.js';
import { rankRepo } from '../rank/rank.repo.js';
import type { AdmittedSeat, RatedSource } from '../rank/rank.types.js';
import {
  applyKarma, bandOf, botAnswer, KARMA_GAMES, KARMA_VOTE_MS, KARMA_WAIT_MS, standingAt, voteState,
  type KarmaAnswer, type KarmaBand, type KarmaReason, type KarmaVoteRow, type KarmaVoteState,
} from './karma.rules.js';

type KarmaRow = { score: number; blocked_until: Date | null };

export interface KarmaView { score: number; band: KarmaBand; blockedUntil: string | null }
export interface KarmaMatchView {
  source: RatedSource;
  matchId: string;
  /** Null: karma is off here (switched off, not a ranked match, or nobody's to lose). */
  me: KarmaView | null;
  /** What pressing Leave now would do. */
  leave: { score: number; band: KarmaBand; waitMinutes: number } | null;
  /** The others at the table, by colour only: their score is theirs. */
  rivals: Array<{ userId: string; band: KarmaBand }>;
  /** Everyone agreed to play this match without karma. */
  off: boolean;
  vote: { /** Which of the match's votes this is. */ id: number; state: KarmaVoteState; yes: number; seats: number; mine: boolean | null; startedByMe: boolean; endsInMs: number } | null;
  canStartVote: boolean;
}

export class KarmaVoteError extends Error {}

export const karmaOn = (): boolean => config.KARMA_ENABLED;

const view = (row: KarmaRow | null | undefined, now: Date): KarmaView => {
  const s = standingAt(row, now);
  return { score: s.score, band: bandOf(s.score), blockedUntil: s.blockedUntil?.toISOString() ?? null };
};

/** The contest karma is counted by (a Tic Tac Toe series is one) and who sits at it. Null: not a ranked match with karma. */
async function tableOf(source: RatedSource, askedId: string) {
  const table = await rankRepo.pinnedTable(source, askedId);
  if (!table || !KARMA_GAMES.has(table.game_key)) return null;
  return { matchId: source === 'grid' ? await rankRepo.gridContest(askedId) : askedId, seats: table.seats };
}

const votesOf = (source: RatedSource, matchId: string, tx?: TransactionSql) => db(tx)<KarmaVoteRow[]>`
  SELECT started_by, answers, seats, expires_at FROM karma_votes WHERE source = ${source} AND match_id = ${matchId} ORDER BY started_at`;

const passed = (votes: KarmaVoteRow[], now: Date): boolean => votes.some((vote) => voteState(vote, now).state === 'passed');

/** Whose karma can move at this table, and so who votes: not a guest seat admitted as unrated (nothing of it is kept). */
const counts = (seat: AdmittedSeat): boolean => seat.kind === 'bot' || !seat.unrated;

/** Moves one player's karma for one match, once. */
async function moveTx(tx: TransactionSql, input: { source: RatedSource; matchId: string; seatUserId: string; userId: string; reason: KarmaReason }, now: Date): Promise<void> {
  // The player's row first: two matches of one player settle one after the other.
  await db(tx)`INSERT INTO player_karma (user_id) VALUES (${input.userId}) ON CONFLICT (user_id) DO NOTHING`;
  const [row] = await db(tx)<KarmaRow[]>`SELECT score, blocked_until FROM player_karma WHERE user_id = ${input.userId} FOR UPDATE`;
  const after = applyKarma(standingAt(row, now), input.reason, now);
  const written = await db(tx)`
    INSERT INTO karma_events (source, match_id, seat_user_id, user_id, reason, delta, score_after)
    VALUES (${input.source}, ${input.matchId}, ${input.seatUserId}, ${input.userId}, ${input.reason}, ${after.delta}, ${after.score})
    ON CONFLICT (source, match_id, seat_user_id) DO NOTHING`;
  if (written.count === 0) return;
  await db(tx)`UPDATE player_karma SET score = ${after.score}, blocked_until = ${after.blockedUntil}, updated_at = now() WHERE user_id = ${input.userId}`;
}

export const karmaService = {
  /** In the transaction that settles a rated match: who walked out loses karma, everyone else gains a little. */
  async settleTx(tx: TransactionSql, input: { source: RatedSource; matchId: string; gameKey: string; endedAt: Date | string; people: ReadonlyArray<{ seatUserId: string; userId: string; forfeit: boolean }> }, now = new Date()): Promise<void> {
    if (!karmaOn() || !KARMA_GAMES.has(input.gameKey) || input.people.length === 0) return;
    // As the vote stood when the match ended: leaving does not wait for the last answers.
    const votes = await votesOf(input.source, input.matchId, tx);
    const off = passed(votes, new Date(input.endedAt));
    const quits = new Map((await db(tx)<Array<{ user_id: string; created_at: Date }>>`SELECT user_id, created_at FROM karma_quits WHERE source = ${input.source} AND match_id = ${input.matchId}`).map((r) => [r.user_id, r.created_at]));
    for (const person of [...input.people].sort((a, b) => (a.userId < b.userId ? -1 : 1))) {
      const leftAt = person.forfeit ? quits.get(person.seatUserId) : undefined;
      // A vote that passed only after this player had left does not cover them (an Auction plays on without them).
      if (off && (!leftAt || passed(votes, new Date(leftAt)))) continue;
      const reason: KarmaReason = !person.forfeit ? 'finished' : quits.has(person.seatUserId) ? 'quit' : 'away';
      await moveTx(tx, { source: input.source, matchId: input.matchId, seatUserId: person.seatUserId, userId: person.userId, reason }, now);
    }
  },

  /** Before a seat is given up on purpose. Only a match that settles as a walk-out reads it. */
  async markQuit(source: RatedSource, askedId: string, userId: string): Promise<void> {
    if (!karmaOn()) return;
    try {
      const table = await tableOf(source, askedId);
      if (!table?.seats.some((s) => s.userId === userId && s.kind !== 'bot' && counts(s))) return;
      await sql`INSERT INTO karma_quits (source, match_id, user_id) VALUES (${source}, ${table.matchId}, ${userId}) ON CONFLICT DO NOTHING`;
    } catch (error) {
      logger.warn({ err: error, source, matchId: askedId }, 'Karma: a quit could not be noted; it counts as a lost connection');
    }
  },

  /** An Auction seat given up: counted at once, as its table plays on without its manager. */
  async leftAuction(matchId: string, userId: string, reason: 'quit' | 'away'): Promise<void> {
    if (!karmaOn()) return;
    const now = new Date();
    try {
      if (reason === 'quit') await this.markQuit('auction', matchId, userId);
      const table = await tableOf('auction', matchId);
      if (!table?.seats.some((s) => s.userId === userId && s.kind !== 'bot' && counts(s))) return;
      if (passed(await votesOf('auction', matchId), now)) return;
      await sql.begin((tx) => moveTx(tx as unknown as TransactionSql, { source: 'auction', matchId, seatUserId: userId, userId, reason }, now));
    } catch (error) {
      // The table's own settlement counts whoever is not counted yet.
      logger.warn({ err: error, matchId }, 'Karma: an Auction leave waits for the table to settle');
    }
  },

  /** The wait a player still has before the next ranked match. An unreadable one never keeps anyone out. */
  async blockedUntil(userId: string): Promise<KarmaView | null> {
    if (!karmaOn()) return null;
    try {
      const mine = (await this.of([userId])).get(userId)!;
      return mine.blockedUntil ? mine : null;
    } catch (error) {
      logger.warn({ err: error, userId }, 'Karma could not be read; the search goes ahead');
      return null;
    }
  },

  async of(userIds: readonly string[], now = new Date()): Promise<Map<string, KarmaView>> {
    const rows = userIds.length === 0 ? [] : await sql<Array<KarmaRow & { user_id: string }>>`
      SELECT user_id, score, blocked_until FROM player_karma WHERE user_id = ANY(${[...userIds]}::uuid[])`;
    const byId = new Map(rows.map((r) => [r.user_id, r]));
    return new Map(userIds.map((id) => [id, view(byId.get(id), now)]));
  },

  /** What one match did to a player's karma, for the result screen. */
  async changeIn(userId: string, source: RatedSource, matchId: string): Promise<{ delta: number; score: number } | null> {
    if (!karmaOn()) return null;
    const [row] = await sql<Array<{ delta: number; score: number }>>`
      SELECT delta, score_after AS score FROM karma_events WHERE source = ${source} AND match_id = ${matchId} AND (seat_user_id = ${userId} OR user_id = ${userId}) LIMIT 1`;
    return row ?? null;
  },

  async forMatch(userId: string, source: RatedSource, askedId: string, now = new Date()): Promise<KarmaMatchView> {
    const none: KarmaMatchView = { source, matchId: askedId, me: null, leave: null, rivals: [], off: false, vote: null, canStartVote: false };
    const table = karmaOn() ? await tableOf(source, askedId) : null;
    if (!table?.seats.some((s) => s.userId === userId && counts(s))) return none;
    const [all, votes, over] = await Promise.all([
      this.of(table.seats.map((s) => s.userId), now),
      votesOf(source, table.matchId),
      this.isOver(source, table.matchId),
    ]);
    const me = all.get(userId)!;
    const quit = applyKarma({ score: me.score, blockedUntil: null }, 'quit', now);
    const off = passed(votes, now);
    const last = votes.at(-1);
    const state = last ? voteState(last, now) : null;
    return {
      ...none,
      me,
      leave: off ? null : { score: quit.score, band: bandOf(quit.score), waitMinutes: KARMA_WAIT_MS[bandOf(quit.score)] / 60_000 },
      rivals: table.seats.filter((s) => s.userId !== userId).map((s) => ({ userId: s.userId, band: all.get(s.userId)!.band })),
      off,
      vote: last && state ? {
        id: votes.length,
        state: state.state, yes: state.yes, seats: state.seats, startedByMe: last.started_by === userId,
        mine: state.given.find((a) => a.userId === userId)?.yes ?? null, endsInMs: Math.max(0, new Date(last.expires_at).getTime() - now.getTime()),
      } : null,
      canStartVote: !over && table.seats.filter(counts).length > 1 && !off && state?.state !== 'open' && !votes.some((v) => v.started_by === userId),
    };
  },

  async isOver(source: RatedSource, matchId: string): Promise<boolean> {
    const [row] = await sql<Array<{ over: boolean }>>`
      SELECT EXISTS (SELECT 1 FROM rated_outcomes WHERE source = ${source} AND match_id = ${matchId}) AS over`;
    return row?.over === true;
  },

  /** Answers the open vote; starts one when `start`. Returns the people at the table, who are told that it moved, and when answers written ahead are given. */
  async answer(userId: string, source: RatedSource, askedId: string, answer: { start: true } | { yes: boolean }, now = new Date()): Promise<{ people: string[]; later: number[] }> {
    const table = karmaOn() ? await tableOf(source, askedId) : null;
    if (!table?.seats.some((s) => s.userId === userId && s.kind !== 'bot' && counts(s))) throw new KarmaVoteError('not_available');
    if (await this.isOver(source, table.matchId)) throw new KarmaVoteError('match_over');
    let later: number[] = [];
    await sql.begin(async (raw) => {
      const tx = raw as unknown as TransactionSql;
      // One change of a match's votes at a time.
      await db(tx)`SELECT pg_advisory_xact_lock(hashtext(${`karma_vote:${source}:${table.matchId}`}))`;
      const gone = await db(tx)`SELECT 1 FROM karma_events WHERE source = ${source} AND match_id = ${table.matchId} AND seat_user_id = ${userId}`;
      if (gone.length > 0) throw new KarmaVoteError('left');
      const votes = await votesOf(source, table.matchId, tx);
      const open = votes.find((v) => voteState(v, now).state === 'open');
      if ('start' in answer) {
        if (open || passed(votes, now) || votes.some((v) => v.started_by === userId)) throw new KarmaVoteError('not_available');
        // Whoever left already has no say.
        const left = new Set((await db(tx)<Array<{ id: string }>>`SELECT seat_user_id AS id FROM karma_events WHERE source = ${source} AND match_id = ${table.matchId}`).map((r) => r.id));
        const seats = table.seats.filter((s) => counts(s) && !left.has(s.userId));
        if (seats.length < 2) throw new KarmaVoteError('not_available');
        const answers: KarmaAnswer[] = [{ userId, yes: true, at: now.toISOString() }, ...seats.filter((s) => s.kind === 'bot').map((s) => botAnswer(table.matchId, userId, s.userId, now))];
        later = answers.slice(1).map((a) => Date.parse(a.at)).filter((at) => at < now.getTime() + KARMA_VOTE_MS);
        await db(tx)`
          INSERT INTO karma_votes (source, match_id, started_by, answers, seats, started_at, expires_at)
          VALUES (${source}, ${table.matchId}, ${userId}, ${db(tx).json(answers as never)}, ${seats.length}, ${now}, ${new Date(now.getTime() + KARMA_VOTE_MS)})`;
        return;
      }
      if (!open) throw new KarmaVoteError('not_available');
      if (open.answers.some((a) => a.userId === userId)) return;
      await db(tx)`
        UPDATE karma_votes SET answers = answers || ${db(tx).json([{ userId, yes: answer.yes, at: now.toISOString() }] as never)}
        WHERE source = ${source} AND match_id = ${table.matchId} AND started_by = ${open.started_by}`;
    });
    return { people: table.seats.filter((s) => s.kind !== 'bot').map((s) => s.userId), later };
  },

  /** Whether an answer given at `at` still counted: nobody had ended that vote before it. */
  async movedAt(source: RatedSource, askedId: string, at: number): Promise<boolean> {
    const table = await tableOf(source, askedId);
    if (!table || await this.isOver(source, table.matchId)) return false;
    return (await votesOf(source, table.matchId)).some((v) => v.answers.some((a) => Date.parse(a.at) === at) && voteState(v, new Date(at - 1)).state === 'open');
  },

  /** A guest signed up: the account takes over the lower score and the longer wait. */
  async claimTx(tx: TransactionSql, guestUserId: string, memberUserId: string): Promise<void> {
    if (!karmaOn()) return;
    await db(tx)`
      INSERT INTO player_karma AS mine (user_id, score, blocked_until)
      SELECT ${memberUserId}::uuid, score, blocked_until FROM player_karma WHERE user_id = ${guestUserId}
      ON CONFLICT (user_id) DO UPDATE SET score = LEAST(mine.score, EXCLUDED.score), blocked_until = GREATEST(mine.blocked_until, EXCLUDED.blocked_until), updated_at = now()`;
  },
};
