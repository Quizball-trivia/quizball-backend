import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import '../setup.js';
import { clues, fame, HOME, LEAGUE, MEN, NATION } from '../football-grid/invented-country.js';
import { throwaway } from './desk-line.js';

// A country's own Tic Tac Toe boards run out, HQ orders, the maker makes, and the days are filled. Real PostgreSQL with every
// migration; what it holds of this game is emptied. An invented country under Turkey's keys.

const url = process.env.COUNTRY_BOARDS_TEST_DATABASE_URL;
if (url) process.env.DATABASE_URL = throwaway(url);
const { sql, disconnectDb } = await import('../../src/db/index.js');
const { countryBoards } = await import('../../src/modules/harness/harness.country-boards.js');
const { buildCountryGridDays } = await import('../../src/modules/harness/harness.days.grid.countries.js');
const { countryDailySwitches } = await import('../../src/modules/daily/daily.countries.settings.js');
const { releaseDay } = await import('../../src/modules/grid-daily/grid-daily.days.js');
const { makeOrdered } = await import('../../scripts/football-grid-country-boards.js');

const write = (fn: (tx: typeof sql) => Promise<unknown>) => sql.begin(async (tx) => { await tx`SET LOCAL session_replication_role = replica`; await fn(tx as unknown as typeof sql); });
const policy = (key: string, value: unknown) => sql`INSERT INTO harness.policies (key, value) VALUES (${key}, ${sql.json(value as never)}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
/** Noon in Georgia, so many days from now. */
const noon = (days = 0) => new Date(Date.parse(`${new Date().toISOString().slice(0, 10)}T08:00:00Z`) + days * 86_400_000);
const day = (n: number) => new Date(Date.parse(`${releaseDay(new Date())}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const orders = () => sql<Array<{ market: string; state: string; boards: number | null; release_version: number | null; reason: string }>>`SELECT market, state, boards, release_version, reason FROM harness.country_board_orders ORDER BY created_at`;
const order = (at = new Date()) => sql`INSERT INTO harness.country_board_orders (market, theme, days_left, created_at) VALUES ('tr', 'turkey', 0, ${at})`;
const events = async () => (await sql<Array<{ level: string; message: string }>>`SELECT level, message FROM harness.events WHERE type = 'local_refill' ORDER BY id`).map((e) => `${e.level}: ${e.message}`);
const make = (more: { dryRun?: boolean } = {}) => makeOrdered(sql as never, { want: 15, ...more });
const VERSION = randomUUID(), RELEASE = randomUUID();
const men = Array.from({ length: MEN }, (_, i) => `00000000-0000-4000-8000-${String(700_000 + i).padStart(12, '0')}`);

