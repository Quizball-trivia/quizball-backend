import { sql } from '../../db/index.js';
import { logger } from '../../core/logger.js';
import { getRedisClient } from '../../realtime/redis.js';
import { DARK_ART_GOALS, MOMENTS, type Moment, type SeatMoments } from '../moments/moments.constants.js';
import { isSeason3ItemsEnabled } from '../store/game-items.js';
import { EMOTE_EVERY_MS, EMOTE_FACES, EMOTE_SETS, EMOTES, FREE_WORDS, type Emote, type EmoteGame, type MatchEmote } from './emotes.constants.js';

/**
 * The computer players' Toxic Cards (owner 2026-12-27, more of them 12-28: people should see what they could buy): most
 * have the pack, some only its emotes, a few just the free words. Who has what follows from the player's id, so a computer player met twice has the same.
 * They have nothing the Store does not sell: with the pack off sale no computer player shows any of it.
 */
export interface BotToxic {
  emotes: readonly Emote[];
  /** The goal celebration it has equipped, when it has the pack. */
  celebration: string | null;
  /** 0–1: how readily it sends one. */
  chatty: number;
}

const PACK_SHARE = 0.6;
const EMOTES_SHARE = 0.25;

/** 0–1, always the same for the same parts. */
export function unitOf(...parts: (string | number)[]): number {
  let h = 2166136261;
  for (const ch of parts.join('|')) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  h = Math.imul(h ^ (h >>> 15), 2246822507);
  h = Math.imul(h ^ (h >>> 13), 3266489909);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
const oneOf = <T>(items: readonly T[], roll: number): T => items[Math.min(items.length - 1, Math.floor(roll * items.length))];

export function botToxicOf(botUserId: string, onSale: boolean): BotToxic {
  const chatty = 0.8 + 0.2 * unitOf('chatty', botUserId);
  const roll = unitOf('toxic', botUserId);
  if (!onSale || roll >= PACK_SHARE + EMOTES_SHARE) return { emotes: [], celebration: null, chatty };
  if (roll < PACK_SHARE) return { emotes: EMOTES, celebration: oneOf(DARK_ART_GOALS, unitOf('celebration', botUserId)), chatty };
  const set = oneOf(['auction', 'match', 'whistle'] as const, unitOf('set', botUserId));
  return { emotes: [...EMOTE_SETS[set], ...EMOTE_FACES], celebration: null, chatty };
}

/** What a computer player plays at these moments: everything the pack has for them, in turns, like a player who chose none. */
export function botMoments(toxic: BotToxic, which: readonly Moment[]): SeatMoments | null {
  if (!toxic.celebration) return null;
  const played = which.flatMap((moment) => (MOMENTS[moment].length > 0 ? [[moment, [...MOMENTS[moment]]] as const] : []));
  return played.length > 0 ? (Object.fromEntries(played) as SeatMoments) : null;
}

const SALE_MS = 60_000;
/** A failed or slow read is asked again soon; until then nothing is on sale. */
const SALE_RETRY_MS = 15_000;
const SALE_WAIT_MS = 1_000;
let sale: { until: number; on: Promise<boolean> } | null = null;

/** Whether the Store sells the Toxic Cards here (looked up once a minute). Never fails, and never holds up a match. */
export function toxicOnSale(now = Date.now()): Promise<boolean> {
  if (!isSeason3ItemsEnabled()) return Promise.resolve(false);
  if (sale && now < sale.until) return sale.on;
  let timer: NodeJS.Timeout | undefined;
  const entry = {
    until: now + SALE_MS,
    on: Promise.race([
      sql<{ on: boolean }[]>`SELECT EXISTS (SELECT 1 FROM store_products WHERE slug = 's3_toxic_cards' AND is_active) AS on`,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('too slow')), SALE_WAIT_MS); }),
    ])
      .then((rows) => rows[0]?.on === true)
      .catch((error: unknown) => {
        logger.warn({ err: error }, 'Whether the Toxic Cards are on sale could not be read');
        entry.until = now + SALE_RETRY_MS;
        return false;
      })
      .finally(() => clearTimeout(timer)),
  };
  sale = entry;
  return entry.on;
}

/** What a match has just shown a computer player that it may have something to say about. */
export type BotEmoteEvent =
  | 'start' | 'scored' | 'conceded' | 'rivalThinking' | 'penaltiesStart' | 'penaltySaved' | 'penaltyMissedByRival'
  | 'squareTaken' | 'rivalMissed' | 'rivalTookSquare' | 'won' | 'lost' | 'answer';

/**
 * What is said at each: only what a person could send from that place (the web's places.ts), the best fitting first.
 * `chance`: how often the most talkative one says something there. `after`: how long the screen shows the moment itself
 * (the ball in the air, the winner's celebration) before anything is said about it.
 */
