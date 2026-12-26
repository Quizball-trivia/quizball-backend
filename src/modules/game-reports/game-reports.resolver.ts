import { sql } from '../../db/index.js';
import type { DailyPlayer } from '../daily/daily.repo.js';
import type { GameReportBody } from './game-reports.schemas.js';

/** An item as HQ files it: the shelf and the id on it (harness.game-shelves.ts). */
export interface ReportedItem { game: string; shelf: string; itemId: string; version: string | null }
/** `item` null: played by the reporter, but nothing HQ keeps as one item (a draft, a race), or its match content is gone. */
export type Resolved = { item: ReportedItem | null };

type Report = Pick<GameReportBody, 'game' | 'place' | 'context' | 'round' | 'ref'>;

/** The games with a day of parts, each asked by itself: part i is round i. */
const DAYS_BY_PART: Readonly<Record<string, string>> = {
  buscaminas: 'buscaminas_days', minuto: 'minuto_days', pistas: 'pistas_days', 'dato-falso': 'dato_falso_days', 'shared-player': 'shared_player_days', codenames: 'codenames_word_days',
};
/** A day that is one puzzle. HQ keeps what is said of it at its first part. */
const DAYS_WHOLE: Readonly<Record<string, string>> = { tenable: 'tenable_days', darts501: 'darts501_days', conexiones: 'conexiones_days' };
/** Drawn from records, with no text of its own that could be wrong: kept with its day only. */
const DAYS_DRAWN: Readonly<Record<string, string>> = { draft: 'draft_days', 'football-race': 'football_race_days', 'name-chain': 'name_chain_days', 'grid-daily': 'grid_daily_days', ultimo: 'ultimo_days' };

/** The room games whose rounds come from the duels' pool. */
const DUEL_POOL = new Set(['pistas', 'minuto', 'buscaminas', 'ultimo']);
/** Room games whose items HQ has on no shelf of questions, or where a round is not one item. */
const NO_SHELF = new Set(['football-race', 'draft', 'name-chain', 'codenames', 'career-path', 'countdown']);

const NOTHING: Resolved = { item: null };
const itemOf = (game: string, shelf: string, itemId: string | null | undefined, version: string | null = null): Resolved => (itemId ? { item: { game, shelf, itemId, version } } : NOTHING);

async function daily({ game, context: day, round }: Report): Promise<Resolved | null> {
  if (game === 'sky-shot') {
    const [row] = await sql<Array<{ id: string | null; version: string }>>`
      SELECT prompts -> ${round ?? -1}::int ->> 'id' AS id, content_version::text AS version FROM sky_shot_days WHERE day = ${day}::date`;
    return row ? itemOf(game, 'sky', round === undefined ? null : row.id, row.version) : null;
  }
  const table = DAYS_BY_PART[game] ?? DAYS_WHOLE[game] ?? DAYS_DRAWN[game];
  if (!table) return null;
  const [row] = await sql<Array<{ version: string }>>`SELECT content_version::text AS version FROM ${sql(table)} WHERE day = ${day}::date`;
  if (!row) return null;
  if (DAYS_DRAWN[game]) return NOTHING;
  const part = DAYS_WHOLE[game] ? 0 : round;
  return itemOf(game, 'days', part === undefined ? null : `${day}:${part}`, row.version);
}

/** The account a player sits in a room or a duel with: guests have one of their own. */
const seated = (player: DailyPlayer) => (player.kind === 'member' ? sql`${player.userId}::uuid` : sql`(SELECT guest_user_id FROM guest_journeys WHERE guest_id = ${player.guestId}::uuid)`);

const roomItem = (game: string, itemId: string | undefined): Resolved => {
  if (!itemId || NO_SHELF.has(game)) return NOTHING;
  const pool = game.replaceAll('-', '_');
  if (game === 'zone-match') return itemOf(game, 'kickoff', itemId);
  return DUEL_POOL.has(game) ? itemOf('duels', 'duel', `${pool}:${itemId}`) : itemOf(game, 'room', `${pool}:${itemId}`);
};