/** The answers in use: the invented country's clues, everybody in them and how well known he is. */
async function seed(): Promise<void> {
  await write(async (tx) => {
    await tx`TRUNCATE daily_country_days, grid_daily_runs, grid_daily_days, football_grid_matches, football_grid_board_exposures, football_grid_board_certifications, football_grid_criterion_players, football_grid_criterion_bindings, football_grid_criterion_definitions, football_grid_judge_players, football_grid_judge_versions, football_grid_criterion_stats, football_grid_board_difficulty, football_grid_board_answers, football_grid_boards, football_grid_criteria, football_grid_content_releases, harness.country_board_orders, harness.country_board_days CASCADE`;
    await tx`DELETE FROM harness.events WHERE type IN ('local_refill', 'day_build')`;
    await tx`DELETE FROM harness.policies WHERE key = 'local-content.boards.day'`;
    await tx`INSERT INTO football_grid_content_releases (id, version, status, alias_version, resolver_policy_version, manifest_checksum, approved_by, approved_at, published_at) VALUES (${RELEASE}, 2026111802, 'published', 1, 1, ${'c'.repeat(64)}, 'test', now(), now())`;
    await tx`INSERT INTO football_players ${tx(men.map((id, i) => ({ id, name: `Zorq ${i}` })))} ON CONFLICT DO NOTHING`;
    await tx`INSERT INTO football_grid_judge_versions (id, label, status, ready_at, activated_at) VALUES (${VERSION}, 'zorq-answers', 'active', now(), now())`;
    await tx`INSERT INTO football_grid_judge_players ${tx(men.map((id, i) => ({ judge_version_id: VERSION, football_player_id: id, rank_score: fame[i]!, name_en: `Zorq ${i}`, name_ka: 'ზორქი' })))}`;
    for (const clue of clues) {
      const [id, definition] = [randomUUID(), randomUUID()];
      await tx`INSERT INTO football_grid_criteria (id, release_id, criterion_key, family, subtype, label_en, label_ka, label_tr, difficulty, familiarity_score) VALUES (${id}, ${RELEASE}, ${clue.key}, ${clue.family}, 'zorq', ${clue.label}, 'ზორქი', ${`${clue.label} tr`}, 'easy', 50)`;
      await tx`INSERT INTO football_grid_criterion_definitions (id, definition_key, family, subtype, entity_ref, semantic_version, predicate) VALUES (${definition}, ${`zorq|${clue.key}`}, ${clue.family}, 'zorq', ${clue.key}, 1, 'zorq')`;
      await tx`INSERT INTO football_grid_criterion_bindings (judge_version_id, criterion_id, definition_id, status, reason) VALUES (${VERSION}, ${id}, ${definition}, 'bound', 'test')`;
      await tx`INSERT INTO football_grid_criterion_players ${tx(clue.men.map((i) => ({ judge_version_id: VERSION, definition_id: definition, football_player_id: men[i]!, proof_ref: 'm:1' })))}`;
      await tx`INSERT INTO football_grid_criterion_stats (criterion_key, family, answers, correct, rate) VALUES (${clue.key}, ${clue.family}, 100, 70, 0.7)`;
    }
    // The world has its days: a country's stands only beside one.
    await tx`INSERT INTO grid_daily_days (day, number, content_version, board) SELECT d::date, 1, 1, jsonb_build_object('boardId', gen_random_uuid(), 'checksum', md5(d::text)) FROM generate_series(${day(-1)}::date, ${day(40)}::date, '1 day') d`;
  });
  await sql`UPDATE harness.settings SET paused = false`;
  for (const [key, value] of Object.entries({ 'local-content.on': true, 'local-content.game.grid-daily.on': true, 'local-content.boards.on': true, 'local-content.floor': 30, 'days.grid-daily.store': true, 'days.grid-daily.ahead': 30, 'local-content.boards.never': ['club:home-1'] })) await policy(key, value);
  await sql`UPDATE harness.policies SET value = (key = 'local-content.market.tr.on')::text::jsonb WHERE key LIKE 'local-content.market.%.on'`;
  countryDailySwitches.forget(); await countryDailySwitches.get();
}
/** What the next morning's update of the answers and the difficulty check do with a new set. */
const takeIn = () => write(async (tx) => {
  await tx`INSERT INTO football_grid_board_certifications (judge_version_id, board_id, status, metrics) SELECT ${VERSION}, b.id, 'certified', '{"dealable": true}' FROM football_grid_boards b ON CONFLICT DO NOTHING`;
  await tx`INSERT INTO football_grid_board_difficulty (board_id, answers, correct, predicted_rate, score, weakest_cell_index, weakest_cell_rate, basis, suggested, verdict, cells) SELECT b.id, 0, 0, 0.7, 0.7, 0, 0.5, 'predicted', 'easy', 'keep', '[]' FROM football_grid_boards b ON CONFLICT DO NOTHING`;
});