const SAID: Record<BotEmoteEvent, { chance: number; kinds: readonly Emote[]; free?: readonly MatchEmote[]; after?: number }> = {
  start: { chance: 0.4, kinds: ['who_let_you', 'basketball', 'popcorn', 'yawn'] },
  scored: { chance: 0.95, kinds: ['fetch_ball', 'too_easy', 'clown', 'fake_tears'], after: 1_500 },
  conceded: { chance: 0.25, kinds: ['yawn', 'popcorn', 'violin'], after: 1_500 },
  rivalThinking: { chance: 0.12, kinds: ['google', 'guessing', 'time_wont_help', 'yawn'], free: ['too_slow'] },
  penaltiesStart: { chance: 0.6, kinds: ['legs_shaking', 'bottle_it', 'popcorn'] },
  penaltySaved: { chance: 0.3, kinds: ['fake_tears', 'violin', 'yawn'], free: ['great_save'], after: 1_500 },
  penaltyMissedByRival: { chance: 0.8, kinds: ['clown', 'guessing', 'google', 'violin'], after: 1_500 },
  squareTaken: { chance: 0.75, kinds: ['google', 'time_wont_help', 'clown', 'yawn'], free: ['my_square'], after: 2_300 },
  rivalMissed: { chance: 0.45, kinds: ['guessing', 'under_your_nose', 'too_easy', 'clown', 'violin'], free: ['so_close'], after: 2_300 },
  rivalTookSquare: { chance: 0.12, kinds: ['yawn', 'popcorn'], after: 2_300 },
  won: { chance: 1, kinds: ['free_points', 'one_handed', 'delete_game', 'violin', 'too_easy'], after: 9_000 },
  lost: { chance: 0.35, kinds: ['lucky', 'yawn', 'popcorn'], after: 9_000 },
  answer: { chance: 0.55, kinds: ['clown', 'yawn', 'violin', 'fake_tears', 'popcorn', 'who_let_you', 'basketball'] },
};

/**
 * What this computer player would say about it, the likeliest word first, or null: it speaks up about what it did itself (a goal, a square, the win), seldom about the rest. What
 * is really sent is what claimBotWord lets through.
 */
export function botEmoteFor(input: {
  event: BotEmoteEvent; game: EmoteGame; toxic: BotToxic; random?: () => number;
}): { kinds: readonly MatchEmote[]; delayMs: number } | null {
  const { event, game, toxic, random = Math.random } = input;
  const said = SAID[event];
  if (random() >= said.chance * toxic.chatty) return null;
  const free = (said.free ?? []).filter((kind) => (FREE_WORDS[game] as readonly string[]).includes(kind));
  const mine = said.kinds.filter((kind) => toxic.emotes.includes(kind));
  const kinds: readonly MatchEmote[] = mine.length === 0 || (free.length > 0 && random() < 0.25) ? free : mine;
  if (kinds.length === 0) return null;
  // The best fitting more often than the last.
  const first = kinds[Math.min(kinds.length - 1, Math.floor(kinds.length * random() ** 1.5))];
  return { kinds: [first, ...kinds.filter((kind) => kind !== first)], delayMs: (said.after ?? 0) + 900 + Math.round(1_900 * random()) };
}

/** At most this many from one computer player in a match (and one more about the result), none of them twice, and this long between two. */
const PER_MATCH = 8;
const APART_MS = 9_000;
/** At a table of several, a line said by one of them is not said by another for this long: three with the same joke is a give-away. */
const SAME_LINE_SECONDS = 6 * 60;
const CLAIM_SECONDS = 3 * 60 * 60;
const SLOW_MS = 1_500;

/**
 * The first of these words this computer player may still say in this contest (the match, or a Tic Tac Toe series), or
 * null. Kept in Redis: several servers look after one match, and they must not each speak for the same player. `once`:
 * a moment a match has only once, though several servers (or a second delivery) may see it. The `result` does not wait
 * for the last word, beyond the two seconds a person has to. `table`: nor what another of them has just said there. Without Redis, or with a slow one, nothing is said.
 */
export async function claimBotWord<T extends string>(contest: string, botUserId: string, kinds: readonly T[], options: { once?: 'start' | 'result'; most?: number; table?: boolean } = {}): Promise<T | null> {
  const redis = getRedisClient();
  if (!redis?.isOpen || kinds.length === 0) return null;
  const key = `bot-emotes:${contest}:${botUserId}`;
  const asked = Date.now();
  if (options.once && !(await redis.set(`${key}:${options.once}`, '1', { EX: CLAIM_SECONDS, NX: true }))) return null;
  if (options.once === 'result' && await redis.pTTL(`${key}:apart`) > APART_MS - EMOTE_EVERY_MS) return null;
  const turn = await redis.set(`${key}:apart`, '1', options.once === 'result' ? { PX: APART_MS } : { PX: APART_MS, NX: true });
  if (!turn) return null;
  for (const kind of kinds) {
    if (options.table && !(await redis.set(`bot-emotes:${contest}:line:${kind}`, '1', { EX: SAME_LINE_SECONDS, NX: true }))) continue;
    // Added and counted in one step: two claims at once cannot both be the last one allowed.
    const [added, said] = await redis.multi().sAdd(`${key}:said`, kind).sCard(`${key}:said`).expire(`${key}:said`, CLAIM_SECONDS).exec();
    if (Number(said) > (options.most ?? PER_MATCH) + (options.once === 'result' ? 1 : 0)) {
      // One turned away is not one said: the result still has its place.
      if (Number(added) === 1) await redis.sRem(`${key}:said`, kind);
      return null;
    }
    if (Number(added) === 1) return Date.now() - asked > SLOW_MS ? null : kind;
  }
  return null;
}

/** For tests. */
export const botEmoteInternals = { forget(): void { sale = null; } };
