import { z } from 'zod';
import { newGameKeys } from '../games/new-games.js';
import { ROOM_LOCALES } from '../room/room.types.js';

/** The shelf of a report that names no item: it is a row of its own in HQ (game_reports.about), for a person. */
export const NO_ITEM = 'none';

export const REPORT_KINDS = ['answer_right', 'question_wrong', 'translation_wrong', 'picture_or_name_wrong', 'other'] as const;
export type ReportKind = (typeof REPORT_KINDS)[number];

/** The games that have the button, as HQ names them (harness.games.ts). */
export const REPORT_GAMES = [
  'zone-match', 'auction', 'pistas', 'minuto', 'darts501', 'conexiones', 'dato-falso', 'buscaminas', 'football-race', 'codenames', 'draft', 'sky-shot',
  'daily-challenges', 'aproximado', 'free-kicks', 'squad-spin', 'guess-the-goal', 'tenable', 'shared-player', 'name-chain', 'grid-daily', 'football-grid', 'ultimo',
  'career-path', 'countdown', 'football-treble', 'party-quiz', ...newGameKeys,
] as const;
export type ReportGame = (typeof REPORT_GAMES)[number];

export const TYPED_MAX = 60;
export const COMMENT_MAX = 300;

const uuid = z.string().uuid();
const day = z.string().date();

export const gameReportSchema = z.object({
  game: z.enum(REPORT_GAMES),
  /** daily: `context` is the day. room, duel, match: the match. solo: the run, round, session or attempt. */
  place: z.enum(['daily', 'room', 'duel', 'match', 'solo']),
  context: z.string().min(1).max(64),
  /** Which one of it, from 0: the round, question, kick, card, spin or square. */
  round: z.number().int().min(0).max(199).optional(),
  /** Only where the browser knows an id anyway (a question of Kick Off, Free Kicks or Football Treble, a footballer in Auction): checked, never trusted. */
  ref: z.string().min(1).max(120).optional(),
  kind: z.enum(REPORT_KINDS),
  typed: z.string().max(TYPED_MAX).optional(),
  comment: z.string().max(COMMENT_MAX).optional(),
  locale: z.enum(ROOM_LOCALES),
}).strict().refine((r) => (r.place === 'daily' ? day : uuid).safeParse(r.context).success, { message: 'The context does not fit the place', path: ['context'] });
export type GameReportBody = z.infer<typeof gameReportSchema>;