describe.skipIf(!url)('a country’s Tic Tac Toe boards refill by themselves', { timeout: 60_000 }, () => {
  beforeEach(seed);
  afterAll(async () => { await disconnectDb(); });

  it('from the count to the filled days: one order, one set, and no second one before the first was looked at', async () => {
    expect(await countryBoards.runDue(noon())).toMatchObject({ lines: [{ market: 'tr', days: 0, own: 0 }], ordered: 'tr' });
    // Two servers, or the next round: once a day.
    expect(await countryBoards.runDue(noon())).toBeNull();
    const dry = await make({ dryRun: true });
    expect(dry.status).toBe('dry-run');
    expect(await orders()).toMatchObject([{ state: 'open' }]);

    const made = await make();
    expect(made).toMatchObject({ status: 'made', boards: dry.boards, version: 2026111803 });
    expect(made.boards).toBeGreaterThanOrEqual(10);
    expect(await orders()).toMatchObject([{ market: 'tr', state: 'made', boards: made.boards, release_version: 2026111803 }]);
    expect(await events()).toEqual([expect.stringMatching(/^info: \d+ new Tic Tac Toe boards for TR\./)]);
    const [release] = await sql`SELECT status, relationship_snapshot->>'kind' AS kind, relationship_snapshot->>'theme' AS theme FROM football_grid_content_releases WHERE version = 2026111803`;
    expect(release).toEqual({ status: 'published', kind: 'boards-over', theme: 'turkey' });
    const boards = await sql<Array<{ keys: string[]; tr: string; short: number }>>`
      SELECT ARRAY(SELECT c.criterion_key FROM football_grid_criteria c WHERE c.id = ANY(b.row_criteria || b.column_criteria)) AS keys,
             (SELECT min(c.label_tr) FROM football_grid_criteria c WHERE c.id = b.row_criteria[1]) AS tr,
             9 - (SELECT count(*) FROM (SELECT 1 FROM football_grid_board_answers a WHERE a.board_id = b.id GROUP BY a.cell_index HAVING count(*) >= 3 AND count(a.recognizable_rank) >= 2) x)::int AS short
        FROM football_grid_boards b WHERE b.theme = 'turkey'`;
    expect(boards).toHaveLength(made.boards);
    for (const b of boards) { expect(b.keys.filter((k) => HOME.has(k)).length).toBeGreaterThanOrEqual(3); expect(b.keys).not.toContain('club:home-1'); expect(b.tr).toMatch(/ tr$/); expect(b.short).toBe(0); }
    expect(await make()).toMatchObject({ status: 'no-order' });

    // Nobody has looked at the set yet, not even after its rest: more would only pile up.
    expect(await countryBoards.runDue(noon(20))).toMatchObject({ ordered: null });
    await takeIn();
    const got = (await buildCountryGridDays('test')).tr!;
    expect(got).toBeGreaterThanOrEqual(6);
    const next = (await countryBoards.runDue(noon(21)))!;
    expect(next.ordered).toBe('tr');
    // The second set repeats none of the first.
    const again = await make();
    if (again.status === 'made') {
      const [{ twice }] = await sql<[{ twice: number }]>`SELECT count(*)::int - count(DISTINCT canonical_checksum)::int AS twice FROM football_grid_boards`;
      expect(twice).toBe(0);
    } else expect(again.status).toBe('nothing');
  });

  it('switched off, paused or in the evening nothing is ordered and nothing made', async () => {
    await policy('local-content.boards.on', false);
    expect(await countryBoards.runDue(noon())).toMatchObject({ lines: [{ market: 'tr' }], ordered: null });
    expect(await countryBoards.shown()).toMatchObject({ on: false, lines: [{ market: 'tr', days: 0, own: 0, low: true, state: null, until: null }] });
    await order();
    expect(await make()).toMatchObject({ status: 'held' });
    await policy('local-content.boards.on', true);
    await sql`UPDATE harness.settings SET paused = true`;
    expect(await make()).toMatchObject({ status: 'held' });
    expect(await countryBoards.runDue(new Date(noon(1).getTime() + 8 * 3_600_000))).toBeNull();
    expect((await sql`SELECT 1 FROM football_grid_boards`).length).toBe(0);
    expect(await orders()).toMatchObject([{ state: 'open' }]);
  });

  it('an order nobody comes for ends after three days and is said; the country rests a week', async () => {
    await order(noon(-4));
    expect(await countryBoards.runDue(noon())).toMatchObject({ ordered: null });
    expect(await orders()).toMatchObject([{ state: 'expired' }]);
    expect((await countryBoards.shown()).lines[0]).toMatchObject({ state: 'expired', until: noon(7).toISOString() });
    expect(await events()).toEqual([expect.stringMatching(/^warn: New Tic Tac Toe boards for Turkey were ordered and nobody made them in 72 hours\./)]);
    expect(await countryBoards.runDue(noon(6))).toMatchObject({ ordered: null });
    expect(await countryBoards.runDue(noon(8))).toMatchObject({ ordered: 'tr' });
  });

  it('where nothing good can be made, it says why once and rests a month', async () => {
    await policy('local-content.boards.never', [NATION]);
    await order();
    expect(await make()).toMatchObject({ status: 'nothing', boards: 0 });
    expect(await events()).toEqual([expect.stringMatching(/^info: No new Tic Tac Toe boards for TR: Only 0 new boards fit the rules/)]);
    expect(await countryBoards.runDue(noon(25))).toMatchObject({ ordered: null });
    expect(await countryBoards.runDue(noon(32))).toMatchObject({ ordered: 'tr' });
    expect(await countryBoards.shown()).toMatchObject({ on: true, lines: [{ market: 'tr', state: 'open' }] });
  });

  it('switched off or paused while it was at work, an order with nothing to make stays as it is', async () => {
    await policy('local-content.boards.never', [NATION]);
    await order();
    // The last thing it reads before it closes the order: from then on HQ is paused.
    let asked = 0;
    const late = new Proxy(sql, { apply: (target, self, args) => { if (String(args[0]?.[0]).includes('DISTINCT canonical_checksum')) asked += 1; return Reflect.apply(target as never, self, args); }, get: (target, key) => (key === 'begin' && asked > 0
      ? async (...args: unknown[]) => { await sql`UPDATE harness.settings SET paused = true`; return (target.begin as (...a: unknown[]) => unknown)(...args); } : Reflect.get(target, key)) });
    expect(await makeOrdered(late as never, { want: 15 })).toMatchObject({ status: 'held' });
    expect(asked).toBe(1);
    expect(await orders()).toMatchObject([{ state: 'open' }]);
    expect(await events()).toEqual([]);
  });

  it('a fault makes no board and keeps the order: answers without fame, or a set that breaks half way', async () => {
    await order();
    await write((tx) => tx`UPDATE football_grid_judge_players SET rank_score = 0`);
    await expect(make()).rejects.toThrow(/how well known/);
    await write(async (tx) => { await tx`UPDATE football_grid_judge_players p SET rank_score = f.fame FROM unnest(${men}::uuid[], ${fame}::int[]) AS f(id, fame) WHERE p.football_player_id = f.id`; });
    await sql`CREATE FUNCTION zorq_break() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.status = 'published' THEN RAISE EXCEPTION 'zorq'; END IF; RETURN NEW; END $$`;
    await sql`CREATE TRIGGER zorq_break BEFORE UPDATE ON football_grid_content_releases FOR EACH ROW EXECUTE FUNCTION zorq_break()`;
    try { await expect(make()).rejects.toThrow(/zorq/); } finally { await sql`DROP FUNCTION zorq_break() CASCADE`; }
    expect((await sql`SELECT 1 FROM football_grid_boards`).length).toBe(0);
    expect(await orders()).toMatchObject([{ state: 'open' }]);
    expect((await make()).status).toBe('made');
  });

  it('the way back of the migration runs, and the migration again after it', async () => {
    const file = (path: string) => readFile(new URL(`../../supabase/${path}`, import.meta.url), 'utf8');
    const one = await sql.reserve();
    try { await one.unsafe(await file('rollbacks/20270103190000_country_boards_refill_rollback.sql')); } finally { one.release(); }
    expect((await sql`SELECT to_regclass('harness.country_board_orders') AS t`)[0]!.t).toBeNull();
    await sql.begin(async (tx) => { await tx.unsafe(await file('migrations/20270103190000_country_boards_refill.sql')); });
    expect((await sql`SELECT value FROM harness.policies WHERE key = 'local-content.boards.on'`)[0]!.value).toBe(false);
    expect(LEAGUE).toBe('league:super-lig');
  });
});