async function match({ game, place, context, round, ref }: Report, player: DailyPlayer): Promise<Resolved | null> {
  const pool = game.replaceAll('-', '_');
  const [row] = place === 'room'
    ? await sql<Array<{ items: string[] | null }>>`
      SELECT c.item_ids AS items FROM room_matches m JOIN room_seats s ON s.match_id = m.id LEFT JOIN room_match_content c ON c.match_id = m.id
       WHERE m.id = ${context}::uuid AND m.game = ${pool} AND s.user_id = ${seated(player)}`
    : await sql<Array<{ items: string[] | null }>>`
      SELECT c.item_ids AS items FROM duel_matches m JOIN duel_participants s ON s.match_id = m.id LEFT JOIN duel_match_content c ON c.match_id = m.id
       WHERE m.id = ${context}::uuid AND m.game = ${pool} AND s.user_id = ${seated(player)}`;
  if (!row) return null;
  // Kick Off is dealt far more than it asks, so there the browser says which one it saw.
  const id = game === 'zone-match' ? row.items?.find((i) => i === ref) : round === undefined ? undefined : row.items?.[round];
  return roomItem(game, id);
}

/** Auction: the table names its footballers to the players anyway. */
async function auction({ ref }: Report): Promise<Resolved | null> {
  if (!ref || !/^[0-9a-f-]{36}$/i.test(ref)) return NOTHING;
  const [row] = await sql<Array<{ id: string }>>`SELECT football_player_id AS id FROM auction_pack_cards WHERE football_player_id = ${ref}::uuid LIMIT 1`;
  return itemOf('auction', 'packs', row?.id);
}

/** The bank's questions are filed by what they are, not by the game that asked them. */
async function bankItem(questionId: string | null | undefined): Promise<Resolved> {
  if (!questionId || !/^[0-9a-f-]{36}$/i.test(questionId)) return NOTHING;
  const [q] = await sql<Array<{ type: string; version: string }>>`SELECT type, extract(epoch FROM updated_at)::bigint::text AS version FROM questions WHERE id = ${questionId}::uuid`;
  if (!q) return NOTHING;
  return q.type === 'mcq_single' ? itemOf('ranked', 'bank', questionId, q.version) : itemOf('daily-challenges', 'types', questionId, q.version);
}

async function solo({ game, context, round }: Report, player: DailyPlayer): Promise<Resolved | null> {
  const own = player.kind === 'member' ? sql`user_id = ${player.userId}::uuid` : sql`guest_id = ${player.guestId}::uuid`;
  if (game === 'daily-challenges') {
    const [row] = await sql<Array<{ id: string | null }>>`SELECT items -> ${round ?? -1}::int ->> 'id' AS id FROM daily_challenge_attempts WHERE id = ${context}::uuid AND ${own}`;
    return row ? bankItem(round === undefined ? null : row.id) : null;
  }
  if (game === 'guess-the-goal') {
    const [row] = await sql<Array<{ id: string }>>`SELECT goal_id AS id FROM guess_the_goal_sessions WHERE id = ${context}::uuid AND ${own}`;
    return row ? itemOf(game, 'goals', row.id) : null;
  }
  if (player.kind !== 'member') return null;
  if (game === 'free-kicks') {
    const [row] = await sql<Array<{ id: string | null }>>`
      SELECT coalesce((SELECT e.question_id FROM free_kicks_events e WHERE e.round_id = r.id AND e.attack = ${round ?? -1} AND e.question_id IS NOT NULL ORDER BY e.id DESC LIMIT 1),
                      CASE WHEN ${round === undefined} OR r.attack = ${round ?? -1} THEN r.question_id END) AS id
        FROM free_kicks_rounds r WHERE r.id = ${context}::uuid AND ${own}`;
    return row ? bankItem(row.id) : null;
  }
  if (game === 'squad-spin') {
    const [row] = await sql<Array<{ id: string | null }>>`
      SELECT coalesce((SELECT e.combo_id FROM squad_spin_events e WHERE e.round_id = r.id AND e.spin_index = ${round ?? -1} AND e.combo_id IS NOT NULL ORDER BY e.id DESC LIMIT 1),
                      CASE WHEN ${round === undefined} THEN r.combo_id END) AS id
        FROM squad_spin_rounds r WHERE r.id = ${context}::uuid AND ${own}`;
    return row ? itemOf(game, 'spins', row.id) : null;
  }
  return null;
}

/** What a report is about, found from what the reporter played. Null: they did not play it, or there is no such thing. */
export function resolveReported(report: Report, player: DailyPlayer): Promise<Resolved | null> {
  if (report.game === 'auction') return report.place === 'match' ? auction(report) : Promise.resolve(null);
  if (report.place === 'daily') return daily(report);
  if (report.place === 'room' || report.place === 'duel') return match(report, player);
  return report.place === 'solo' ? solo(report, player) : Promise.resolve(null);
}
