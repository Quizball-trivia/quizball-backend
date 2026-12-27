import { z } from 'zod';

export const ROOM_GAMES = ['aproximado', 'shared_player', 'name_chain', 'tenable', 'football_race', 'codenames', 'dato_falso', 'conexiones', 'darts501', 'zone_match', 'draft', 'minuto', 'buscaminas', 'pistas', 'ultimo', 'countdown', 'career_path', 'football_treble'] as const;
export type RoomGameId = (typeof ROOM_GAMES)[number];
/** Seats of a room game without its own cap (the runtime holds up to eight; only Football Codenames uses them). */
export const ROOM_GAME_DEFAULT_SEATS = 6;
/** Room games with their own seat cap (Football Horserace: past four the race stops being fair; Football Codenames: two teams of four; Conexiones: a 1v1). */
export const ROOM_GAME_MAX_SEATS: Readonly<Partial<Record<RoomGameId, number>>> = { football_race: 4, codenames: 8, conexiones: 2, zone_match: 2, minuto: 2, buscaminas: 2, pistas: 2, ultimo: 2, countdown: 2, career_path: 2 };
/**
 * Room games that exist only as ranked tables of the online queue (Season 3: the "duel" games, whose friend matches
 * stay on the duel runtime). No lobby may be of one; their content is dealt from `duel_pool`.
 */
export const ONLINE_ONLY_ROOM_GAMES: readonly RoomGameId[] = ['minuto', 'buscaminas', 'pistas', 'ultimo'];
export const isOnlineOnlyRoomGame = (game: unknown): boolean => ONLINE_ONLY_ROOM_GAMES.includes(game as RoomGameId);
/**
 * Room games dealt straight from the published questions the daily challenges play (Countdown's lists, Career Path's
 * careers): no pool of their own to seed, and a question edited or unpublished in the CMS follows at once.
 */
export const QUESTION_ROOM_GAMES: Readonly<Partial<Record<RoomGameId, string>>> = { countdown: 'countdown_list', career_path: 'career_path' };
/** Career Path: one club says nothing; past ten the road is too crowded to read. */
export const CAREER_CLUBS = { min: 3, max: 10 } as const;
/** The games a friend room can be of. */
export const LOBBY_ROOM_GAMES = ROOM_GAMES.filter((g) => !ONLINE_ONLY_ROOM_GAMES.includes(g)) as unknown as readonly [RoomGameId, ...RoomGameId[]];
/** Seats a room of this game may hold: its own cap (six by default), never more than `ceiling`. */
export const roomGameSeats = (game: unknown, ceiling: number): number =>
  Math.min(ceiling, (typeof game === 'string' ? ROOM_GAME_MAX_SEATS[game as RoomGameId] : undefined) ?? ROOM_GAME_DEFAULT_SEATS);
/** Questions per difficulty in one match: the pool needs at least this many of each. */
export const ROOM_PACK_WANTED = { easy: 3, medium: 4, hard: 3 } as const;
export const isRoomGame = (value: unknown): value is RoomGameId => ROOM_GAMES.includes(value as RoomGameId);

export const ROOM_LOCALES = ['es', 'en', 'ka', 'tr', 'ru', 'pt', 'de', 'fr', 'el', 'it', 'id', 'ar'] as const;
export type RoomLocale = (typeof ROOM_LOCALES)[number];
export const asRoomLocale = (value: unknown): RoomLocale | undefined =>
  (ROOM_LOCALES as readonly string[]).includes(value as string) ? (value as RoomLocale) : undefined;

export type RoomStatus = 'ready' | 'active' | 'completed' | 'cancelled';
export const LIVE_ROOM_STATUSES: readonly RoomStatus[] = ['ready', 'active'];

export interface RoomStanding { seat: number; userId: string; points: number; roundWins: number; place: number; withdrawn: boolean; /** An online table's coins for this seat (absent elsewhere). */ coins?: number }
export interface RoomResult { reason: 'score' | 'cancelled'; standings: RoomStanding[] }

/** es/en/ka/tr are required; ru is optional until every pool item carries it. */
const words = (least: number) => {
  const text = z.string().min(least).max(200);
  const later = text.optional();
  return z.object({ es: text, en: text, ka: text, tr: text, ru: later, pt: later, de: later, id: later, ar: later, it: later, fr: later, el: later }).strict();
};
const localized = words(1);
export type RoomLocalizedText = z.infer<typeof localized>;
export const roomText = (value: RoomLocalizedText, locale: RoomLocale): string => value[locale] ?? value.en;

/** One private pool question. The value and the exact window never reach a client before that question's reveal. */
export const aproximadoItemSchema = z.object({
  id: z.string().min(1).max(64),
  kind: z.enum(['fee', 'value', 'goals', 'attendance', 'height', 'apps', 'age', 'year', 'points', 'count']),
  prompt: localized,
  /** Empty for a year or a plain count. */
  unit: words(0),
  precision: z.number().int().min(0).max(3),
  exactWithin: z.number().min(0).max(100_000),
  value: z.number().min(0).max(10_000_000),
  source: z.record(z.unknown()).optional(),
}).strict();
export type AproximadoItem = z.infer<typeof aproximadoItemSchema>;

export const aproximadoContentSchema = z.object({ questions: z.array(aproximadoItemSchema).length(10) }).strict();
export type AproximadoContent = z.infer<typeof aproximadoContentSchema>;

export const roomCommandSchema = z.object({
  type: z.literal('guess'),
  round: z.number().int().min(0).max(50),
  value: z.number().finite(),
}).strict();
export type RoomCommand = z.infer<typeof roomCommandSchema>;

export class RoomError extends Error {
  constructor(readonly code: string, readonly status = 400) {
    super(code);
  }
}
