import { sql } from '../../db/index.js';
import { auction2StateStore } from '../auction/v2/auction2-state.store.js';
import { releaseDay } from '../daily/daily.calendar.js';
import type { DailyPlayer } from '../daily/daily.repo.js';
import type { GameReportBody } from './game-reports.schemas.js';

/** An item as HQ files it: the shelf and the id on it (harness.game-shelves.ts). */
export interface ReportedItem { game: string; shelf: string; itemId: string; version: string | null }
/** `item` null: played by the reporter, but nothing HQ keeps as one item (a draft, a race), or its match content is gone. */
export type Resolved = { item: ReportedItem | null };

type Report = Pick<GameReportBody, 'game' | 'place' | 'context' | 'round' | 'ref'>;

/** The games with a day of parts, each asked by itself: part i is round i (in Codenames: the board of a language). */
const DAYS_BY_PART = new Set(['buscaminas', 'minuto', 'pistas', 'dato-falso', 'shared-player', 'codenames']);
/** A day that is one puzzle. HQ keeps what is said of it at its first part. */
const DAYS_WHOLE = new Set(['tenable', 'darts501', 'conexiones']);
/** Drawn from records, with no text of its own that could be wrong: kept with its day only. */
const DAYS_DRAWN = new Set(['draft', 'football-race', 'name-chain', 'grid-daily', 'ultimo']);

/** The room games whose rounds come from the duels' pool. */
const DUEL_POOL = new Set(['pistas', 'minuto', 'buscaminas', 'ultimo']);
/** Room games whose items HQ has on no shelf of questions, or where a round is not one item. */
const NO_SHELF = new Set(['football-race', 'draft', 'name-chain', 'codenames', 'career-path', 'countdown']);

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const NOTHING: Resolved = { item: null };
const itemOf = (game: string, shelf: string, itemId: string | null | undefined, version: string | null = null): Resolved => (itemId ? { item: { game, shelf, itemId, version } } : NOTHING);

/** Who owns a run, a session or an attempt. */
const ownedBy = (player: DailyPlayer) => (player.kind === 'member' ? sql`user_id = ${player.userId}::uuid` : sql`guest_id = ${player.guestId}::uuid`);
/** Draft keeps the runs of each of its versions apart. */
const RUNS_OF: Readonly<Record<string, readonly string[]>> = { draft: ['draft_runs_budget', 'draft_runs_classic', 'draft_runs_knowledge'] };

/** The reporter's own run of a day that is out, or null. */
async function runOf(game: string, day: string, player: DailyPlayer): Promise<{ version: string; lang: string | null } | null> {
  if (day > releaseDay(new Date())) return null;
  for (const table of RUNS_OF[game] ?? [`${game.replaceAll('-', '_')}_runs`]) {
    const [run] = await sql<Array<{ version: string; lang: string | null }>>`SELECT content_version::text AS version, state ->> 'lang' AS lang FROM ${sql(table)} WHERE day = ${day}::date AND ${ownedBy(player)} LIMIT 1`;
    if (run) return run;
  }
  return null;
}

async function daily({ game, context: day, round }: Report, player: DailyPlayer): Promise<Resolved | null> {
  if (game !== 'sky-shot' && !DAYS_BY_PART.has(game) && !DAYS_WHOLE.has(game) && !DAYS_DRAWN.has(game)) return null;
  const run = await runOf(game, day, player);
  if (!run) return null;
  if (DAYS_DRAWN.has(game)) return NOTHING;
  if (game === 'sky-shot') {
    const [row] = await sql<Array<{ id: string | null }>>`SELECT prompts -> ${round ?? -1}::int ->> 'id' AS id FROM sky_shot_days WHERE day = ${day}::date`;
    return itemOf(game, 'sky', row?.id, run.version);
  }
  if (DAYS_WHOLE.has(game)) return itemOf(game, 'days', `${day}:0`, run.version);
  if (game === 'codenames') return itemOf(game, 'days', await codenamesBoard(day, run.lang), run.version);
  return itemOf(game, 'days', round === undefined ? null : `${day}:${round}`, run.version);
}

