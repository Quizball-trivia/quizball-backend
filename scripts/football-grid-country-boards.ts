/**
 * The maker of a country's own Tic Tac Toe boards. Takes the one open order HQ wrote (harness.country_board_orders), makes the boards
 * out of clues the answers in use already know, and publishes them as one release marked `boards-over`. The next morning's update of
 * the answers takes that in and checks every board; until then nobody is dealt one. No AI.
 *
 *   npx tsx scripts/football-grid-country-boards.ts --target local|staging|production [--dry-run]
 *
 * Way back of one set, both steps in one transaction. Retired alone, its coming days would stay:
 *   INSERT INTO football_grid_content_quarantines (release_id, action, reason, actor)
 *     SELECT id, 'disable', 'taken back', '<who>' FROM football_grid_content_releases WHERE version = <version>;
 *   UPDATE football_grid_content_releases SET status = 'retired' WHERE version = <version> AND status = 'published';
 * HQ then takes its coming days of the countries out by itself. A day of the world made from it has to be taken out by hand.
 */
import 'dotenv/config';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import postgres from 'postgres';
import { makeCountryBoards, type MadeBoard, type MakerClue, type MakerCountry } from '../src/modules/football-grid/football-grid-board-maker.js';
import { canonicalFootballGridBoardChecksum } from '../src/modules/football-grid/football-grid.content-validator.js';
import { resolvePistasSeedTarget, SEED_TARGETS, type PistasSeedTarget } from '../src/modules/pistas/pistas.seed.js';

/** By the board theme: the clue of its national side, and of its first league where that is a clue. */
const COUNTRIES: Readonly<Record<string, MakerCountry>> = {
  brazil: { nation: 'country:br', league: null },
  england: { nation: 'country:gb-eng', league: 'league:premier-league' },
  france: { nation: 'country:fr', league: 'league:ligue-1' },
  georgia: { nation: 'country-georgia', league: null },
  germany: { nation: 'country:de', league: 'league:bundesliga' },
  italy: { nation: 'country:it', league: 'league:serie-a' },
  spain: { nation: 'country:es', league: 'league:la-liga' },
  turkey: { nation: 'country-turkey', league: 'league:super-lig' },
};
const WANT = 120;
/** Fewer are not worth a set. */
const FEWEST = 10;
/** Georgia time: nothing heavy on the live database in the evening. */
const QUIET = { from: 1, to: 18 };
const EASY_FROM = 0.6625;
const ACTOR = 'country-boards';

type Db = postgres.Sql;
interface Order { id: string; market: string; theme: string }
export interface Result { order: Order | null; status: 'no-order' | 'held' | 'nothing' | 'made' | 'dry-run'; boards: number; version: number | null; reason: string }

/** The switch is on and HQ is not paused; held to the end of the transaction when asked with a lock. */
async function wanted(db: Db, lock: boolean): Promise<boolean> {
  const hold = lock ? db`FOR SHARE` : db``;
  const on = await db`SELECT 1 FROM harness.policies WHERE key = 'local-content.boards.on' AND value = 'true'::jsonb ${hold}`;
  const going = await db`SELECT 1 FROM harness.settings WHERE id AND NOT paused ${hold}`;
  return on.length > 0 && going.length > 0;
}

