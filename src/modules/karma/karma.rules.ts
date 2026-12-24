import { createHash } from 'node:crypto';

/** The ranked games karma is kept over. */
export const KARMA_GAMES: ReadonlySet<string> = new Set(['zone_match', 'football_grid', 'auction']);

export const KARMA_MAX = 100;
export type KarmaReason = 'finished' | 'quit' | 'away';
export type KarmaBand = 'good' | 'yellow' | 'red' | 'suspended';

/** Finishing; pressing Leave; losing the connection and not coming back. */
export const KARMA_DELTA: Readonly<Record<KarmaReason, number>> = { finished: 1, quit: -10, away: -5 };

const MINUTE = 60_000;
/** How long a leave keeps the player out of ranked, by the band it leaves them in. */
export const KARMA_WAIT_MS: Readonly<Record<KarmaBand, number>> = { good: 0, yellow: 5 * MINUTE, red: 30 * MINUTE, suspended: 24 * 60 * MINUTE };
/** Where a suspended player starts again. */
export const KARMA_AFTER_SUSPENSION = 40;

export const bandOf = (score: number): KarmaBand => (score >= 80 ? 'good' : score >= 60 ? 'yellow' : score >= 40 ? 'red' : 'suspended');

export interface KarmaStanding { score: number; blockedUntil: Date | null }

/** A standing as it is at `now`: a wait that is over is gone, and a served suspension puts the score back to 40. */
export function standingAt(row: { score: number; blocked_until: Date | string | null } | null | undefined, now: Date): KarmaStanding {
  if (!row) return { score: KARMA_MAX, blockedUntil: null };
  const until = row.blocked_until ? new Date(row.blocked_until) : null;
  const waiting = until !== null && until.getTime() > now.getTime();
  return { score: !waiting && bandOf(row.score) === 'suspended' ? KARMA_AFTER_SUSPENSION : row.score, blockedUntil: waiting ? until : null };
}

export function applyKarma(before: KarmaStanding, reason: KarmaReason, now: Date): KarmaStanding & { delta: number; waitMs: number } {
  const score = Math.max(0, Math.min(KARMA_MAX, before.score + KARMA_DELTA[reason]));
  const waitMs = reason === 'finished' ? 0 : KARMA_WAIT_MS[bandOf(score)];
  const until = Math.max(before.blockedUntil?.getTime() ?? 0, waitMs > 0 ? now.getTime() + waitMs : 0);
  return { score, delta: score - before.score, waitMs, blockedUntil: until > 0 ? new Date(until) : null };
}

// ── The vote to play a match without karma ───────────────────────────────────

export const KARMA_VOTE_MS = 20_000;
/** How often a computer seat agrees. Never always: leaving would then be free at any table with one. */
const BOT_YES_SHARE = 0.35;

export interface KarmaAnswer { userId: string; yes: boolean; at: string }
export interface KarmaVoteRow { started_by: string; answers: KarmaAnswer[]; seats: number; expires_at: Date | string }
export type KarmaVoteState = 'open' | 'passed' | 'rejected';

/** Answers count from the moment they are given. One no ends it; it passes once every seat said yes, in time. */
export function voteState(vote: KarmaVoteRow, now: Date): { state: KarmaVoteState; yes: number; seats: number; given: KarmaAnswer[] } {
  const expires = new Date(vote.expires_at).getTime();
  const inTime = vote.answers.filter((a) => Date.parse(a.at) <= Math.min(now.getTime(), expires)).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const no = inTime.findIndex((a) => !a.yes);
  // Nobody answers a vote that is over.
  const given = no < 0 ? inTime : inTime.slice(0, no + 1);
  const yes = given.filter((a) => a.yes).length;
  const state = given.some((a) => !a.yes) ? 'rejected' : yes >= vote.seats ? 'passed' : now.getTime() >= expires ? 'rejected' : 'open';
  return { state, yes, seats: vote.seats, given };
}

/** What a computer seat answers and when, the same however often it is asked. Sometimes too late to count, as people are. */
export function botAnswer(matchId: string, starterId: string, botId: string, now: Date): KarmaAnswer {
  const h = createHash('sha256').update(`karma|${matchId}|${starterId}|${botId}`).digest();
  return { userId: botId, yes: h.readUInt32BE(0) / 2 ** 32 < BOT_YES_SHARE, at: new Date(now.getTime() + 2_500 + Math.round((h.readUInt32BE(4) / 2 ** 32) ** 1.5 * 22_000)).toISOString() };
}