/** A Codenames day has a board per language, and HQ counts those as its parts: the one the reporter played. */
async function codenamesBoard(day: string, lang: string | null): Promise<string | null> {
  const [row] = await sql<Array<{ languages: string[] }>>`SELECT ARRAY(SELECT jsonb_object_keys(boards)) AS languages FROM codenames_word_days WHERE day = ${day}::date`;
  const part = [lang ?? 'en', 'en'].map((l) => row?.languages.indexOf(l) ?? -1).find((i) => i >= 0);
  return part === undefined ? null : `${day}:${part}`;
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

/** Auction: the table names its footballers to the players anyway. Only one of a table the reporter sat at. */
async function auction({ context, ref }: Report, player: DailyPlayer): Promise<Resolved | null> {
  const [saved] = await sql<Array<{ has: boolean }>>`
    SELECT coalesce(jsonb_path_exists(m.state_payload, '$.seats[*].squad.*[*] ? (@.id == $id)', jsonb_build_object('id', ${ref ?? null}::text)), false) AS has
      FROM matches m JOIN match_players p ON p.match_id = m.id WHERE m.id = ${context}::uuid AND m.mode = 'auction' AND p.user_id = ${seated(player)}`;
  const has = saved ? saved.has : await atTable(context, ref, player);
  if (has === null || (ref !== undefined && !has)) return null;
  // One signed in the January window plays under his own id with a word before it.
  const id = ref?.replace(/^transfer:/, '') ?? '';
  if (!UUID.test(id)) return NOTHING;
  const [row] = await sql<Array<{ id: string }>>`SELECT football_player_id AS id FROM auction_pack_cards WHERE football_player_id = ${id}::uuid LIMIT 1`;
  return itemOf('auction', 'packs', row?.id);
}
/** A table is saved a moment after its result is on screen; until then its live state knows. Null: not at this table. */
async function atTable(matchId: string, ref: string | undefined, player: DailyPlayer): Promise<boolean | null> {
  const state = await auction2StateStore.load(matchId).catch(() => null);
  if (state?.phase !== 'finished') return null;
  const [me] = await sql<Array<{ id: string | null }>>`SELECT ${seated(player)} AS id`;
  if (!me?.id || !state.seats.some((s) => s.userId === me.id)) return null;
  return state.seats.some((s) => Object.values(s.team.slots).flat().some((f) => f.id === ref));
}

/** The bank's questions are filed by what they are, not by the game that asked them. */
async function bankItem(questionId: string | null | undefined): Promise<Resolved> {
  if (!questionId || !UUID.test(questionId)) return NOTHING;
  const [q] = await sql<Array<{ type: string; version: string }>>`SELECT type, extract(epoch FROM updated_at)::bigint::text AS version FROM questions WHERE id = ${questionId}::uuid`;
  if (!q) return NOTHING;
  return q.type === 'mcq_single' ? itemOf('ranked', 'bank', questionId, q.version) : itemOf('daily-challenges', 'types', questionId, q.version);
}

async function solo({ game, context, round, ref }: Report, player: DailyPlayer): Promise<Resolved | null> {
  const own = ownedBy(player);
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
    // An attack asks several questions, so the browser says which one it saw.
    const [row] = await sql<Array<{ ids: string[] }>>`
      SELECT ARRAY(SELECT DISTINCT e.question_id::text FROM free_kicks_events e WHERE e.round_id = r.id AND e.question_id IS NOT NULL AND (${round ?? null}::int IS NULL OR e.attack = ${round ?? null}::int)) AS ids
        FROM free_kicks_rounds r WHERE r.id = ${context}::uuid AND ${own}`;
    if (!row) return null;
    if (ref !== undefined) return row.ids.includes(ref) ? bankItem(ref) : null;
    return row.ids.length === 1 ? bankItem(row.ids[0]) : NOTHING;
  }
  if (game === 'squad-spin') {
    // Its own count of spins starts at one.
    const [row] = await sql<Array<{ id: string | null }>>`
      SELECT CASE WHEN ${round === undefined} THEN r.combo_id ELSE
               (SELECT e.combo_id FROM squad_spin_events e WHERE e.round_id = r.id AND e.spin_index = ${(round ?? -1) + 1} AND e.combo_id IS NOT NULL ORDER BY e.id DESC LIMIT 1) END AS id
        FROM squad_spin_rounds r WHERE r.id = ${context}::uuid AND ${own}`;
    return row ? itemOf(game, 'spins', row.id) : null;
  }
  return null;
}

/** What a report is about, found from what the reporter played. Null: they did not play it, or there is no such thing. */
export function resolveReported(report: Report, player: DailyPlayer): Promise<Resolved | null> {
  if (report.game === 'auction') return report.place === 'match' ? auction(report, player) : Promise.resolve(null);
  if (report.place === 'daily') return daily(report, player);
  if (report.place === 'room' || report.place === 'duel') return match(report, player);
  return report.place === 'solo' ? solo(report, player) : Promise.resolve(null);
}