async function read(sql: Db, theme: string) {
  return sql.begin('ISOLATION LEVEL REPEATABLE READ READ ONLY', async (t) => {
    const tx = t as unknown as Db;
    await tx`SET LOCAL statement_timeout = '60s'`;
    const [active] = await tx<Array<{ id: string }>>`SELECT id FROM football_grid_judge_versions WHERE status = 'active'`;
    if (!active) throw new Error('No answers are in use');
    // A clue as the newest published release writes it, one for each thing the answers know.
    const rows = await tx<Array<{ source: string; definition: string; key: string; family: string; label: string; difficulty: string; fam: string; rate: string | null }>>`
      SELECT DISTINCT ON (b.definition_id) c.id AS source, b.definition_id AS definition, c.criterion_key AS key, c.family, c.label_en AS label, c.difficulty, c.familiarity_score AS fam, s.rate
        FROM football_grid_criterion_bindings b JOIN football_grid_criteria c ON c.id = b.criterion_id JOIN football_grid_content_releases r ON r.id = c.release_id AND r.status = 'published'
        LEFT JOIN football_grid_criterion_stats s ON s.criterion_key = c.criterion_key
       WHERE b.judge_version_id = ${active.id} AND b.status = 'bound' ORDER BY b.definition_id, r.version DESC`;
    const men = await tx<Array<{ id: string; fame: string }>>`SELECT football_player_id AS id, rank_score AS fame FROM football_grid_judge_players WHERE judge_version_id = ${active.id} ORDER BY football_player_id`;
    const at = new Map(men.map((m, i) => [m.id, i]));
    const clues: Array<MakerClue & { source: string; fam: number }> = [];
    // In parts: all lists at once are half a million rows.
    for (let i = 0; i < rows.length; i += 50) {
      const part = rows.slice(i, i + 50);
      const lists = new Map((await tx<Array<{ definition: string; men: string[] }>>`
        SELECT definition_id AS definition, array_agg(football_player_id::text ORDER BY football_player_id) AS men FROM football_grid_criterion_players
         WHERE judge_version_id = ${active.id} AND definition_id = ANY(${part.map((r) => r.definition)}::uuid[]) GROUP BY 1`).map((r) => [r.definition, r.men]));
      for (const r of part) clues.push({ ...r, fam: Number(r.fam), rate: r.rate === null ? null : Number(r.rate), men: (lists.get(r.definition) ?? []).flatMap((id) => at.get(id) ?? []) });
    }
    const had = await tx<Array<{ keys: string[] }>>`
      SELECT ARRAY(SELECT c.criterion_key FROM football_grid_criteria c WHERE c.id = ANY(b.row_criteria || b.column_criteria)) AS keys
        FROM football_grid_boards b JOIN football_grid_content_releases r ON r.id = b.release_id AND r.status = 'published' AND r.relationship_snapshot->>'kind' = 'boards-over' WHERE b.theme = ${theme}`;
    const [overall] = await tx<Array<{ rate: number | null }>>`SELECT sum(correct)::float8 / nullif(sum(answers), 0) AS rate FROM football_grid_criterion_stats`;
    const [never] = await tx<Array<{ value: unknown }>>`SELECT value FROM harness.policies WHERE key = 'local-content.boards.never'`;
    return { active: active.id, clues, ids: men.map((m) => m.id), fame: men.map((m) => Number(m.fame)), had: had.map((h) => h.keys), overall: overall?.rate ?? 0.6, never: new Set(Array.isArray(never?.value) ? never.value.map(String) : []) };
  }) as Promise<{ active: string; clues: Array<MakerClue & { source: string; fam: number }>; ids: string[]; fame: number[]; had: string[][]; overall: number; never: Set<string> }>;
}

const close = (tx: Db, order: Order, state: 'made' | 'nothing', more: { reason?: string; boards?: number; version?: number }) => tx`
  UPDATE harness.country_board_orders SET state = ${state}, reason = ${more.reason ?? ''}, boards = ${more.boards ?? null}, release_version = ${more.version ?? null}, closed_at = now() WHERE id = ${order.id} AND state = 'open'`;
const say = (tx: Db, message: string) => tx`INSERT INTO harness.events (type, level, message) VALUES ('local_refill', 'info', ${message.slice(0, 1000)})`;

/** All of it or nothing, and seen by nobody before the last statement. */
async function publish(sql: Db, order: Order, from: Awaited<ReturnType<typeof read>>, made: readonly MadeBoard[]): Promise<number | null> {
  return sql.begin(async (t) => {
    const tx = t as unknown as Db;
    await tx`SET LOCAL lock_timeout = '5s'`;
    await tx`SET LOCAL statement_timeout = '180s'`;
    await tx`SET LOCAL idle_in_transaction_session_timeout = '120s'`;
    await tx`SELECT pg_advisory_xact_lock(hashtext('football-grid-country-boards'))`;
    // Asked again under a lock: switched off, paused or ended while the boards were made, nothing goes out.
    if (!(await wanted(tx, true))) return null;
    if ((await tx`SELECT 1 FROM harness.country_board_orders WHERE id = ${order.id} AND state = 'open' FOR UPDATE`).length === 0) return null;
    if ((await tx`SELECT 1 FROM football_grid_judge_versions WHERE id = ${from.active} AND status = 'active' FOR SHARE`).length === 0) return null;
    const source = new Map(from.clues.map((c) => [c.key, c]));
    const checksum = (b: MadeBoard) => canonicalFootballGridBoardChecksum(b.rows, b.columns);
    const [{ version }] = await tx<[{ version: number }]>`SELECT max(version) + 1 AS version FROM football_grid_content_releases`;
    const manifest = createHash('sha256').update(JSON.stringify([order.theme, version, made.map(checksum)])).digest('hex');
    const [release] = await tx<Array<{ id: string }>>`
      INSERT INTO football_grid_content_releases (version, status, relationship_snapshot, alias_version, resolver_policy_version, manifest_checksum, approved_by, approved_at)
      VALUES (${version}, 'draft', ${tx.json({ kind: 'boards-over', theme: order.theme, maker: 'country-boards-2', order: order.id })}, 1, 1, ${manifest}, ${ACTOR}, now()) RETURNING id`;
    const keys = [...new Set(made.flatMap((b) => [...b.rows, ...b.columns]))];
    const clues = await tx<Array<{ id: string; key: string }>>`
      INSERT INTO football_grid_criteria (release_id, criterion_key, family, subtype, label_en, label_ka, asset_key, metadata, difficulty, familiarity_score, label_es, label_tr, label_ru, label_pt, label_de, label_fr, label_el, label_it, label_id, label_ar)
      SELECT ${release!.id}, criterion_key, family, subtype, label_en, label_ka, asset_key, metadata, difficulty, familiarity_score, label_es, label_tr, label_ru, label_pt, label_de, label_fr, label_el, label_it, label_id, label_ar
        FROM football_grid_criteria WHERE id = ANY(${keys.map((k) => source.get(k)!.source)}::uuid[]) RETURNING id, criterion_key AS key`;
    const id = new Map(clues.map((c) => [c.key, c.id]));
    if (id.size !== keys.length) throw new Error(`${keys.length} clues wanted, ${id.size} copied`);
    const boards = made.map((b) => ({
      r: b.rows.map((k) => id.get(k)!).join(','), c: b.columns.map((k) => id.get(k)!).join(','), checksum: checksum(b), difficulty: b.score >= EASY_FROM ? 'easy' : 'normal',
      fam: [...b.rows, ...b.columns].reduce((sum, k) => sum + source.get(k)!.fam, 0) / 6,
    }));
    const stored = new Map((await tx<Array<{ id: string; checksum: string }>>`
      INSERT INTO football_grid_boards (release_id, version, row_criteria, column_criteria, difficulty, familiarity_score, canonical_checksum, approved_by, published_at, theme)
      SELECT ${release!.id}, 1, string_to_array(x.r, ',')::uuid[], string_to_array(x.c, ',')::uuid[], x.difficulty, round(x.fam::numeric, 3), x.checksum, ${ACTOR}, now(), ${order.theme}
        FROM jsonb_to_recordset(${tx.json(boards)}) AS x(r text, c text, checksum text, difficulty text, fam float8) RETURNING id, canonical_checksum AS checksum`).map((b) => [b.checksum, b.id]));
    if (stored.size !== made.length) throw new Error(`${made.length} boards wanted, ${stored.size} stored`);
    const hints = made.flatMap((b) => b.known.flatMap((men, cell) => men.map((man, i) => ({ board: stored.get(checksum(b))!, cell, man: from.ids[man]!, rank: i + 1 }))));
    for (const b of made) {
      const board = stored.get(checksum(b))!;
      const sides = [b.rows, b.columns].map((side) => side.map((k) => source.get(k)!.definition));
      await tx`
        INSERT INTO football_grid_board_answers (board_id, release_id, cell_index, football_player_id, player_name_en, player_name_ka, recognizable_rank, is_sample)
        SELECT ${board}, ${release!.id}, (r.o - 1) * 3 + c.o - 1, p1.football_player_id, jp.name_en, jp.name_ka, h.rank, h.rank IS NOT NULL
          FROM unnest(${sides[0]!}::uuid[]) WITH ORDINALITY r(d, o) CROSS JOIN unnest(${sides[1]!}::uuid[]) WITH ORDINALITY c(d, o)
          JOIN football_grid_criterion_players p1 ON p1.judge_version_id = ${from.active} AND p1.definition_id = r.d
          JOIN football_grid_criterion_players p2 ON p2.judge_version_id = ${from.active} AND p2.definition_id = c.d AND p2.football_player_id = p1.football_player_id
          JOIN football_grid_judge_players jp ON jp.judge_version_id = ${from.active} AND jp.football_player_id = p1.football_player_id
          LEFT JOIN jsonb_to_recordset(${tx.json(hints.filter((h) => h.board === board).map(({ cell, man, rank }) => ({ cell, man, rank })))}) AS h(cell int, man uuid, rank int) ON h.cell = (r.o - 1) * 3 + c.o - 1 AND h.man = p1.football_player_id`;
    }
    // Every square of every board: three answers, two of them well known. Counted in what is stored.
    const [whole] = await tx<[{ n: number }]>`
      SELECT count(*)::int AS n FROM (SELECT 1 FROM football_grid_board_answers WHERE release_id = ${release!.id} GROUP BY board_id, cell_index HAVING count(*) >= 3 AND count(recognizable_rank) >= 2) x`;
    if (whole.n !== made.length * 9) throw new Error(`${made.length * 9} squares wanted, ${whole.n} stored whole`);
    await tx`UPDATE football_grid_content_releases SET status = 'published', published_at = now() WHERE id = ${release!.id} AND status = 'draft'`;
    await close(tx, order, 'made', { boards: made.length, version });
    await say(tx, `${made.length} new Tic Tac Toe boards for ${order.market.toUpperCase()}. The next morning’s update of the answers checks them; then they can become days.`);
    return version;
  }) as Promise<number | null>;
}

/** One order. Nothing is written when there is none, when the switch is off or while HQ is paused. */
export async function makeOrdered(sql: Db, { dryRun = false, want = WANT }: { dryRun?: boolean; want?: number } = {}): Promise<Result> {
  const nobody = (status: Result['status'], order: Order | null = null, reason = ''): Result => ({ order, status, boards: 0, version: null, reason });
  if (!(await wanted(sql, false))) return nobody('held');
  const [order] = await sql<Order[]>`SELECT id, market, theme FROM harness.country_board_orders WHERE state = 'open' ORDER BY created_at LIMIT 1`;
  if (!order) return nobody('no-order');
  const country = COUNTRIES[order.theme];
  const from = await read(sql, order.theme);
  // Without fame nobody is "known", and a board would be refused for the wrong reason: that is a fault, not an empty country.
  if (country && from.fame.filter((f) => f >= 20).length < 100) throw new Error('The answers in use say of nobody how well known he is');
  const made = country ? makeCountryBoards({ clues: from.clues, fame: from.fame, country, had: from.had, never: from.never, overall: from.overall, want, seed: parseInt(order.id.slice(0, 8), 16) }) : [];
  const there = new Set((await sql<Array<{ checksum: string }>>`
    SELECT DISTINCT canonical_checksum AS checksum FROM football_grid_boards WHERE canonical_checksum = ANY(${made.map((b) => canonicalFootballGridBoardChecksum(b.rows, b.columns))}::text[])`).map((r) => r.checksum));
  const fresh = made.filter((b) => !there.has(canonicalFootballGridBoardChecksum(b.rows, b.columns)));
  if (dryRun) return { order, status: 'dry-run', boards: fresh.length, version: null, reason: '' };
  if (fresh.length < FEWEST) {
    const reason = country ? `Only ${fresh.length} new boards fit the rules. It needs more clues about the country, or more of its footballers known.` : 'Nobody has said yet which clues are this country’s own.';
    const closed = await sql.begin(async (t) => {
      const tx = t as unknown as Db;
      await tx`SET LOCAL lock_timeout = '5s'`;
      await tx`SET LOCAL statement_timeout = '30s'`;
      // As before a set goes out: switched off or paused meanwhile, the order is left as it is.
      if (!(await wanted(tx, true)) || (await close(tx, order, 'nothing', { reason })).count === 0) return false;
      await say(tx, `No new Tic Tac Toe boards for ${order.market.toUpperCase()}: ${reason}`);
      return true;
    });
    return closed ? nobody('nothing', order, reason) : nobody('held', order);
  }
  const version = await publish(sql, order, from, fresh);
  return version === null ? nobody('held', order) : { order, status: 'made', boards: fresh.length, version, reason: '' };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const target = argv[argv.indexOf('--target') + 1];
  if (!argv.includes('--target') || !SEED_TARGETS.includes(target as PistasSeedTarget)) throw new Error('--target must be local, staging or production');
  const to = resolvePistasSeedTarget(process.env.DATABASE_URL, target as PistasSeedTarget);
  const hour = new Date(Date.now() + 4 * 3_600_000).getUTCHours();
  if (target === 'production' && (hour < QUIET.from || hour >= QUIET.to)) throw new Error('Not in the evening: the game needs the database');
  const sql = postgres(process.env.DATABASE_URL!, { max: 1, prepare: false, onnotice: () => {} });
  try {
    const r = await makeOrdered(sql, { dryRun: argv.includes('--dry-run') });
    console.log(`Country boards -> ${to.label}: ${r.status}${r.order ? ` for ${r.order.market}` : ''}${r.boards ? `, ${r.boards} boards` : ''}${r.version ? `, release ${r.version}` : ''}${r.reason ? `. ${r.reason}` : ''}`);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((error: unknown) => { console.error((error as Error).message); process.exitCode = 1; });
