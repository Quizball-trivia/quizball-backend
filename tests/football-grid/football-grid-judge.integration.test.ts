import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi, type TestContext } from 'vitest';
import postgres from 'postgres';
import '../setup.js';

vi.hoisted(() => {
  process.env.FOOTBALL_GRID_RISK_HASH_SECRET = 'integration-football-grid-judge-secret-01';
});

import { canonicalFootballGridBoardChecksum } from '../../src/modules/football-grid/football-grid.content-validator.js';

/*
 * The shared judge end to end, on an invented universe (Lumen clubs, Vesper nations, Quill footballers): the real
 * builder makes a compatibility version from three releases (an old board, a themed board, a new board), then a second
 * version from a fact file that adds one footballer once. No real football content anywhere.
 */
const DB_URL = process.env.DATABASE_URL ?? 'postgresql://test:test@localhost:5432/test';
const REQUIRE_DB = process.env.FOOTBALL_GRID_REQUIRE_DB === 'true';
// Packs no other suite deals from, so match creation can only pick these boards.
const THEME = 'netherlands';
const THEMED = 'brazil';
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const RELEASES = [
  { id: uuid(996_001), version: 996_001 },
  { id: uuid(996_002), version: 996_002 },
  { id: uuid(996_003), version: 996_003 },
  { id: uuid(996_004), version: 996_004 },
];
const ROW_KEYS = ['judge-it:club:lumen-a', 'judge-it:club:lumen-b', 'judge-it:club:lumen-c'];
const COL_KEYS = ['judge-it:country:va', 'judge-it:country:vb', 'judge-it:country:vc'];
// Three footballers per (club, nation): player p of cell c plays for club ⌊c/3⌋ and nation c%3.
const playerOf = (cell: number, p: number) => uuid(997_000 + cell * 10 + p);
const PLAYER_IDS = Array.from({ length: 9 }, (_, cell) => [0, 1, 2].map((p) => playerOf(cell, p))).flat();
const ADDED_PLAYER = uuid(997_999);
// A second, unidentified record of playerOf(0, 0) (same person): only in cell 1, with its own Georgian spelling.
const TWIN_STUB = uuid(997_998);
const TWIN_STUB_KA = 'ქვილ სტაბი';
const BOARD_IDS = RELEASES.slice(0, 3).map((_, i) => uuid(998_001 + i));
// The fourth release's board, in a pack no match in this suite deals: the late-row test writes to it alone.
const LATE_BOARD_ID = uuid(998_004);
const LATE_THEME = 'georgia';
const criterionId = (release: number, axis: 'r' | 'c', i: number) => uuid(999_000 + release * 100 + (axis === 'r' ? 0 : 10) + i);

/** The answer check's model: switched off unless a test plays it. */
const model = vi.hoisted(() => ({ on: false, names: vi.fn(), recall: vi.fn(), search: vi.fn() }));
vi.mock('../../src/modules/open-answers/open-answers.check.js', async (original) => ({
  ...await original<typeof import('../../src/modules/open-answers/open-answers.check.js')>(),
  checksEnabled: () => model.on, readFootballers: model.names, recall: model.recall, search: model.search,
}));

let db: postgres.Sql;
let available = false;
let setupError: unknown = null;
let compatVersion = '';
let factVersion = '';
const users: string[] = [];
const matches: string[] = [];

type Modules = {
  repo: typeof import('../../src/modules/football-grid/football-grid.repo.js').footballGridRepo;
  service: typeof import('../../src/modules/football-grid/football-grid.service.js').footballGridService;
  judge: typeof import('../../src/modules/football-grid/football-grid-judge.service.js').footballGridJudge;
  JudgeUnavailable: typeof import('../../src/modules/football-grid/football-grid-judge.service.js').FootballGridJudgeUnavailableError;
  solo: typeof import('../../src/modules/football-grid/football-grid-solo.service.js');
  builder: typeof import('../../scripts/football-grid-judge-build.js');
  eligibility: typeof import('../../src/modules/football-grid/football-grid-eligibility.repo.js').footballGridEligibilityRepo;
};
let m: Modules;

function ready(context: TestContext): boolean {
  if (available) return true;
  context.skip(setupError instanceof Error ? setupError.message : 'local integration database unavailable');
  return false;
}

async function seed(): Promise<void> {
  for (const id of [...PLAYER_IDS, ADDED_PLAYER]) {
    const name = id === ADDED_PLAYER ? 'Nova Quillfact' : `Quill Judge ${id.slice(-4)}`;
    await db`INSERT INTO football_players (id, name, display_name, data_quality_status, fame_score)
             VALUES (${id}, ${name}, ${{ en: name }}, 'usable', ${Number(id.slice(-3))}) ON CONFLICT (id) DO NOTHING`;
  }
  for (const [index, release] of RELEASES.entries()) {
    await db`
      INSERT INTO football_grid_content_releases (id, version, status, relationship_snapshot, alias_version, resolver_policy_version,
        manifest_checksum, approved_by, approved_at, published_at)
      VALUES (${release.id}, ${release.version}, 'published', '{}', 1, 1, ${`${'7'.repeat(58)}${release.version}`}, 'integration-test', now(), now())
      ON CONFLICT (id) DO NOTHING`;
    const ids: string[] = [];
    for (const [axis, keys] of [['r', ROW_KEYS], ['c', COL_KEYS]] as const) {
      for (const [i, key] of keys.entries()) {
        const id = criterionId(index, axis, i);
        ids.push(id);
        await db`
          INSERT INTO football_grid_criteria (id, release_id, criterion_key, family, subtype, label_en, label_ka, difficulty, familiarity_score)
          VALUES (${id}, ${release.id}, ${key}, ${axis === 'r' ? 'club' : 'country'}, ${axis === 'r' ? 'senior-club-appearance' : 'nationality'},
                  ${`Invented ${key}`}, ${`გამოგონილი ${i}`}, 'easy', 50)
          ON CONFLICT (id) DO NOTHING`;
        for (let cell = 0; cell < 9; cell += 1) {
          if ((axis === 'r' ? Math.floor(cell / 3) : cell % 3) !== i) continue;
          for (let p = 0; p < 3; p += 1) {
            await db`
              INSERT INTO football_grid_criterion_memberships (release_id, criterion_id, football_player_id, relationship_subtype, verified_by, reviewed_at)
              VALUES (${release.id}, ${id}, ${playerOf(cell, p)}, 'invented', 'integration-test', now()) ON CONFLICT DO NOTHING`;
          }
        }
      }
    }
    for (const id of PLAYER_IDS) {
      const name = `Quill Judge ${id.slice(-4)}`;
      await db`
        INSERT INTO football_grid_player_aliases (release_id, football_player_id, alias, normalized_alias, locale, alias_type, acceptance_policy, reviewed_by, reviewed_at)
        VALUES (${release.id}, ${id}, ${name}, ${name.toLowerCase()}, 'en', 'full_name', 'exact', 'integration-test', now()) ON CONFLICT DO NOTHING`;
    }
    const boardId = index < 3 ? BOARD_IDS[index] : LATE_BOARD_ID;
    await db`
      INSERT INTO football_grid_boards (id, release_id, version, row_criteria, column_criteria, theme, difficulty, familiarity_score,
        canonical_checksum, approved_by, published_at)
      VALUES (${boardId}, ${release.id}, 1, ${ids.slice(0, 3)}, ${ids.slice(3)}, ${index === 1 ? THEMED : index === 3 ? LATE_THEME : THEME}, 'easy', 50,
        ${canonicalFootballGridBoardChecksum(ROW_KEYS as [string, string, string], COL_KEYS as [string, string, string])}, 'integration-test', now())
      ON CONFLICT (id) DO NOTHING`;
    for (let cell = 0; cell < 9; cell += 1) {
      for (let p = 0; p < 3; p += 1) {
        await db`
          INSERT INTO football_grid_board_answers (board_id, release_id, cell_index, football_player_id, recognizable_rank, is_sample)
          VALUES (${boardId}, ${release.id}, ${cell}, ${playerOf(cell, p)}, ${p < 2 ? p + 1 : null}, ${p === 0}) ON CONFLICT DO NOTHING`;
      }
    }
  }
}

async function seedTwinStub(): Promise<void> {
  const real = playerOf(0, 0);
  const name = `Quill Judge ${real.slice(-4)}`;
  await db`INSERT INTO football_players (id, name, display_name, data_quality_status) VALUES (${TWIN_STUB}, ${name}, ${{ en: name }}, 'pending') ON CONFLICT (id) DO NOTHING`;
  for (const criterion of [criterionId(0, 'r', 0), criterionId(0, 'c', 1)]) {
    await db`INSERT INTO football_grid_criterion_memberships (release_id, criterion_id, football_player_id, relationship_subtype, verified_by, reviewed_at)
             VALUES (${RELEASES[0].id}, ${criterion}, ${TWIN_STUB}, 'invented', 'integration-test', now()) ON CONFLICT DO NOTHING`;
  }
  await db`INSERT INTO football_grid_player_aliases (release_id, football_player_id, alias, normalized_alias, locale, alias_type, acceptance_policy, reviewed_by, reviewed_at)
           VALUES (${RELEASES[0].id}, ${TWIN_STUB}, ${TWIN_STUB_KA}, ${TWIN_STUB_KA}, 'ka', 'georgian', 'exact', 'integration-test', now()) ON CONFLICT DO NOTHING`;
}

async function buildVersions(): Promise<void> {
  const stamp = `${Date.now()}`;
  Object.assign(m.builder.COPY_REST_MS, { least: 0, most: 0 });
  compatVersion = await m.builder.build(db, { label: `it-compat-${stamp}`, compatOnly: true, wordgameKa: false, allowProduction: false });
  const facts = mkdtempSync(join(tmpdir(), 'grid-judge-facts-'));
  writeFileSync(join(facts, 'facts.jsonl'), [
    { player_id: ADDED_PLAYER, criterion_key: ROW_KEYS[0], family: 'club', origin: 'integration' },
    { player_id: ADDED_PLAYER, criterion_key: COL_KEYS[0], family: 'country', origin: 'integration' },
  ].map((fact) => JSON.stringify(fact)).join('\n'));
  writeFileSync(join(facts, 'players.jsonl'), [JSON.stringify({
    player_id: ADDED_PLAYER, name_en: 'Nova Quillfact', name_ka: 'ნოვა ქვილფაქტი',
    aliases: [{ alias: 'Nova Quillfact', locale: 'en', type: 'full_name' }, { alias: 'ნოვა ქვილფაქტი', locale: 'ka', type: 'georgian' }],
  }), JSON.stringify({
    // A curated spelling given on the stub record: it must name the canonical record after the fold.
    player_id: TWIN_STUB, name_en: 'Stub Display Name', aliases: [{ alias: 'Stubby Quillson', locale: 'en', type: 'nickname' }],
  })].join('\n'));
  writeFileSync(join(facts, 'identity.jsonl'), JSON.stringify({ stub_player_id: TWIN_STUB, identified_player_id: playerOf(0, 0) }));
  writeFileSync(join(facts, 'manifest.json'), '{}');
  factVersion = await m.builder.build(db, { label: `it-facts-${stamp}`, facts, compatOnly: false, wordgameKa: false, allowProduction: false });
}

/** Makes a built version the active one (each test sets up what it needs, so any test runs alone). */
async function activateVersion(versionId: string): Promise<void> {
  const [row] = await db<{ label: string; status: string }[]>`SELECT label, status FROM football_grid_judge_versions WHERE id = ${versionId}`;
  if (row.status !== 'active') await m.builder.activate(db, row.label);
  m.judge.resetCaches();
}

/** A sealed copy of the compatibility version, for tests that revoke one. */
async function copyOfCompatVersion(prefix: string, from = compatVersion): Promise<string> {
  const [extra] = await db<{ id: string }[]>`
    INSERT INTO football_grid_judge_versions (label) VALUES (${`${prefix}-${Date.now()}`}) RETURNING id`;
  await db`INSERT INTO football_grid_criterion_bindings (judge_version_id, criterion_id, definition_id, status, reason)
           SELECT ${extra.id}, criterion_id, definition_id, status, reason FROM football_grid_criterion_bindings WHERE judge_version_id = ${from}`;
  await db`INSERT INTO football_grid_criterion_players (judge_version_id, definition_id, football_player_id, proof_ref)
           SELECT ${extra.id}, definition_id, football_player_id, proof_ref FROM football_grid_criterion_players WHERE judge_version_id = ${from}`;
  await db`INSERT INTO football_grid_judge_players (judge_version_id, football_player_id, rank_score, name_en, name_ka, name_ru, name_el)
           SELECT ${extra.id}, football_player_id, rank_score, name_en, name_ka, name_ru, name_el FROM football_grid_judge_players WHERE judge_version_id = ${from}`;
  await db`INSERT INTO football_grid_board_certifications (judge_version_id, board_id, status, metrics)
           SELECT ${extra.id}, board_id, status, metrics FROM football_grid_board_certifications WHERE judge_version_id = ${from}`;
  await db`INSERT INTO football_grid_judge_board_hints (judge_version_id, board_id, cell_index, football_player_id, is_sample, recognizable_rank)
           SELECT ${extra.id}, board_id, cell_index, football_player_id, is_sample, recognizable_rank FROM football_grid_judge_board_hints WHERE judge_version_id = ${from}`;
  await db`UPDATE football_grid_judge_versions SET status = 'ready', ready_at = now() WHERE id = ${extra.id}`;
  return extra.id;
}

async function setRollout(percent: number): Promise<void> {
  await db`UPDATE football_grid_judge_rollout SET online_percent = ${percent}, solo_percent = ${percent}, daily_percent = ${percent}, shadow_percent = ${percent} WHERE id = 1`;
}

async function startMatch(theme = THEME): Promise<{ matchId: string; playerA: string; playerB: string; stateVersion: number; boardId: string; judgeVersionId: string | null }> {
  const stamp = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const rows = await db<{ id: string }[]>`
    INSERT INTO users (nickname, onboarding_complete) VALUES (${`judge-a-${stamp}`}, true), (${`judge-b-${stamp}`}, true) RETURNING id`;
  const [playerA, playerB] = rows.map((row) => row.id);
  users.push(playerA, playerB);
  const pairingToken = randomUUID();
  await m.repo.createPairing({ pairingToken, searchAId: randomUUID(), searchBId: randomUUID(), userAId: playerA, userBId: playerB, opponentType: 'human' });
  let state = (await m.service.createMatch({
    seriesFormat: 'single', theme, pairingToken, origin: 'private',
    players: [{ userId: playerA, seat: 1 }, { userId: playerB, seat: 2 }], openerUserId: playerA,
  })).state;
  matches.push(state.matchId);
  for (const userId of [playerA, playerB]) {
    state = await m.service.acknowledgeHandoff({ matchId: state.matchId, userId, expectedStateVersion: state.stateVersion });
  }
  for (const userId of [playerA, playerB]) {
    state = await m.service.markReady({ matchId: state.matchId, userId, commandId: randomUUID(), expectedStateVersion: state.stateVersion });
  }
  await db`UPDATE football_grid_matches SET phase_deadline_at = now() - interval '1 second' WHERE match_id = ${state.matchId}`;
  state = (await m.service.handlePhaseDeadline(state.matchId, state.stateVersion, true)).state;
  const [pin] = await db<{ board_id: string; judge_version_id: string | null }[]>`
    SELECT board_id, judge_version_id FROM football_grid_matches WHERE match_id = ${state.matchId}`;
  return { matchId: state.matchId, playerA, playerB, stateVersion: state.stateVersion, boardId: pin.board_id, judgeVersionId: pin.judge_version_id };
}

async function answer(match: { matchId: string; playerA: string; stateVersion: number }, cellIndex: number, text: string) {
  return m.service.submitAnswer({
    matchId: match.matchId, userId: match.playerA, commandId: randomUUID(), expectedStateVersion: match.stateVersion,
    cellIndex, text, locale: 'en',
  });
}

beforeAll(async () => {
  let connected = false;
  try {
    db = postgres(DB_URL, { max: 4, connect_timeout: 5, onnotice: () => {} });
    await db`SELECT 1`;
    connected = true;
    const [found] = await db<{ ok: boolean }[]>`SELECT to_regclass('public.football_grid_judge_versions') IS NOT NULL AS ok`;
    if (!found?.ok) throw new Error('football grid judge migrations are not installed');
    const judgeModule = await import('../../src/modules/football-grid/football-grid-judge.service.js');
    m = {
      repo: (await import('../../src/modules/football-grid/football-grid.repo.js')).footballGridRepo,
      service: (await import('../../src/modules/football-grid/football-grid.service.js')).footballGridService,
      judge: judgeModule.footballGridJudge,
      JudgeUnavailable: judgeModule.FootballGridJudgeUnavailableError,
      solo: await import('../../src/modules/football-grid/football-grid-solo.service.js'),
      builder: await import('../../scripts/football-grid-judge-build.js'),
      eligibility: (await import('../../src/modules/football-grid/football-grid-eligibility.repo.js')).footballGridEligibilityRepo,
    };
    await seed();
    await seedTwinStub();
    await buildVersions();
    available = true;
  } catch (error) {
    setupError = error;
    if (REQUIRE_DB || connected) throw error;
    console.warn(`\nSkipping Football Grid judge integration: ${error instanceof Error ? error.message : String(error)}\n`);
  }
}, 240_000);

afterAll(async () => {
  if (!db) return;
  if (available) {
    await setRollout(0);
    await db`UPDATE football_grid_judge_versions SET status = 'ready' WHERE status = 'active' AND id IN (${compatVersion}, ${factVersion})`;
    if (users.length > 0) {
      await db`DELETE FROM football_grid_pairings WHERE user_a_id = ANY(${users}::uuid[]) OR user_b_id = ANY(${users}::uuid[])`;
    }
  }
  await db.end({ timeout: 5 });
});

// Each test creates real matches (several transactions each): a loaded machine needs more than the 5 s default.
describe('Football Grid shared judge', { timeout: 30_000 }, () => {
  it('builds a compatibility version that certifies the three boards and leaves the release rows untouched', async (context) => {
    if (!ready(context)) return;
    const certified = await db<{ board_id: string; status: string; choice: boolean }[]>`
      SELECT board_id, status, (metrics->>'choiceOk')::boolean AS choice FROM football_grid_board_certifications
       WHERE judge_version_id = ${compatVersion} AND board_id = ANY(${BOARD_IDS}::uuid[])`;
    expect(certified.map((row) => [row.status, row.choice])).toEqual([['certified', true], ['certified', true], ['certified', true]]);
    const [status] = await db<{ status: string }[]>`SELECT status FROM football_grid_judge_versions WHERE id = ${compatVersion}`;
    expect(status.status).toBe('ready');
    const [answers] = await db<{ n: number }[]>`SELECT count(*)::int AS n FROM football_grid_board_answers WHERE board_id = ANY(${BOARD_IDS}::uuid[])`;
    expect(answers.n).toBe(81);
  });

  it('requires exact, current all-year evidence for either a whole list or one career', async context => {
    if (!ready(context)) return;
    const { certify } = await import('../../scripts/football-grid-coverage.js');
    const { coveredMiss } = await import('../../src/modules/football-grid/football-grid-coverage.js');
    const club = criterionId(0, 'r', 1);
    const country = criterionId(0, 'c', 0);
    const [binding] = await db`SELECT definition_id FROM football_grid_criterion_bindings
      WHERE judge_version_id=${factVersion} AND criterion_id=${club}`;
    const member = playerOf(3, 0);
    const other = playerOf(0, 1);
    const check = (id: string) => coveredMiss(db, factVersion, id, club, country);
    const evidence = { version: factVersion, scope: 'list', subject: binding.definition_id, family: 'club',
      members: PLAYER_IDS.slice(9, 18), coverage: 'all-years', source: 'fixture', reviewer: 'test',
      expiresAt: new Date(Date.now() + 3600000).toISOString() };
    try {
      await expect(certify(db, { ...evidence, members: evidence.members.slice(1) }, true)).rejects.toThrow('mismatch');
      await certify(db, evidence);
      expect(await check(other)).toBeNull();
      await certify(db, evidence, true);
      expect(await check(member)).toBeNull();
      expect(await check(other)).toBe('list');
      expect(await coveredMiss(db, compatVersion, other, club, country)).toBeNull();
      await db`DELETE FROM football_grid_coverage WHERE judge_version_id=${factVersion}`;
      await certify(db, { ...evidence, scope: 'career', subject: member, members: [binding.definition_id] }, true);
      expect(await coveredMiss(db, factVersion, member, country, criterionId(0, 'r', 2))).toBe('career');
      expect(await check(other)).toBeNull();
      await db`UPDATE football_grid_coverage SET reviewed_at=now()-interval '2 days',
        expires_at=now()-interval '1 day' WHERE judge_version_id=${factVersion}`;
      expect(await coveredMiss(db, factVersion, member, country, criterionId(0, 'r', 2))).toBeNull();
    } finally {
      await db`DELETE FROM football_grid_coverage WHERE judge_version_id=${factVersion}`;
    }
  });

  it('refuses a clue a career rules out only for the same usable footballer, while the row is fresh and no list proves it', async context => {
    if (!ready(context)) return;
    const { ruledOutClue } = await import('../../src/modules/football-grid/football-grid-coverage.js');
    const player = playerOf(3, 0);
    const [own, other] = [ROW_KEYS[1], ROW_KEYS[0]];
    const undo = new Error('undo');
    await db.begin(async tx => {
      const check = (source = 'it-ruled', dob = '1990-01-02') =>
        ruledOutClue(tx as unknown as postgres.Sql, factVersion, player, source, dob, own, other);
      await tx`UPDATE football_players SET transfermarkt_id='it-ruled', date_of_birth='1990-01-02' WHERE id=${player}`;
      await tx`INSERT INTO football_grid_ruled_out_clues (clue_key, bit) VALUES (${own}, 4094), (${other}, 4095)`;
      await tx`INSERT INTO football_grid_ruled_out (player_id, source_id, dob, release, clues, expires_at)
        VALUES (${player}, 'it-ruled', '1990-01-02', 'it', (repeat('0',4094)||'11')::varbit, now()+interval '1 day')`;
      // Both bits are set, but his own club is on the list: only the other one counts.
      expect(await check()).toBe(other);
      expect(await check('it-namesake')).toBeNull();
      expect(await check('it-ruled', '1991-01-02')).toBeNull();
      await tx`UPDATE football_players SET data_quality_status='needs_review' WHERE id=${player}`;
      expect(await check()).toBeNull();
      await tx`UPDATE football_players SET data_quality_status='usable' WHERE id=${player}`;
      await tx`UPDATE football_grid_ruled_out SET expires_at=now()-interval '1 minute' WHERE player_id=${player}`;
      expect(await check()).toBeNull();
      throw undo;
    }).catch(error => { if (error !== undo) throw error; });
  });

  it('propagates a fact added once to the old, themed and new boards, without touching their releases', async (context) => {
    if (!ready(context)) return;
    for (const boardId of BOARD_IDS) {
      const before = await m.judge.getJudgedBoard(boardId, compatVersion);
      const after = await m.judge.getJudgedBoard(boardId, factVersion);
      expect(m.judge.resolveTyped(before, 0, 'Nova Quillfact', []).outcome).toBe('wrong');
      expect(m.judge.resolveTyped(after, 0, 'Nova Quillfact', [])).toMatchObject({ outcome: 'correct', playerId: ADDED_PLAYER });
      expect(m.judge.resolveTyped(after, 0, 'ნოვა ქვილფაქტი', [])).toMatchObject({ outcome: 'correct', playerId: ADDED_PLAYER });
      // Only the cell whose two criteria both hold.
      expect(m.judge.resolveTyped(after, 1, 'Nova Quillfact', []).outcome).toBe('wrong');
      // The board's own published order still leads the cell (a frozen, per-version ranking).
      expect(after.validPlayerIdsByCell.get(0)?.[0]).toBe(playerOf(0, 0));
    }
    const [answers] = await db<{ n: number }[]>`
      SELECT count(*)::int AS n FROM football_grid_board_answers WHERE football_player_id = ${ADDED_PLAYER} AND board_id = ANY(${BOARD_IDS}::uuid[])`;
    expect(answers.n).toBe(0);
  });

  it('extends a sealed version with new facts only: everything else is an exact copy, the base stays as it was', async (context) => {
    if (!ready(context)) return;
    const dir = mkdtempSync(join(tmpdir(), 'grid-judge-extend-'));
    const write = (fact: object) => writeFileSync(join(dir, 'facts.jsonl'), JSON.stringify(fact));
    const [base] = await db<{ label: string }[]>`SELECT label FROM football_grid_judge_versions WHERE id = ${factVersion}`;
    const extend = async (label: string) => (await m.builder.extend(db, { label, extend: base.label, facts: dir, compatOnly: false, wordgameKa: false, allowProduction: false }))!;
    write({ player_id: ADDED_PLAYER, criterion_key: COL_KEYS[1], family: 'country' });
    writeFileSync(join(dir, 'aliases.jsonl'), JSON.stringify({ player_id: ADDED_PLAYER, alias: 'Novo', locale: 'en' }));
    const extended = await extend(`it-extend-${Date.now()}`);
    rmSync(join(dir, 'aliases.jsonl'));
    // A footballer's empty name is filled, one in place stays, and the typed form is known.
    writeFileSync(join(dir, 'names.jsonl'), JSON.stringify({ player_id: ADDED_PLAYER, ka: 'სხვა სახელი', ru: 'Нова Квиллфакт', el: 'Νόβα Κουίλφακτ' }));
    const named = await extend(`it-extend-names-${Date.now()}`);
    const [who] = await db<{ name_ka: string; name_ru: string; name_el: string }[]>`
      SELECT name_ka, name_ru, name_el FROM football_grid_judge_players WHERE judge_version_id = ${named} AND football_player_id = ${ADDED_PLAYER}`;
    expect(who).toEqual({ name_ka: 'ნოვა ქვილფაქტი', name_ru: 'Нова Квиллфакт', name_el: 'Νόβα Κουίλφακτ' });
    expect(m.judge.resolveTyped(await m.judge.getJudgedBoard(BOARD_IDS[0], named), 1, 'нова квиллфакт', []).outcome).toBe('correct');
    const [namedLabel] = await db<{ label: string }[]>`SELECT label FROM football_grid_judge_versions WHERE id = ${named}`;
    expect((await m.builder.languageProblems(db, namedLabel.label)).some((line) => line.includes('rows or columns'))).toBe(true);
    writeFileSync(join(dir, 'names.jsonl'), JSON.stringify({ player_id: ADDED_PLAYER, ru: 'Nova' }));
    await expect(extend(`it-extend-names-refused-${Date.now()}`)).rejects.toThrow(/not written in its language/);
    rmSync(join(dir, 'names.jsonl'));
    const before = await m.judge.getJudgedBoard(BOARD_IDS[0], factVersion);
    const after = await m.judge.getJudgedBoard(BOARD_IDS[0], extended);
    expect(m.judge.resolveTyped(before, 1, 'Nova Quillfact', []).outcome).toBe('wrong');
    expect(m.judge.resolveTyped(after, 1, 'Nova Quillfact', [])).toMatchObject({ outcome: 'correct', playerId: ADDED_PLAYER });
    expect(m.judge.resolveTyped(before, 0, 'Novo', []).outcome).toBe('wrong');
    expect(m.judge.resolveTyped(after, 1, 'novo', [])).toMatchObject({ outcome: 'correct', playerId: ADDED_PLAYER });
    expect(after.validPlayerIdsByCell.get(0)).toEqual(before.validPlayerIdsByCell.get(0));
    const refused = `it-extend-refused-${Date.now()}`;
    write({ player_id: uuid(997_123), criterion_key: COL_KEYS[1], family: 'country' });
    await expect(extend(refused)).rejects.toThrow(/not a footballer/);
    write({ player_id: ADDED_PLAYER, criterion_key: COL_KEYS[1], family: 'country', op: 'retract' });
    await expect(extend(refused)).rejects.toThrow(/needs allowRetract/);
    await expect(m.builder.extend(db, { label: refused, extend: base.label, facts: dir, compatOnly: false, wordgameKa: false, allowProduction: false, allowRetract: true })).rejects.toThrow(/nothing to retract/);
    // A wrong fact is taken out of the next version; the version it came from and its other squares stay as they were.
    const [wrongBase] = await db<{ label: string }[]>`SELECT label FROM football_grid_judge_versions WHERE id = ${extended}`;
    const corrected = await m.builder.extend(db, { label: `it-extend-retract-${Date.now()}`, extend: wrongBase.label, facts: dir, compatOnly: false, wordgameKa: false, allowProduction: false, allowRetract: true });
    const fixed = await m.judge.getJudgedBoard(BOARD_IDS[0], corrected);
    expect(m.judge.resolveTyped(fixed, 1, 'Nova Quillfact', []).outcome).toBe('wrong');
    expect(m.judge.resolveTyped(fixed, 0, 'Nova Quillfact', []).outcome).toBe(m.judge.resolveTyped(after, 0, 'Nova Quillfact', []).outcome);
    expect(m.judge.resolveTyped(after, 1, 'Nova Quillfact', []).outcome).toBe('correct');
    // Taking away one of a square's two well-known answers hands its place to one the boards already know, if one is left.
    const [star, known] = [playerOf(1, 0), playerOf(4, 0)];
    const without = async (label: string, facts: unknown[]) => {
      writeFileSync(join(dir, 'facts.jsonl'), facts.map((fact) => JSON.stringify(fact)).join('\n'));
      const id = (await m.builder.extend(db, { label: `${label}-${Date.now()}`, extend: wrongBase.label, facts: dir, compatOnly: false, wordgameKa: false, allowProduction: false, allowRetract: true }))!;
      const hints = await db<{ id: string; rank: number }[]>`SELECT football_player_id::text AS id, recognizable_rank AS rank FROM football_grid_judge_board_hints WHERE judge_version_id = ${id} AND board_id = ${BOARD_IDS[0]} AND cell_index = 1 ORDER BY 2`;
      const [board] = await db<{ status: string }[]>`SELECT status FROM football_grid_board_certifications WHERE judge_version_id = ${id} AND board_id = ${BOARD_IDS[0]}`;
      return { id, hints: hints.map((hint) => [hint.id, hint.rank]), status: board.status };
    };
    const gone = { player_id: star, criterion_key: COL_KEYS[1], family: 'country', op: 'retract' };
    const both = [gone, { ...gone, player_id: playerOf(1, 1) }, ...[playerOf(4, 0), playerOf(4, 1)].map((player_id) => ({ player_id, criterion_key: ROW_KEYS[0], family: 'club' }))];
    expect(await without('it-hint-both', both)).toMatchObject({ hints: [[playerOf(4, 1), 1], [playerOf(4, 0), 2]], status: 'certified' });
    expect(m.builder.parseArgs(['--allow-retract']).allowRetract).toBe(true);
    for (const arg of ['--allow-retract=false', '--allow-retract=0', '--allow-retract=']) expect(() => m.builder.parseArgs([arg])).toThrow(/Unknown argument/);
    const moved = await without('it-hint-moved', [gone, { player_id: known, criterion_key: ROW_KEYS[0], family: 'club' }]);
    expect(moved).toMatchObject({ hints: [[known, 1], [playerOf(1, 1), 2]], status: 'certified' });
    // A full build from the releases, which still hold the answer taken back, must not bring it back by itself.
    await activateVersion(moved.id);
    const rebuilt = `it-returning-${Date.now()}`;
    await expect(m.builder.build(db, { label: rebuilt, compatOnly: true, wordgameKa: false, allowProduction: false })).rejects.toThrow(/taken back from the answers in use would return/);
    await m.builder.discard(db, rebuilt);
    // Nor does a version made from an older one.
    writeFileSync(join(dir, 'facts.jsonl'), JSON.stringify({ player_id: ADDED_PLAYER, criterion_key: COL_KEYS[1], family: 'country', op: 'retract' }));
    const older = `it-older-${Date.now()}`;
    await m.builder.extend(db, { label: older, extend: wrongBase.label, facts: dir, compatOnly: false, wordgameKa: false, allowProduction: false, allowRetract: true });
    await expect(m.builder.activate(db, older)).rejects.toThrow(/would bring back 1 answers taken back since/);
    // A full build that takes it back itself is fine, and lists only what it really took away.
    const full = mkdtempSync(join(tmpdir(), 'grid-judge-full-'));
    const noCountry = (player_id: string) => JSON.stringify({ player_id, criterion_key: COL_KEYS[1], family: 'country', op: 'retract' });
    writeFileSync(join(full, 'facts.jsonl'), [noCountry(star), noCountry(ADDED_PLAYER)].join('\n'));
    for (const file of ['players.jsonl', 'identity.jsonl']) writeFileSync(join(full, file), '');
    writeFileSync(join(full, 'manifest.json'), '{}');
    const fullId = await m.builder.build(db, { label: `it-full-${Date.now()}`, facts: full, compatOnly: false, wordgameKa: false, allowProduction: false });
    const [fullRow] = await db<{ taken: string[] }[]>`SELECT source->'takenBack' AS taken FROM football_grid_judge_versions WHERE id = ${fullId}`;
    expect(fullRow.taken).toEqual([`${COL_KEYS[1]}|${star}`]);
    // One that merely lacks the answer, without listing it, would lose the correction at the next automatic update.
    const [bare] = await db<{ label: string }[]>`SELECT label FROM football_grid_judge_versions WHERE id = ${await copyOfCompatVersion('it-bare', moved.id)}`;
    await expect(m.builder.activate(db, bare.label)).rejects.toThrow(/would bring back 1 answers taken back since/);
    // Nor does an automatic update; a person can put it back.
    const [movedRow] = await db<{ label: string; taken: string[] }[]>`SELECT label, source->'takenBack' AS taken FROM football_grid_judge_versions WHERE id = ${moved.id}`;
    expect(movedRow.taken).toContain(`${COL_KEYS[1]}|${star}`);
    writeFileSync(join(dir, 'facts.jsonl'), JSON.stringify({ player_id: star, criterion_key: COL_KEYS[1], family: 'country' }));
    const again = { extend: movedRow.label, facts: dir, compatOnly: false, wordgameKa: false, allowProduction: false };
    expect(await m.builder.extend(db, { ...again, label: `it-again-${Date.now()}` })).toBeNull();
    // Somebody's note under a person's name does not put it back; a person's yes in HQ puts the answer back by itself.
    const said = (detail: string) => write({ player_id: star, criterion_key: COL_KEYS[1], family: 'country', evidence: [{ source: 'person', detail }] });
    said('looks fine to me');
    expect(await m.builder.extend(db, { ...again, label: `it-note-${Date.now()}` })).toBeNull();
    said('a person in HQ said it is right, noted on 2030-01-02');
    const approved = await m.builder.extend(db, { ...again, label: `it-approved-${Date.now()}` });
    const [afterYes] = await db<{ taken: string[] }[]>`SELECT source->'takenBack' AS taken FROM football_grid_judge_versions WHERE id = ${approved}`;
    expect(afterYes.taken ?? []).not.toContain(`${COL_KEYS[1]}|${star}`);
    expect(await db`
      SELECT 1 FROM football_grid_criterion_players cp JOIN football_grid_criterion_definitions d ON d.id = cp.definition_id
       WHERE cp.judge_version_id = ${approved} AND d.entity_ref = ${COL_KEYS[1]} AND cp.football_player_id = ${star}`).toHaveLength(1);
    writeFileSync(join(dir, 'facts.jsonl'), JSON.stringify({ player_id: star, criterion_key: COL_KEYS[1], family: 'country' }));
    const putBack = await m.builder.extend(db, { ...again, label: `it-put-back-${Date.now()}`, allowRetract: true });
    const [{ taken }] = await db<{ taken: string[] }[]>`SELECT source->'takenBack' AS taken FROM football_grid_judge_versions WHERE id = ${putBack}`;
    expect(taken ?? []).not.toContain(`${COL_KEYS[1]}|${star}`);
    await db`UPDATE football_grid_judge_versions SET status = 'ready' WHERE id = ${moved.id}`;
    m.judge.resetCaches();
    expect(await without('it-hint-short', [gone, { ...gone, player_id: playerOf(0, 0) }])).toMatchObject({ hints: [[star, 1], [playerOf(1, 1), 2]], status: 'rejected' });
    writeFileSync(join(dir, 'facts.jsonl'), [{}, { op: 'retract' }].map((op) => JSON.stringify({ player_id: ADDED_PLAYER, criterion_key: COL_KEYS[1], family: 'country', ...op })).join('\n'));
    await expect(m.builder.extend(db, { label: `it-extend-both-${Date.now()}`, extend: wrongBase.label, facts: dir, compatOnly: false, wordgameKa: false, allowProduction: false, allowRetract: true })).rejects.toThrow(/both added and retracted/);
    // Nobody is his own teammate, whether the fact says so by its family or only by its key.
    for (const family of ['teammate', 'club']) {
      write({ player_id: ADDED_PLAYER, criterion_key: `teammate:${ADDED_PLAYER}`, family });
      await expect(extend(refused)).rejects.toThrow(/his own teammate/);
    }
    // Two spells that only share a calendar year are no shared season.
    write({ player_id: ADDED_PLAYER, criterion_key: `teammate:${playerOf(1, 1)}`, family: 'teammate', evidence: [{ source: 'W', detail: 'both at Vesper Athletic 2015-15 (other=Q1)' }] });
    await expect(extend(refused)).rejects.toThrow(/a season both played in/);
    for (const family of ['trophy_award', 'club']) {
      write({ player_id: ADDED_PLAYER, criterion_key: 'trophy:vesper-cup', family });
      await expect(extend(refused)).rejects.toThrow(/appearance in the winning campaign/);
    }
    write({ player_id: ADDED_PLAYER, criterion_key: COL_KEYS[1], family: 'country' });
    writeFileSync(join(dir, 'aliases.jsonl'), JSON.stringify({ player_id: uuid(997_123), alias: 'Novo', locale: 'en' }));
    await expect(extend(refused)).rejects.toThrow(/not a footballer/);
    writeFileSync(join(dir, 'aliases.jsonl'), JSON.stringify({ player_id: ADDED_PLAYER, alias: 'Novo', locale: 'xx' }));
    await expect(extend(refused)).rejects.toThrow(/not a language/);
    const [left] = await db<{ n: number }[]>`SELECT count(*)::int AS n FROM football_grid_judge_versions WHERE label = ${refused}`;
    expect(left.n).toBe(0);
  });

  it('pins the active version at match creation and keeps it across activation of a newer one and cache loss', async (context) => {
    if (!ready(context)) return;
    await m.builder.activate(db, (await db<{ label: string }[]>`SELECT label FROM football_grid_judge_versions WHERE id = ${compatVersion}`)[0].label);
    await setRollout(100);
    const early = await startMatch();
    expect(early.judgeVersionId).toBe(compatVersion);
    await m.builder.activate(db, (await db<{ label: string }[]>`SELECT label FROM football_grid_judge_versions WHERE id = ${factVersion}`)[0].label);
    m.judge.resetCaches();
    const late = await startMatch();
    expect(late.judgeVersionId).toBe(factVersion);
    // The early match is still judged by what it started with, after another replica (cold caches) takes over.
    const refused = await answer(early, 0, 'Nova Quillfact');
    expect(refused.outcome).toBe('wrong');
    const accepted = await answer(late, 0, 'Nova Quillfact');
    expect(accepted).toMatchObject({ outcome: 'correct', resolvedPlayerId: ADDED_PLAYER });
    const [claim] = await db<{ accepted_alias_id: string | null; accepted_judge_alias_id: string | null }[]>`
      SELECT accepted_alias_id, accepted_judge_alias_id FROM football_grid_claims WHERE match_id = ${late.matchId}`;
    expect(claim.accepted_alias_id).toBeNull();
    expect(claim.accepted_judge_alias_id).toBeNull();

    // The result screen and the daily review show the answers that judged the game, not the board's frozen list.
    const judged = await m.judge.getJudgedBoard(late.boardId, factVersion);
    const samples = await m.repo.getCuratedResultSamples(late.matchId);
    expect(samples.length).toBeGreaterThan(0);
    for (const cell of samples) {
      for (const player of cell.players) expect(judged.validPlayerIdsByCell.get(cell.cellIndex)).toContain(player.playerId);
    }
    // The early match shows what judged it: the older answers, without the footballer added since.
    const older = await m.judge.getJudgedBoard(early.boardId, compatVersion);
    const earlySamples = await m.repo.getCuratedResultSamples(early.matchId);
    expect(earlySamples.length).toBeGreaterThan(0);
    for (const cell of earlySamples) {
      for (const player of cell.players) expect(older.validPlayerIdsByCell.get(cell.cellIndex)).toContain(player.playerId);
    }
    expect(earlySamples.flatMap((cell) => cell.players.map((player) => player.playerId))).not.toContain(ADDED_PLAYER);
    expect(await m.eligibility.getActiveVersionForBoard(db, late.boardId, false)).toBe(factVersion);
    const review = await m.solo.footballGridSoloService.samples(late.boardId, 50);
    expect(review[0].players.map((player) => player.playerId)).toEqual(expect.arrayContaining([ADDED_PLAYER]));
    // While some daily runs are still judged by the board's own list (a partial rollout), the review shows that list.
    await db`UPDATE football_grid_judge_rollout SET daily_percent = 50 WHERE id = 1`;
    try {
      const legacy = await m.solo.footballGridSoloService.samples(late.boardId, 50);
      expect(legacy[0].players.map((player) => player.playerId)).not.toContain(ADDED_PLAYER);
    } finally {
      await setRollout(100);
    }
  });

  it('has the database count the rows of a new version before it is ready, built or extended', async (context) => {
    if (!ready(context)) return;
    // Only a requested count moves `analyze_count`; the database's own ones are counted apart.
    const counts = async () => new Map((await db<{ name: string; n: number }[]>`
      SELECT relname AS name, analyze_count::int AS n FROM pg_stat_user_tables WHERE relname = ANY(${m.builder.VERSION_TABLES}::text[])`).map((row) => [row.name, row.n]));
    const countedSince = async (before: Map<string, number>) => {
      const now = await counts();
      return m.builder.VERSION_TABLES.filter((table) => (now.get(table) ?? 0) > (before.get(table) ?? 0));
    };
    const label = `it-counted-${Date.now()}`;
    const first = await counts();
    await m.builder.build(db, { label, compatOnly: true, wordgameKa: false, allowProduction: false });
    expect(await countedSince(first)).toEqual(m.builder.VERSION_TABLES);

    const dir = mkdtempSync(join(tmpdir(), 'grid-counted-'));
    const [criterion] = await db<{ player: string }[]>`SELECT football_player_id::text AS player FROM football_grid_judge_players p JOIN football_grid_judge_versions v ON v.id = p.judge_version_id WHERE v.label = ${label} LIMIT 1`;
    writeFileSync(join(dir, 'facts.jsonl'), JSON.stringify({ player_id: criterion.player, criterion_key: COL_KEYS[1], family: 'country' }));
    writeFileSync(join(dir, 'names.jsonl'), JSON.stringify({ player_id: criterion.player, el: 'Νόβα' }));
    const second = await counts();
    expect(await m.builder.extend(db, { label: `${label}-more`, extend: label, facts: dir, compatOnly: false, wordgameKa: false, allowProduction: false })).not.toBeNull();
    expect(await countedSince(second)).toEqual(m.builder.VERSION_TABLES);
  });

  it('never deals a board the active version cannot judge or marks not dealable, and still judges it', async (context) => {
    if (!ready(context)) return;
    await activateVersion(factVersion);
    const picked = (metrics: object | null, status = 'certified', allowUnjudged = false) => {
      const marker = new Error('rollback');
      let id: string | null = null;
      return db.begin(async (tx) => {
        // Certifications of a sealed version are frozen; the fixture changes them inside a transaction it rolls back.
        await tx`SET LOCAL session_replication_role = replica`;
        if (metrics) await tx`UPDATE football_grid_board_certifications SET status = ${status}, metrics = ${db.json(metrics as never)} WHERE judge_version_id = ${factVersion}`;
        else await tx`DELETE FROM football_grid_board_certifications WHERE judge_version_id = ${factVersion}`;
        id = await m.repo.selectBoardIdForUsers(tx as never, [], THEME, [], 'gentle', allowUnjudged);
        throw marker;
      }).catch((error) => { if (error !== marker) throw error; return id; });
    };
    expect(await picked({ dealable: true })).not.toBeNull();
    // Versions sealed before the mark existed deal as before.
    expect(await picked({})).not.toBeNull();
    expect(await picked({ dealable: false })).toBeNull();
    expect(await picked({}, 'rejected')).toBeNull();
    expect(await picked(null)).toBeNull();
    // The last resort takes a board the version never looked at, never one it refused.
    expect(await picked(null, 'certified', true)).not.toBeNull();
    expect(await picked({ dealable: false }, 'certified', true)).toBeNull();
    expect(await picked({}, 'rejected', true)).toBeNull();
    expect((await m.judge.getJudgedBoard(BOARD_IDS[0], factVersion)).boardPlayerIds.length).toBeGreaterThan(0);
  });

  it('takes another footballer\'s name off a footballer and shows him by his own', async (context) => {
    if (!ready(context)) return;
    const dir = mkdtempSync(join(tmpdir(), 'grid-judge-wrong-name-'));
    const put = (file: string, rows: object[]) => writeFileSync(join(dir, file), rows.map((row) => JSON.stringify(row)).join('\n'));
    const [base] = await db<{ label: string }[]>`SELECT label FROM football_grid_judge_versions WHERE id = ${factVersion}`;
    const stamp = Date.now();
    const extend = (label: string, from: string, allowRetract = true) => m.builder.extend(db, { label: `it-wrong-name-${label}-${stamp}`, extend: from, facts: dir, compatOnly: false, wordgameKa: false, allowProduction: false, allowRetract });
    // The little one of the square carries the name of a star who does not fit it.
    const star = { player_id: randomUUID(), name_en: 'Quenn Sablewick', name_ka: 'ქვენ საბლვიკი', name_ru: 'Квенн Сейблвик', name_el: 'Κουέν Σέιμπλγουικ', name_ar: 'كوين سابلويك' };
    const little = { player_id: randomUUID(), name_en: 'Quenn', name_ka: star.name_ka, name_ru: 'Квенн', name_el: 'Κουέν', name_ar: 'كوين' };
    put('players.jsonl', [star, little]);
    put('facts.jsonl', [[star, 1], [little, 0]].flatMap(([player, i]) => [
      { player_id: (player as typeof star).player_id, criterion_key: ROW_KEYS[i as number], family: 'club' },
      { player_id: (player as typeof star).player_id, criterion_key: COL_KEYS[i as number], family: 'country' },
    ]));
    // Written one way in the version and another in the correction: ё or е, a hyphen, capitals, the surname first.
    put('aliases.jsonl', [['Квённ Сёйблвик', 'ru'], ['Сейблвик, Квенн', 'ru'], ['Сейблвик', 'ru']].map(([alias, locale]) => ({ player_id: little.player_id, alias, locale })));
    const wrongId = (await extend('base', base.label))!;
    const [wrong] = await db<{ label: string }[]>`SELECT label FROM football_grid_judge_versions WHERE id = ${wrongId}`;
    const reads = async (version: string, text: string) => m.judge.resolveTyped(await m.judge.getJudgedBoard(BOARD_IDS[0], version), 0, text, []);
    expect(await reads(wrongId, star.name_ka)).toMatchObject({ outcome: 'correct', playerId: little.player_id });

    for (const file of ['players.jsonl', 'aliases.jsonl', 'facts.jsonl']) put(file, []);
    const off = { player_id: little.player_id, remove: [star.name_ka, 'квенн-сейблвик', 'Сёйблвик'], ka: 'ქვენი' };
    const refusals: Array<[object, RegExp]> = [
      [{ ...off, ka: undefined }, /without his own in its place/],
      [{ ...off, ka: star.name_ka }, /wrong too/],
      [{ ...off, ka: 'Quenn' }, /not written in its language/],
      [{ ...off, ka: 'ქ'.repeat(161) }, /too long/],
      // Every last word of a shown name is accepted too, so taking off the surname alone would change nothing.
      [{ player_id: little.player_id, remove: ['საბლვიკი'] }, /without his own in its place/],
      [{ ...off, remove: [...off.remove, 'საბლვიკი'], ka: 'ნოვა საბლვიკი' }, /wrong too/],
      [{ ...off, remove: [...off.remove, little.name_ar] }, /Arabic name/],
      [{ ...off, remove: [...off.remove, 'სხვა'] }, /has no spelling/],
      [{ ...off, remove: [little.name_en.toUpperCase()] }, /English name/],
      [{ ...off, remove: [] }, /no spelling to take off/],
      [{ ...off, player_id: randomUUID() }, /not a footballer/],
    ];
    for (const [row, message] of refusals) {
      put('wrong-names.jsonl', [row]);
      await expect(extend('refused', wrong.label)).rejects.toThrow(message);
    }
    put('wrong-names.jsonl', [off]);
    await expect(extend('refused', wrong.label, false)).rejects.toThrow(/needs allowRetract/);
    put('aliases.jsonl', [{ player_id: little.player_id, alias: 'Саблвик', locale: 'ru' }, { player_id: little.player_id, alias: 'СЕЙБЛВИК', locale: 'ru' }]);
    await expect(extend('refused', wrong.label)).rejects.toThrow(/both added and taken off/);
    put('aliases.jsonl', []);
    expect((await db`SELECT 1 FROM football_grid_judge_versions WHERE label = ${`it-wrong-name-refused-${stamp}`}`).length).toBe(0);

    const fixedId = (await extend('fixed', wrong.label))!;
    for (const text of [...off.remove, 'საბლვიკი', 'Квённ Сёйблвик', 'Сейблвик Квенн', 'Сейблвик']) expect((await reads(fixedId, text)).outcome, text).toBe('wrong');
    for (const text of ['ქვენი', 'Quenn', 'Квенн']) expect(await reads(fixedId, text), text).toMatchObject({ outcome: 'correct', playerId: little.player_id });
    const shown = await db<{ id: string; ka: string }[]>`SELECT football_player_id::text AS id, name_ka AS ka FROM football_grid_judge_players WHERE judge_version_id = ${fixedId} AND football_player_id = ANY(${[star.player_id, little.player_id]}::uuid[])`;
    expect(new Map(shown.map((row) => [row.id, row.ka]))).toEqual(new Map([[star.player_id, star.name_ka], [little.player_id, 'ქვენი']]));
    // The version it came from stays as it was, for the games pinned to it.
    expect(await reads(wrongId, star.name_ka)).toMatchObject({ outcome: 'correct', playerId: little.player_id });

    // An automatic update that offers the name again leaves it out; a person can put it back.
    const [fixed] = await db<{ label: string }[]>`SELECT label FROM football_grid_judge_versions WHERE id = ${fixedId}`;
    const listed = async (id: string) => (await db<{ list: string[] | null }[]>`SELECT source->'takenBackNames' AS list FROM football_grid_judge_versions WHERE id = ${id}`)[0].list ?? [];
    // The surname alone was accepted as the last word of the wrong name shown for him, so it is remembered as well.
    expect((await listed(fixedId)).map((entry) => entry.split('|')[0]).sort()).toEqual(['квенн сеиблвик', 'сеиблвик', 'საბლვიკი', 'საბლვიკი ქვენ']);
    put('wrong-names.jsonl', []);
    put('aliases.jsonl', [{ player_id: little.player_id, alias: 'сёйблвик', locale: 'ru' }, { player_id: little.player_id, alias: 'საბლვიკი', locale: 'ka' }]);
    expect(await extend('offered', fixed.label, false)).toBeNull();
    put('aliases.jsonl', [{ player_id: little.player_id, alias: 'сёйблвик', locale: 'ru' }, { player_id: little.player_id, alias: 'Квеннушка', locale: 'ru' }]);
    const laterId = (await extend('later', fixed.label, false))!;
    expect((await reads(laterId, 'Сейблвик')).outcome).toBe('wrong');
    expect((await reads(laterId, 'Квеннушка')).outcome).toBe('correct');
    expect(await listed(laterId)).toEqual(await listed(fixedId));
    // His Georgian name is a good one, so the one offered here is not used and stays on the list.
    put('names.jsonl', [{ player_id: little.player_id, ka: star.name_ka }]);
    const putBackId = (await extend('put-back', fixed.label))!;
    put('names.jsonl', []);
    expect((await reads(putBackId, 'Сейблвик')).outcome).toBe('correct');
    expect((await listed(putBackId)).length).toBe(3);

    // Nor does it come back with a version made from an older one, or with a full build from the releases.
    await activateVersion(fixedId);
    const [older] = await db<{ label: string }[]>`SELECT label FROM football_grid_judge_versions WHERE id = ${(await extend('older', wrong.label))!}`;
    await expect(m.builder.activate(db, older.label)).rejects.toThrow(/would bring back 4 names taken back since/);
    put('aliases.jsonl', []);
    const [holder] = await db<{ id: string }[]>`SELECT football_player_id::text AS id FROM football_grid_judge_aliases WHERE judge_version_id = ${fixedId} AND alias = ${TWIN_STUB_KA}`;
    put('wrong-names.jsonl', [{ player_id: holder.id, remove: [TWIN_STUB_KA] }]);
    const twinId = (await extend('twin', fixed.label))!;
    await activateVersion(twinId);
    await expect(m.builder.build(db, { label: `it-wrong-name-full-${stamp}`, compatOnly: true, wordgameKa: false, allowProduction: false })).rejects.toThrow(/names taken back from the answers in use would return/);
    await m.builder.discard(db, `it-wrong-name-full-${stamp}`);
    await expect(m.builder.build(db, { label: `it-wrong-name-full-${stamp}`, facts: dir, compatOnly: false, wordgameKa: false, allowProduction: false })).rejects.toThrow(/read by --extend only/);
    await db`UPDATE football_grid_judge_versions SET status = 'ready' WHERE id = ${twinId}`;
    m.judge.resetCaches();
  });

  it('folds a second record into the footballer who stays, in an ordinary update and every one after it', async (context) => {
    if (!ready(context)) return;
    const { foldsAway } = await import('../../scripts/football-grid-nightly.js');
    const dir = mkdtempSync(join(tmpdir(), 'grid-judge-second-'));
    const put = (file: string, rows: object[]) => writeFileSync(join(dir, file), rows.map((row) => JSON.stringify(row)).join('\n'));
    const [base] = await db<{ label: string }[]>`SELECT label FROM football_grid_judge_versions WHERE id = ${factVersion}`;
    const stamp = Date.now();
    const extend = (label: string, from: string, allowRetract = false) => m.builder.extend(db, { label: `it-second-${label}-${stamp}`, extend: from, facts: dir, approvedLinks: join(dir, 'approved.jsonl'), compatOnly: false, wordgameKa: false, allowProduction: false, allowRetract });
    const labelOf = async (id: string) => (await db<{ label: string }[]>`SELECT label FROM football_grid_judge_versions WHERE id = ${id}`)[0].label;
    const reads = async (version: string, cell: number, text: string) => m.judge.resolveTyped(await m.judge.getJudgedBoard(BOARD_IDS[0], version), cell, text, []);
    const man = { player_id: randomUUID(), name_en: 'Heubin Sorrel', name_ka: 'ჰეუბინ სორელი', name_ru: 'Хёбин Соррель', name_el: 'Χεουμπίν Σορέλ', name_ar: 'هيوبين سوريل', transfermarkt_id: `${stamp}`, date_of_birth: '1991-03-05' };
    // His second record has his name the other way round, one club more, and a Georgian spelling of its own.
    const second = { player_id: randomUUID(), name_en: 'Sorrel Heubin', name_ka: 'სორელ ჰეიბინი', name_ru: 'Соррел Хеубин', name_el: 'Σορέλ Χεουμπίν', name_ar: 'سوريل هيوبين' };
    const fact = (player: { player_id: string }, key: string, more: object = {}) => ({ player_id: player.player_id, criterion_key: key, family: key.includes(':club:') ? 'club' : 'country', ...more });
    put('players.jsonl', [man, second]);
    put('facts.jsonl', [fact(man, ROW_KEYS[0]), fact(man, COL_KEYS[0]), fact(second, ROW_KEYS[1]), fact(second, ROW_KEYS[2]), fact(second, COL_KEYS[0]), fact(second, COL_KEYS[1])]);
    put('approved.jsonl', []);
    const twiceId = (await extend('twice', base.label))!;
    // Once valued as a star, so the second record is never read as a slip for the first.
    await db`UPDATE football_players SET peak_value_eur = 80000000 WHERE id = ${second.player_id}`;
    // As a correction left it: taken off the second record because the first one has it (the country), and because it was wrong (a club).
    put('players.jsonl', []);
    put('facts.jsonl', [fact(second, COL_KEYS[0], { op: 'retract' }), fact(second, ROW_KEYS[2], { op: 'retract' })]);
    const twice = await labelOf((await extend('taken', await labelOf(twiceId), true))!);
    const [before] = await db<{ id: string }[]>`SELECT id FROM football_grid_judge_versions WHERE label = ${twice}`;
    for (const text of ['Sorrel Heubin', 'სორელ ჰეიბინი']) expect((await reads(before.id, 0, text)).outcome, text).toBe('wrong');

    // Two well-known answers of the first square are one man too.
    const [first, other] = [playerOf(0, 0), playerOf(0, 1)];
    const link = { stub_player_id: second.player_id, identified_player_id: man.player_id };
    put('facts.jsonl', []);
    const elsewhere = { id: randomUUID(), tm: `${stamp + 1}` };
    const older = randomUUID();
    await db`INSERT INTO football_players (id, name, transfermarkt_id, date_of_birth) VALUES (${elsewhere.id}, 'Heubin Sorrel', ${elsewhere.tm}, NULL), (${older}, 'Heubin Sorrel', NULL, '1961-01-01')`;
    const stay = `${man.player_id}`;
    // The same man by name only: another Wikidata number, a birthday some days or a year off.
    const [numbered, days, year] = [randomUUID(), randomUUID(), randomUUID()];
    await db`UPDATE football_players SET wikidata_id = ${`Q${stamp}`} WHERE id = ${stay}`;
    await db`INSERT INTO football_players (id, name, wikidata_id, date_of_birth) VALUES (${numbered}, 'Heubin Sorrel', ${`Q${stamp + 1}`}, NULL), (${days}, 'Heubin Sorrel', NULL, '1991-03-08'), (${year}, 'Heubin Sorrel', NULL, '1992-01-01')`;
    const twin = (stub: string) => ({ ...link, stub_player_id: stub });
    const refusals: Array<[object[], RegExp, object[]?]> = [
      [[twin(numbered)], /different Wikidata numbers/],
      [[twin(days)], /different birthdays/],
      [[twin(year)], /different birthdays/],
      [[twin(days)], /different birthdays/, [{ ...twin(days), proof: 'read', despite: ['wikidata'] }]],
      [[twin(days)], /without a written proof/, [{ ...twin(days), proof: ' ', despite: ['birthday'] }]],
      [[link], /not on the approved list/, []],
      [[link], /not on the approved list/, [{ ...link, identified_player_id: first, proof: 'read' }]],
      [[], /is short: 1 of 1/, [link]],
      [[link], /is short: 1 of 2/, [{ ...link, proof: 'read' }, { stub_player_id: other, identified_player_id: first, proof: 'read' }]],
      [[{ ...link, stub_player_id: man.player_id }], /to itself/],
      [[link, { ...link, identified_player_id: first }], /to two records/, [{ ...link, proof: 'read' }]],
      [[link, { stub_player_id: man.player_id, identified_player_id: first }], /chains through/],
      [[{ ...link, identified_player_id: elsewhere.id }], /no record can be folded into it/],
      [[{ ...link, stub_player_id: elsewhere.id }], /different Transfermarkt numbers/],
      [[{ ...link, stub_player_id: older }], /different birthdays/],
      // Each fits the record that stays, but they are two men.
      [[{ stub_player_id: man.player_id, identified_player_id: first }, { stub_player_id: elsewhere.id, identified_player_id: first }], /different Transfermarkt numbers/],
      [[{ ...link, stub_player_id: randomUUID() }], /has no record/],
      [[{ stub_player_id: TWIN_STUB, identified_player_id: man.player_id }], /folded into another record/],
    ];
    for (const [rows, message, approved] of refusals) {
      put('identity.jsonl', rows);
      put('approved.jsonl', approved ?? [...new Map(rows.map((row) => [(row as typeof link).stub_player_id, { ...row, proof: 'read' }])).values()]);
      await expect(extend('refused', twice), `${message}`).rejects.toThrow(message);
    }
    rmSync(join(dir, 'identity.jsonl'));
    put('approved.jsonl', [link]);
    await expect(extend('refused', twice)).rejects.toThrow(/is short/);

    // The same morning brings a fact and a name under the second record: they are his.
    const both = [link, { stub_player_id: other, identified_player_id: first }];
    put('identity.jsonl', both);
    put('approved.jsonl', both.map((row) => ({ ...row, proof: 'read' })));
    const known = playerOf(1, 0);
    put('facts.jsonl', [fact(second, COL_KEYS[2]), fact({ player_id: known }, COL_KEYS[0])]);
    put('aliases.jsonl', [{ player_id: second.player_id, alias: 'Sorrelinho', locale: 'pt' }]);
    expect(await foldsAway(db, before.id, dir)).toBe(true);
    const foldedId = (await extend('folded', twice))!;
    expect(await foldsAway(db, foldedId, dir)).toBe(false);
    for (const text of ['Heubin Sorrel', 'Sorrel Heubin', 'ჰეუბინ სორელი', 'სორელ ჰეიბინი', 'Соррел Хеубин', 'Χεουμπίν Σορέλ', 'سوريل هيوبين', 'Sorrelinho']) {
      // The square of his own club, and the one only his second record had.
      for (const cell of [0, 2, 3, 4]) expect(await reads(foldedId, cell, text), `${text} in ${cell}`).toMatchObject({ outcome: 'correct', playerId: man.player_id });
      expect((await reads(foldedId, 6, text)).outcome, `${text}, the club taken off him`).toBe('wrong');
    }
    // By the last word of the second record's name too, as before under that record.
    expect(await reads(foldedId, 0, 'Heubin')).toMatchObject({ outcome: 'correct', playerId: man.player_id });
    const held = async (id: string, table: string) => (await db.unsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${table} WHERE judge_version_id = $1 AND football_player_id = ANY($2::uuid[])`, [id, [second.player_id, other]]))[0].n;
    const tables = ['football_grid_criterion_players', 'football_grid_judge_players', 'football_grid_judge_aliases', 'football_grid_judge_namesakes', 'football_grid_judge_board_hints'];
    for (const table of tables) expect(await held(foldedId, table), table).toBe(0);
    const taken = async (id: string) => (await db<{ list: string[] }[]>`SELECT source->'takenBack' AS list FROM football_grid_judge_versions WHERE id = ${id}`)[0].list.filter((entry) => entry.includes(second.player_id) || entry.includes(man.player_id));
    expect(await taken(foldedId)).toEqual([`${ROW_KEYS[2]}|${man.player_id}`]);
    // The first square still names two well-known answers: another one of its own in the second place.
    const hints = await db<{ id: string }[]>`SELECT football_player_id::text AS id FROM football_grid_judge_board_hints WHERE judge_version_id = ${foldedId} AND board_id = ${BOARD_IDS[0]} AND cell_index = 0 AND recognizable_rank IS NOT NULL`;
    expect(hints.map((row) => row.id).sort()).toEqual([first, known].sort());
    // The version it came from is as it was, for the games pinned to it.
    expect((await reads(before.id, 0, 'Sorrel Heubin')).outcome).toBe('wrong');

    // Offered again it adds nothing; a later update keeps the link and knows him by it.
    put('facts.jsonl', []);
    put('aliases.jsonl', []);
    expect(await extend('again', await labelOf(foldedId))).toBeNull();
    put('identity.jsonl', []);
    // Under the folded id: a source that still knows him by it.
    put('aliases.jsonl', [{ player_id: second.player_id, alias: 'Heubinho', locale: 'pt' }]);
    const laterId = (await extend('later', await labelOf(foldedId)))!;
    for (const text of ['Sorrel Heubin', 'Heubinho']) expect(await reads(laterId, 0, text)).toMatchObject({ outcome: 'correct', playerId: man.player_id });
    const links = await db<{ stub: string; real: string }[]>`SELECT stub_player_id::text AS stub, canonical_player_id::text AS real FROM football_grid_judge_player_identities WHERE judge_version_id = ${laterId}`;
    expect(new Map(links.map((row) => [row.stub, row.real]))).toEqual(new Map([[TWIN_STUB, first], [second.player_id, man.player_id], [other, first]]));

    // The two who stay fit each other, but a second record of the one and a second record of the other are two men.
    await db`UPDATE football_players SET transfermarkt_id = NULL WHERE id = ANY(${[man.player_id, first]}::uuid[])`;
    await db`UPDATE football_players SET transfermarkt_id = ${`${stamp + 7}`} WHERE id = ${second.player_id}`;
    await db`UPDATE football_players SET transfermarkt_id = ${`${stamp + 8}`} WHERE id = ${other}`;
    const joined = { stub_player_id: man.player_id, identified_player_id: first };
    put('identity.jsonl', [joined]);
    put('approved.jsonl', [{ ...joined, proof: 'read', despite: ['birthday', 'wikidata'] }]);
    await expect(extend('joined', await labelOf(laterId))).rejects.toThrow(/different Transfermarkt numbers/);
  });

  it('gives a man neither a name taken off him nor a second decade of birth through his second record', async (context) => {
    if (!ready(context)) return;
    const dir = mkdtempSync(join(tmpdir(), 'grid-judge-decade-'));
    const put = (file: string, rows: object[]) => writeFileSync(join(dir, file), rows.map((row) => JSON.stringify(row)).join('\n'));
    const [base] = await db<{ label: string }[]>`SELECT label FROM football_grid_judge_versions WHERE id = ${factVersion}`;
    const stamp = Date.now();
    const extend = (label: string, from: string, allowRetract = false) => m.builder.extend(db, { label: `it-decade-${label}-${stamp}`, extend: from, facts: dir, approvedLinks: join(dir, 'approved.jsonl'), compatOnly: false, wordgameKa: false, allowProduction: false, allowRetract });
    const labelOf = async (id: string) => (await db<{ label: string }[]>`SELECT label FROM football_grid_judge_versions WHERE id = ${id}`)[0].label;
    const decade = (years: string) => `judge-it-${stamp}:wildcard:born-${years}s`;
    const player = (name: string, day?: string) => ({ player_id: randomUUID(), name_en: name, name_ka: 'დორნ ველი', name_ru: `Дорн Велл`, name_el: 'Ντορν Βελ', name_ar: 'دورن فيل', date_of_birth: day });
    // Four men with a second record each: what the two hold differs from man to man.
    const men = [player('Dorn Vell'), player('Orso Pell', '1986-04-04'), player('Tarn Quell'), player('Bram Sill')];
    const seconds = [player('Vell Dorn'), player('Pell Orso'), player('Quell Tarn'), player('Sill Bram')];
    const fact = (man: { player_id: string }, key: string, more: object = {}) => ({ player_id: man.player_id, criterion_key: key, family: key.includes(':club:') ? 'club' : key.includes('born') ? 'wildcard' : 'country', ...more });
    put('approved.jsonl', []);
    put('players.jsonl', [...men, ...seconds]);
    put('facts.jsonl', [...men, ...seconds].flatMap((man) => [fact(man, ROW_KEYS[0]), fact(man, COL_KEYS[0])]));
    const firstId = (await extend('first', base.label))!;
    const criteria = new Map<string, string>();
    // A sealed version is not written to: these are the answers an older list left behind.
    await db.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      for (const years of ['1980', '1990']) {
        const key = decade(years);
        const [criterion, definition] = [randomUUID(), randomUUID()];
        await tx`INSERT INTO football_grid_criteria (id, release_id, criterion_key, family, subtype, label_en, label_ka, difficulty, familiarity_score) SELECT ${criterion}, release_id, ${key}, 'wildcard', 'born', ${key}, ${key}, difficulty, familiarity_score FROM football_grid_criteria WHERE criterion_key = ${ROW_KEYS[0]} LIMIT 1`;
        await tx`INSERT INTO football_grid_criterion_definitions (id, definition_key, family, subtype, entity_ref, semantic_version, predicate) VALUES (${definition}, ${key}, 'wildcard', 'born', ${key}, 1, 'born in')`;
        await tx`INSERT INTO football_grid_criterion_bindings (judge_version_id, criterion_id, definition_id, status, reason) VALUES (${firstId}, ${criterion}, ${definition}, 'bound', 'test')`;
        criteria.set(key, definition);
      }
      for (const [man, years] of [[men[0], '1980'], ...seconds.map((second) => [second, '1990'])] as Array<[{ player_id: string }, string]>) {
        await tx`INSERT INTO football_grid_criterion_players (judge_version_id, definition_id, football_player_id, proof_ref) VALUES (${firstId}, ${criteria.get(decade(years))!}, ${man.player_id}, 'test')`;
      }
      // The Russian name was taken off the first man, and the second lacks one; both have it in their second record.
      await tx`UPDATE football_grid_judge_players SET name_ru = NULL WHERE judge_version_id = ${firstId} AND football_player_id = ANY(${men.slice(0, 2).map((man) => man.player_id)}::uuid[])`;
      await tx`DELETE FROM football_grid_judge_aliases WHERE judge_version_id = ${firstId} AND locale = 'ru' AND football_player_id = ANY(${men.slice(0, 2).map((man) => man.player_id)}::uuid[])`;
      await tx`UPDATE football_grid_judge_versions SET source = source || ${tx.json({ takenBackNames: [`велл дорн|${men[0].player_id}`, `дорн велл|${men[0].player_id}`] })} WHERE id = ${firstId}`;
    });

    const links = men.map((man, i) => ({ stub_player_id: seconds[i].player_id, identified_player_id: man.player_id, proof: 'read' }));
    put('players.jsonl', []);
    put('identity.jsonl', links);
    put('approved.jsonl', links);
    // The night says 1980s for the third, whose second record says otherwise. The second gets no decade but that of his birthday.
    put('facts.jsonl', [fact(men[2], decade('1980'))]);
    const foldedId = (await extend('folded', await labelOf(firstId)))!;
    const decadesOf = async (version: string) => {
      const rows = await db<{ id: string; key: string }[]>`SELECT football_player_id::text AS id, d.definition_key AS key FROM football_grid_criterion_players cp JOIN football_grid_criterion_definitions d ON d.id = cp.definition_id WHERE cp.judge_version_id = ${version} AND d.definition_key ~ ':born-'`;
      return men.map((man) => rows.filter((row) => row.id === man.player_id).map((row) => row.key.slice(-5, -1)));
    };
    expect(await decadesOf(foldedId)).toEqual([['1980'], [], ['1990'], ['1990']]);
    const shown = await db<{ id: string; ru: string | null }[]>`SELECT football_player_id::text AS id, name_ru AS ru FROM football_grid_judge_players WHERE judge_version_id = ${foldedId}`;
    expect([men[0], men[1]].map((man) => shown.find((row) => row.id === man.player_id)!.ru)).toEqual([null, 'Дорн Велл']);
    expect(await db`SELECT 1 FROM football_grid_judge_aliases WHERE judge_version_id = ${foldedId} AND football_player_id = ${men[0].player_id} AND alias = 'Дорн Велл'`).toHaveLength(0);

    // Another night, nothing to fold: still one decade, under either record. A person has to take the old one off first.
    put('facts.jsonl', [fact(men[0], decade('1990')), fact(seconds[3], decade('1980')), fact(men[1], decade('1980'))]);
    const laterId = (await extend('later', await labelOf(foldedId)))!;
    expect(await decadesOf(laterId)).toEqual([['1980'], ['1980'], ['1990'], ['1990']]);
    put('facts.jsonl', [fact(men[0], decade('1990'))]);
    await expect(extend('person', await labelOf(laterId), true)).rejects.toThrow(/another decade/);
    put('facts.jsonl', [fact(men[0], decade('1980'), { op: 'retract' }), fact(men[0], decade('1990'))]);
    expect((await decadesOf((await extend('corrected', await labelOf(laterId), true))!))[0]).toEqual(['1990']);
  });

  it('takes a wrong fact off a man in the build that folds his second record, whichever of the two holds it', async (context) => {
    if (!ready(context)) return;
    const dir = mkdtempSync(join(tmpdir(), 'grid-judge-fold-retract-'));
    const put = (file: string, rows: object[]) => writeFileSync(join(dir, file), rows.map((row) => JSON.stringify(row)).join('\n'));
    const [base] = await db<{ label: string }[]>`SELECT label FROM football_grid_judge_versions WHERE id = ${factVersion}`;
    const stamp = Date.now();
    const labels = new Map<string, string>();
    const extend = async (label: string, from: string, allowRetract = true) => {
      const id = (await m.builder.extend(db, { label: `it-fold-retract-${label}-${stamp}`, extend: from, facts: dir, approvedLinks: join(dir, 'approved.jsonl'), compatOnly: false, wordgameKa: false, allowProduction: false, allowRetract }))!;
      labels.set(id, `it-fold-retract-${label}-${stamp}`);
      return id;
    };
    const player = (name: string) => ({ player_id: randomUUID(), name_en: name, name_ka: 'ორლ ბრენი', name_ru: 'Орл Брен', name_el: 'Ορλ Μπρεν', name_ar: 'أورل برين' });
    const fact = (man: { player_id: string }, key: string, more: object = {}) => ({ player_id: man.player_id, criterion_key: key, family: key.includes(':club:') ? 'club' : 'country', ...more });
    // The wrong country stands on the second record, on both, and on the first.
    const men = [player('Orl Brenn'), player('Tiv Sorn'), player('Hask Udell')];
    const seconds = [player('Brenn Orl'), player('Sorn Tiv'), player('Udell Hask')];
    put('approved.jsonl', []);
    put('players.jsonl', [...men, ...seconds]);
    put('facts.jsonl', [...[...men, ...seconds].map((man) => fact(man, COL_KEYS[0])), ...[seconds[0], men[1], seconds[1], men[2]].map((man) => fact(man, ROW_KEYS[0]))]);
    const firstId = await extend('first', base.label, false);
    const links = men.map((man, i) => ({ stub_player_id: seconds[i].player_id, identified_player_id: man.player_id, proof: 'read' }));
    put('players.jsonl', []);
    put('identity.jsonl', links);
    put('approved.jsonl', links);
    const wrong = [...men.slice(0, 2), seconds[2]].map((man) => fact(man, ROW_KEYS[0], { op: 'retract' }));
    put('facts.jsonl', wrong);
    const foldedId = await extend('folded', labels.get(firstId)!);
    const held = async (version: string) => (await db<{ id: string; key: string }[]>`
      SELECT DISTINCT cp.football_player_id::text AS id, c.criterion_key AS key
        FROM football_grid_criterion_players cp
        JOIN football_grid_criterion_bindings b ON b.judge_version_id = cp.judge_version_id AND b.definition_id = cp.definition_id AND b.status = 'bound'
        JOIN football_grid_criteria c ON c.id = b.criterion_id
       WHERE cp.judge_version_id = ${version} AND c.criterion_key IN (${ROW_KEYS[0]}, ${COL_KEYS[0]}) AND cp.football_player_id = ANY(${men.map((man) => man.player_id)}::uuid[])`)
      .map((row) => `${men.findIndex((man) => man.player_id === row.id)}|${row.key}`).sort();
    const right = men.map((_, i) => `${i}|${COL_KEYS[0]}`);
    expect(await held(foldedId)).toEqual(right);
    const [{ source }] = await db<{ source: { takenBack: string[] } }[]>`SELECT source FROM football_grid_judge_versions WHERE id = ${foldedId}`;
    expect(source.takenBack).toEqual(expect.arrayContaining(men.map((man) => `${ROW_KEYS[0]}|${man.player_id}`)));

    // The next night does not bring it back, and what nobody holds is still refused.
    put('identity.jsonl', []);
    put('facts.jsonl', [fact(seconds[0], ROW_KEYS[0]), fact(men[1], COL_KEYS[1])]);
    const laterId = await extend('later', labels.get(foldedId)!, false);
    expect(await held(laterId)).toEqual(right);
    put('facts.jsonl', wrong.slice(0, 1));
    await expect(extend('nothing', labels.get(laterId)!)).rejects.toThrow(/nothing to retract/);
  });

  it('adds a footballer who was never on the list: in every language, under the record he already has', async (context) => {
    if (!ready(context)) return;
    const dir = mkdtempSync(join(tmpdir(), 'grid-judge-join-'));
    const [base] = await db<{ label: string }[]>`SELECT label FROM football_grid_judge_versions WHERE id = ${factVersion}`;
    const extend = async (label: string) => (await m.builder.extend(db, { label, extend: base.label, facts: dir, compatOnly: false, wordgameKa: false, allowProduction: false }))!;
    const stamp = Date.now();
    // One has a record under another id, known by his number; the other has none yet.
    const [recordId, otherId, freshId] = [randomUUID(), randomUUID(), randomUUID()];
    await db`INSERT INTO football_players (id, name, display_name, data_quality_status, transfermarkt_id) VALUES (${recordId}, 'Orrin Vask', ${{ en: 'Orrin Vask' }}, 'usable', ${`it-${stamp}`})`;
    const orrin = { player_id: otherId, name_en: 'Orrin Vask', name_ka: 'ორინ ვასკი', name_ru: 'Оррин Васк', name_el: 'Όριν Βασκ', name_ar: 'أورين فاسك', transfermarkt_id: `it-${stamp}` };
    const fenn = { player_id: freshId, name_en: 'Fenn Tollo', name_ka: 'ფენ ტოლო', name_ru: 'Фенн Толло', name_el: 'Φεν Τόλο', name_ar: 'فين تولو' };
    const put = (file: string, rows: object[]) => writeFileSync(join(dir, file), rows.map((row) => JSON.stringify(row)).join('\n'));
    const hidden = { player_id: randomUUID(), name_en: 'Sorrel Dunmoor', name_ka: 'სორელ დანმური', name_ru: 'Соррел Данмур', name_el: 'Σόρελ Ντάνμουρ', name_ar: 'سوريل دانمور', little_known: true };
    put('facts.jsonl', [otherId, freshId, hidden.player_id].flatMap((id) => [{ player_id: id, criterion_key: ROW_KEYS[0], family: 'club' }, { player_id: id, criterion_key: COL_KEYS[0], family: 'country' }]));
    put('players.jsonl', [orrin, { ...fenn, name_ka: 'Fenn Tollo' }]);
    const refused = `it-join-refused-${stamp}`;
    await expect(extend(refused)).rejects.toThrow(/name in every language \(missing: ka\)/);
    put('players.jsonl', [orrin, fenn, { ...fenn, player_id: randomUUID(), name_en: 'Nobody Placed' }]);
    await expect(extend(refused)).rejects.toThrow(/without a fact/);
    expect((await db`SELECT 1 FROM football_grid_judge_versions WHERE label = ${refused}`).length).toBe(0);
    put('players.jsonl', [orrin, fenn, hidden]);
    const label = `it-join-${stamp}`;
    const joined = await extend(label);
    const board = await m.judge.getJudgedBoard(BOARD_IDS[0], joined);
    for (const typed of ['orrin vask', 'ორინ ვასკი', 'оррин васк', 'Όριν Βασκ', 'أورين فاسك']) {
      expect(m.judge.resolveTyped(board, 0, typed, []), typed).toMatchObject({ outcome: 'correct', playerId: recordId });
    }
    expect(m.judge.resolveTyped(board, 0, 'Fenn Tollo', [])).toMatchObject({ outcome: 'correct', playerId: freshId });
    expect(m.judge.resolveTyped(board, 1, 'Fenn Tollo', []).outcome).toBe('wrong');
    expect(m.judge.resolveTyped(board, 0, 'Sorrel Dunmoor', [])).toMatchObject({ outcome: 'correct', playerId: hidden.player_id });
    const suggested = async (id: string) => (await m.eligibility.getUsableRosterPlayers()).some((player) => player.id === id);
    // Nobody downloads a version that waits to go live.
    expect(await suggested(freshId)).toBe(false);
    expect((await db`SELECT 1 FROM football_players WHERE id = ${otherId}`).length).toBe(0);

    // The check behind the nightly numbers agrees with the game.
    const { footballGridSquareJudge } = await import('../../src/modules/football-grid/football-grid-square-judge.js');
    const typed = { row: ROW_KEYS[0], column: COL_KEYS[0], text: 'Fenn Tollo', n: 1, kind: 'refused' as const };
    expect((await footballGridSquareJudge(factVersion))(typed)).toBe(false);
    expect((await footballGridSquareJudge(joined))(typed)).toBe(true);
    expect((await footballGridSquareJudge(joined))({ ...typed, row: 'judge-it:club:nowhere' })).toBeNull();

    // Files that add nothing the version lacks build nothing.
    const [joinedLabel] = await db<{ label: string }[]>`SELECT label FROM football_grid_judge_versions WHERE id = ${joined}`;
    const again = `it-join-again-${stamp}`;
    expect(await m.builder.extend(db, { label: again, extend: joinedLabel.label, facts: dir, compatOnly: false, wordgameKa: false, allowProduction: false })).toBeNull();
    expect((await db`SELECT 1 FROM football_grid_judge_versions WHERE label = ${again}`).length).toBe(0);

    // A typo accepted in its square is not accepted once a footballer with a near name joins another square of the board.
    const tolla = { player_id: randomUUID(), name_en: 'Fenn Tolla', name_ka: 'ფენ ტოლა', name_ru: 'Фенн Толла', name_el: 'Φεν Τόλα', name_ar: 'فين تولا' };
    put('facts.jsonl', [{ player_id: tolla.player_id, criterion_key: ROW_KEYS[1], family: 'club' }, { player_id: tolla.player_id, criterion_key: COL_KEYS[1], family: 'country' }]);
    put('players.jsonl', [tolla]);
    const near = (await m.builder.extend(db, { label: `it-join-near-${stamp}`, extend: joinedLabel.label, facts: dir, compatOnly: false, wordgameKa: false, allowProduction: false }))!;
    const nightly = await import('../../scripts/football-grid-nightly.js');
    const changes = await nightly.versionChanges(db, joined, near);
    expect(changes).toEqual({ changed: [tolla.player_id], renamed: [] });
    const { footballGridSquareReader } = await import('../../src/modules/football-grid/football-grid-square-judge.js');
    const before = await footballGridSquareReader(joined);
    const guard = { ...changes, before };
    const typo = { ...typed, text: 'Fenn Toll' };
    expect(before(typo)).toMatchObject({ id: freshId, cellCount: 1 });
    expect((await footballGridSquareJudge(near))(typo)).toBe(true);
    expect((await footballGridSquareJudge(near, guard))(typo)).toBe(false);
    expect((await footballGridSquareJudge(near, guard))(typed)).toBe(true);
    // The real boards settle a doubt. The board put together in memory is the game's own, square by square.
    const { footballGridBoardReader, footballGridKeptOnBoards, footballGridVersionAnswers } = await import('../../src/modules/football-grid/football-grid-square-judge.js');
    const [joinedAnswers, nearAnswers] = [await footballGridVersionAnswers(joined), await footballGridVersionAnswers(near)];
    const gameBoard = await m.judge.getJudgedBoard(BOARD_IDS[0], near);
    const memoryBoard = footballGridBoardReader(nearAnswers, [...ROW_KEYS], [...COL_KEYS]);
    for (let cell = 0; cell < 9; cell += 1) {
      expect([...memoryBoard.cells[cell]].sort(), `cell ${cell}`).toEqual([...gameBoard.validPlayerIdsByCell.get(cell)!].sort());
      for (const text of ['Fenn Tollo', 'Fenn Toll', 'Fenn Tolla', 'Orrin Vask']) {
        const { outcome, playerId } = m.judge.resolveTyped(gameBoard, cell, text, []);
        expect(memoryBoard.read(cell, text), `${text} in ${cell}`).toMatchObject({ outcome, playerId });
      }
    }
    // The typo is refused on a board that holds both; one that was never right there, or a square on no board, is told apart.
    const nowhere = { ...typed, column: 'judge-it:country:nowhere' };
    const neverRight = { ...typed, text: 'Nobody Atall' };
    const settled = await footballGridKeptOnBoards(joinedAnswers, nearAnswers, [typo, typed, neverRight, nowhere]);
    expect([...settled.kept]).toEqual([typed, neverRight]);
    expect(settled).toMatchObject({ unread: 0 });
    expect(settled.boards).toBeGreaterThan(0);
    // Off the diagonal and turned round, a name is still looked for in its own square.
    const tollaThere = { ...typed, row: COL_KEYS[1], column: ROW_KEYS[1], text: 'Fenn Tolla' };
    const tollaElsewhere = { ...typed, row: COL_KEYS[1], column: ROW_KEYS[0], text: 'Fenn Tollo' };
    expect((await footballGridKeptOnBoards(nearAnswers, nearAnswers, [tollaThere, tollaElsewhere])).kept.size).toBe(2);
    expect((await footballGridKeptOnBoards(nearAnswers, joinedAnswers, [tollaThere])).kept.size).toBe(0);
    // A name past the boards a check may read is never waved through.
    expect(await footballGridKeptOnBoards(joinedAnswers, nearAnswers, [typed], 0)).toMatchObject({ kept: new Set(), unread: 1 });
    // One who joins the same square under exactly a typo is right for it too, until he has been played: then it is lost.
    // Named anew each run: the footballers of an earlier run stay in the database, and an exact name wins over a slip.
    const surnameOnce = `Q${Array.from({ length: 9 }, () => 'aeiourlmn'[Math.floor(Math.random() * 9)]).join('')}`;
    const inSquare = (name_en: string) => ({ ...tolla, player_id: randomUUID(), name_en });
    const join0 = async (name: string, player: { player_id: string }, from: string) => {
      put('facts.jsonl', [{ player_id: player.player_id, criterion_key: ROW_KEYS[0], family: 'club' }, { player_id: player.player_id, criterion_key: COL_KEYS[0], family: 'country' }]);
      put('players.jsonl', [player]);
      const id = (await m.builder.extend(db, { label: `it-join-${name}-${stamp}`, extend: from, facts: dir, compatOnly: false, wordgameKa: false, allowProduction: false }))!;
      return { id, label: `it-join-${name}-${stamp}`, answers: await footballGridVersionAnswers(id) };
    };
    const [first, slipOwner] = [inSquare(`Brisk ${surnameOnce}st`), inSquare(`Brisk ${surnameOnce}s`)];
    const alone = await join0('alone', first, joinedLabel.label);
    const taken = await join0('taken', slipOwner, alone.label);
    const slipText = { ...typed, text: slipOwner.name_en };
    expect(footballGridBoardReader(alone.answers, [...ROW_KEYS], [...COL_KEYS]).read(0, slipText.text)).toMatchObject({ outcome: 'correct', playerId: first.player_id });
    const takenBoard = footballGridBoardReader(taken.answers, [...ROW_KEYS], [...COL_KEYS]);
    expect(takenBoard.read(0, slipText.text)).toMatchObject({ outcome: 'correct', playerId: slipOwner.player_id });
    expect(takenBoard.read(0, slipText.text, { used: [slipOwner.player_id] }).outcome).toBe('already_used');
    expect((await footballGridKeptOnBoards(alone.answers, taken.answers, [slipText])).kept.size).toBe(0);
    // Two who join under that exact name: with one of them played the player is asked who, with both played it is lost.
    const twins = await join0('twins', inSquare(slipOwner.name_en), taken.label);
    const twinsBoard = footballGridBoardReader(twins.answers, [...ROW_KEYS], [...COL_KEYS]);
    expect(twinsBoard.read(0, slipText.text, { used: [slipOwner.player_id] }).outcome).toBe('ambiguous');
    expect((await footballGridKeptOnBoards(alone.answers, twins.answers, [slipText])).kept.size).toBe(0);
    // More of that name than a board has squares: they are never all played.
    const ten = Array.from({ length: 10 }, () => inSquare(slipOwner.name_en));
    put('facts.jsonl', ten.flatMap(({ player_id }) => [{ player_id, criterion_key: ROW_KEYS[0], family: 'club' }, { player_id, criterion_key: COL_KEYS[0], family: 'country' }]));
    put('players.jsonl', ten);
    const crowdId = (await m.builder.extend(db, { label: `it-join-ten-${stamp}`, extend: alone.label, facts: dir, compatOnly: false, wordgameKa: false, allowProduction: false }))!;
    expect([...(await footballGridKeptOnBoards(alone.answers, await footballGridVersionAnswers(crowdId), [slipText])).kept]).toEqual([slipText]);
    // One whose name ends in what was a slip for him joins the square and is credited instead: that stops the night.
    const other = { player_id: randomUUID(), name_en: 'Karl Fenn Tolo', name_ka: 'კარლ ფენ ტოლო', name_ru: 'Карл Фенн Толо', name_el: 'Καρλ Φεν Τόλο', name_ar: 'كارل فين تولو' };
    const swapped = await join0('swapped', other, joinedLabel.label);
    const slipped = { ...typed, text: 'Fenn Tolo' };
    const swappedGame = await m.judge.getJudgedBoard(BOARD_IDS[0], swapped.id);
    expect(m.judge.resolveTyped(await m.judge.getJudgedBoard(BOARD_IDS[0], joined), 0, slipped.text, [])).toMatchObject({ outcome: 'correct', playerId: freshId });
    expect(m.judge.resolveTyped(swappedGame, 0, slipped.text, [])).toMatchObject({ outcome: 'correct', playerId: other.player_id });
    expect([...(await footballGridKeptOnBoards(joinedAnswers, swapped.answers, [slipped, typed])).kept]).toEqual([typed]);
    // A surname two of the square share moves to the other one when he comes near the first in fame: no loss, either is meant.
    const sharer = { ...other, player_id: randomUUID(), name_en: 'Aldo Tollo' };
    const shared = await join0('shared', sharer, joinedLabel.label);
    const knownAs = (first: number, second: number) => {
      const renown = new Map([[firstId, first]]);
      return { ...shared.answers, data: { ...shared.answers.data, renown: { get: (id: string) => renown.get(id) ?? second } as unknown as typeof shared.answers.data.renown } };
    };
    const surname = { ...typed, text: 'Tollo' };
    const readsAs = (answers: typeof shared.answers) => footballGridBoardReader(answers, [...ROW_KEYS], [...COL_KEYS]).read(0, surname.text);
    const firstRead = readsAs({ ...shared.answers, data: { ...shared.answers.data, renown: new Map() } });
    expect(firstRead.outcome).toBe('correct');
    const firstId = firstRead.playerId!;
    expect([freshId, sharer.player_id]).toContain(firstId);
    const secondId = firstId === freshId ? sharer.player_id : freshId;
    expect(readsAs(knownAs(20, 40))).toMatchObject({ outcome: 'correct', playerId: secondId });
    expect(readsAs(knownAs(21, 40))).toMatchObject({ outcome: 'correct', playerId: firstId });
    expect([...(await footballGridKeptOnBoards(knownAs(20, 40), knownAs(21, 40), [surname])).kept]).toEqual([surname]);
    // A name the square check doubts, though no board refuses it, is given back.
    const doubted = { ...typed, text: 'Фенн Иванович Толло' };
    expect((await footballGridSquareJudge(near, guard))(doubted)).toBe(false);
    expect([...(await footballGridKeptOnBoards(joinedAnswers, nearAnswers, [doubted])).kept]).toEqual([doubted]);
    // A namesake who joins another square cannot take a name read without typos: it still credits the same footballer.
    const twin = { player_id: randomUUID(), name_en: 'Fenn Tollo', name_ka: 'ფენ ტოლო', name_ru: 'Фенн Толло', name_el: 'Φεν Τόλο', name_ar: 'فين تولو' };
    put('facts.jsonl', [{ player_id: twin.player_id, criterion_key: ROW_KEYS[1], family: 'club' }, { player_id: twin.player_id, criterion_key: COL_KEYS[1], family: 'country' }]);
    put('players.jsonl', [twin]);
    const namesake = (await m.builder.extend(db, { label: `it-join-twin-${stamp}`, extend: joinedLabel.label, facts: dir, compatOnly: false, wordgameKa: false, allowProduction: false }))!;
    const twinGuard = { ...(await nightly.versionChanges(db, joined, namesake)), before };
    expect(twinGuard.changed).toEqual([twin.player_id]);
    expect((await footballGridSquareJudge(namesake, twinGuard))(typed)).toBe(true);
    // A namesake who joins the same square, listed after him: the name still credits him and names two of the square.
    const sameSquare = { ...twin, player_id: `ffffffff-ffff-4fff-bfff-${randomUUID().slice(-12)}` };
    put('facts.jsonl', [{ player_id: sameSquare.player_id, criterion_key: ROW_KEYS[0], family: 'club' }, { player_id: sameSquare.player_id, criterion_key: COL_KEYS[0], family: 'country' }]);
    put('players.jsonl', [sameSquare]);
    const pair = (await m.builder.extend(db, { label: `it-join-pair-${stamp}`, extend: joinedLabel.label, facts: dir, compatOnly: false, wordgameKa: false, allowProduction: false }))!;
    const pairChanges = await nightly.versionChanges(db, joined, pair);
    const readAs = (cell: string[] | null) => ({ ...pairChanges, before: () => ({ id: freshId, cellCount: 2, cell, whole: false }) });
    expect((await footballGridSquareReader(pair))(typed)).toMatchObject({ id: freshId, cellCount: 2, cell: [freshId, sameSquare.player_id] });
    expect((await footballGridSquareJudge(pair, readAs([freshId, sameSquare.player_id])))(typed)).toBe(true);
    // The same count but another footballer beside him before: the changed one of that name may now take it.
    expect((await footballGridSquareJudge(pair, readAs([freshId, recordId])))(typed)).toBe(false);
    // Nor when the list was cut short and the footballers beside him are not known.
    expect((await footballGridSquareJudge(pair, readAs(null)))(typed)).toBe(false);
    // Namesakes enough elsewhere that the resolver's list of 20 is cut before him: alone in his square, he still keeps it.
    const crowd = Array.from({ length: 21 }, (_, i) => ({ ...twin, player_id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}` }));
    put('facts.jsonl', crowd.flatMap((row) => [{ player_id: row.player_id, criterion_key: ROW_KEYS[1], family: 'club' }, { player_id: row.player_id, criterion_key: COL_KEYS[1], family: 'country' }]));
    put('players.jsonl', crowd);
    const crowded = (await m.builder.extend(db, { label: `it-join-crowd-${stamp}`, extend: joinedLabel.label, facts: dir, compatOnly: false, wordgameKa: false, allowProduction: false }))!;
    const crowdGuard = { ...(await nightly.versionChanges(db, joined, crowded)), before };
    expect((await footballGridSquareReader(crowded))(typed)).toMatchObject({ id: freshId, cellCount: 1, cell: [freshId] });
    expect((await footballGridSquareJudge(crowded, crowdGuard))(typed)).toBe(true);
    // Two of the square's footballers behind the name, neither in the cut list: the square's own names tell which.
    put('facts.jsonl', [sameSquare, ...crowd].flatMap((row, i) => [{ player_id: row.player_id, criterion_key: ROW_KEYS[i === 0 ? 0 : 1], family: 'club' }, { player_id: row.player_id, criterion_key: COL_KEYS[i === 0 ? 0 : 1], family: 'country' }]));
    put('players.jsonl', [sameSquare, ...crowd]);
    const crowdedPair = (await m.builder.extend(db, { label: `it-join-crowd-pair-${stamp}`, extend: joinedLabel.label, facts: dir, compatOnly: false, wordgameKa: false, allowProduction: false }))!;
    const crowdPairChanges = await nightly.versionChanges(db, joined, crowdedPair);
    expect((await footballGridSquareReader(crowdedPair))(typed)).toMatchObject({ id: freshId, cellCount: 2, cell: [freshId, sameSquare.player_id] });
    const pairBefore = (cell: string[]) => ({ ...crowdPairChanges, before: () => ({ id: freshId, cellCount: 2, cell, whole: false }) });
    expect((await footballGridSquareJudge(crowdedPair, pairBefore([freshId, sameSquare.player_id])))(typed)).toBe(true);
    expect((await footballGridSquareJudge(crowdedPair, pairBefore([freshId, recordId])))(typed)).toBe(false);
    // A slip that still reads as him is lost once a changed footballer has a spelling near it.
    const tallo = { player_id: randomUUID(), name_en: 'Fenn Tallo', name_ka: 'ფენ ტალო', name_ru: 'Фенн Талло', name_el: 'Φεν Τάλο', name_ar: 'فين تالو' };
    put('facts.jsonl', [{ player_id: tallo.player_id, criterion_key: ROW_KEYS[1], family: 'club' }, { player_id: tallo.player_id, criterion_key: COL_KEYS[1], family: 'country' }]);
    put('players.jsonl', [tallo]);
    const slip = (await m.builder.extend(db, { label: `it-join-slip-${stamp}`, extend: joinedLabel.label, facts: dir, compatOnly: false, wordgameKa: false, allowProduction: false }))!;
    const slipGuard = { ...(await nightly.versionChanges(db, joined, slip)), before };
    expect((await footballGridSquareJudge(slip))(typo)).toBe(true);
    expect((await footballGridSquareJudge(slip, slipGuard))(typo)).toBe(false);
    expect((await footballGridSquareJudge(slip, slipGuard))(typed)).toBe(true);
    // Only a name the base version accepted can be lost: one it refused is read as the new version reads it.
    expect((await footballGridSquareJudge(near, { ...guard, before: () => false }))(typed)).toBe(true);
    // A name credited to another footballer than before counts as lost.
    expect((await footballGridSquareJudge(near, { ...guard, before: () => ({ id: otherId, cellCount: 1, cell: null, whole: false }) }))(typed)).toBe(false);
    // A name that could name another footballer of the square before (or no longer can) counts as lost.
    expect((await footballGridSquareJudge(near, { ...guard, before: () => ({ id: freshId, cellCount: 2, cell: null, whole: false }) }))(typed)).toBe(false);
    // A Russian name the game reads also without its middle name is lost on a night that changed anyone, unless whole his.
    expect((await footballGridSquareJudge(near))({ ...typed, text: 'Фенн Иванович Толло' })).toBe(true);
    expect((await footballGridSquareJudge(near, guard))({ ...typed, text: 'Фенн Иванович Толло' })).toBe(false);
    // Even when it is his spelling whole now: before, it was read without the middle name, maybe as another footballer.
    put('facts.jsonl', []);
    put('players.jsonl', []);
    put('aliases.jsonl', [{ player_id: freshId, alias: 'Фенн Иванович Толло', locale: 'ru' }]);
    const spelled = (await m.builder.extend(db, { label: `it-join-whole-${stamp}`, extend: joinedLabel.label, facts: dir, compatOnly: false, wordgameKa: false, allowProduction: false }))!;
    rmSync(join(dir, 'aliases.jsonl'));
    const full = { ...typed, text: 'Фенн Иванович Толло' };
    expect(before(full)).toMatchObject({ id: freshId, whole: false });
    expect((await footballGridSquareReader(spelled))(full)).toMatchObject({ id: freshId, whole: true });
    const spelledGuard = { ...(await nightly.versionChanges(db, joined, spelled)), before };
    expect((await footballGridSquareJudge(spelled, spelledGuard))(full)).toBe(false);
    expect((await footballGridSquareJudge(spelled, { ...spelledGuard, before: () => ({ id: freshId, cellCount: 1, cell: [freshId], whole: true }) }))(full)).toBe(true);
    // A renamed footballer keeps only his exact spellings: a typo of his name counts as lost.
    const renamed = { changed: [], renamed: [freshId], before };
    expect((await footballGridSquareJudge(joined, renamed))(typed)).toBe(true);
    expect((await footballGridSquareJudge(joined, renamed))({ ...typed, text: 'Fenn Tolo' })).toBe(false);
    expect((await footballGridSquareJudge(joined))({ ...typed, text: 'Fenn Tolo' })).toBe(true);
    // A Russian middle name the game drops reads as his name, but it is not one of his spellings: lost once he is renamed.
    expect((await footballGridSquareJudge(joined))({ ...typed, text: 'Фенн Иванович Толло' })).toBe(true);
    expect((await footballGridSquareJudge(joined, renamed))({ ...typed, text: 'Фенн Иванович Толло' })).toBe(false);
    put('players.jsonl', [orrin, fenn]);
    put('facts.jsonl', [otherId, freshId].flatMap((id) => [{ player_id: id, criterion_key: ROW_KEYS[0], family: 'club' }, { player_id: id, criterion_key: COL_KEYS[0], family: 'country' }]));

    // HQ lists the update and the night.
    const { footballGridHqRepo: hq } = await import('../../src/modules/football-grid/football-grid-hq.repo.js');
    expect((await hq.updates(50)).some((row) => row.label === label)).toBe(false);
    await activateVersion(joined);
    expect(await suggested(freshId)).toBe(true);
    expect(await suggested(hidden.player_id)).toBe(false);
    expect((await hq.updates(50))[0]).toMatchObject({ label, active: true, nightly: false });
    await nightly.record(db, '2001-01-01', { status: 'updated', right_typed: 10, right_in_game: 8, right_before: 8, right_after: 10, sources: nightly.nightSources({ footballDb: '2000-12-30', typedNights: 14, name: 'dropped' }) });
    expect((await hq.nights(1000)).find((row) => row.night === '2001-01-01')).toMatchObject({ rightAfter: 10, sources: { footballDb: '2000-12-30', typedNights: 14 } });
    // A morning whose answers went into use keeps its row: a failure after it, or an empty rerun, does not erase it.
    await nightly.record(db, '2001-01-01', { status: 'failed', note: 'boom' });
    await nightly.record(db, '2001-01-01', { status: 'nothing_new' });
    expect((await hq.nights(1000)).find((row) => row.night === '2001-01-01')).toMatchObject({ status: 'updated', rightAfter: 10 });
    await nightly.record(db, '2001-01-02', { status: 'failed', note: 'boom' });
    await nightly.record(db, '2001-01-02', { status: 'nothing_new' });
    expect((await hq.nights(1000)).find((row) => row.night === '2001-01-02')).toMatchObject({ status: 'nothing_new' });
    // Before run records: a quiet morning after one that added answers is the last morning, not a missed one.
    await nightly.record(db, '2001-01-04', { status: 'updated', version_label: `nightly-2001-01-04-${stamp}` });
    await nightly.record(db, '2001-01-05', { status: 'nothing_new' });
    expect(await hq.lastNightly()).toBe((await hq.nights(1000)).find((row) => row.night === '2001-01-05')!.ranAt);
    // Each run keeps its own row, a sweep beside the nightly run of the same day.
    const compared = { typed: 10, inGame: 8, before: 8, after: 10, lost: 0, skipped: 1 };
    const inTx = (fn: (tx: typeof db) => Promise<void>) => db.begin((tx) => fn(tx as unknown as typeof db));
    await inTx((tx) => nightly.record(tx, '2001-01-03', { status: 'updated', right_typed: 10 }, { kind: 'nightly', base: label, candidate: `${label}-n`, numbers: compared, compared: true }));
    await inTx((tx) => nightly.record(tx, '2001-01-03', { status: 'nothing_new' }, { kind: 'nightly', base: `${label}-n`, candidate: null, numbers: compared, compared: false }));
    const runs = (await hq.runs(1000)).filter((run) => run.night === '2001-01-03');
    expect(runs.map((run) => [run.kind, run.status, run.compared, run.lost])).toEqual([['nightly', 'nothing_new', false, null], ['nightly', 'updated', true, 0]]);
    expect(await hq.lastNightly()).toBe(runs[0].ranAt);
    // The database refuses numbers that cannot be: more lost than were accepted, a comparison without its numbers.
    await expect(db`INSERT INTO football_grid_answer_runs (night, kind, status, base_label, candidate_label, compared, right_typed, right_before, right_after, lost, skipped)
      VALUES ('2001-01-03', 'sweep', 'stopped', 'a', 'b', true, 10, 3, 3, 4, 0)`).rejects.toThrow(/check/);
    await expect(db`INSERT INTO football_grid_answer_runs (night, kind, status, candidate_label, compared, right_typed) VALUES ('2001-01-03', 'sweep', 'updated', 'b', true, 10)`).rejects.toThrow(/check/);
    await expect(db`INSERT INTO football_grid_answer_runs (night, kind, status, base_label, candidate_label, compared, right_typed, right_before, right_after, lost, skipped)
      VALUES ('2001-01-03', 'sweep', 'stopped', 'a', 'b', true, 100, 100, 50, 0, 0)`).rejects.toThrow(/check/);
    await expect(db`INSERT INTO football_grid_answer_runs (night, kind, status, right_typed, right_after) VALUES ('2001-01-03', 'nightly', 'stopped', 10, 9)`).rejects.toThrow(/check/);
    // The run that switched a set on is the one written in the switch itself: a later switch back by hand has none.
    const [{ label: joinedLabelNow }] = await db<{ label: string }[]>`SELECT label FROM football_grid_judge_versions WHERE id = ${joined}`;
    await inTx(async (tx) => {
      await tx`UPDATE football_grid_judge_versions SET activated_at = now() WHERE id = ${joined}`;
      await nightly.record(tx, '2001-01-03', { status: 'updated' }, { kind: 'sweep', base: `${label}-n`, candidate: joinedLabelNow, numbers: compared, compared: true });
    });
    expect(await hq.switchedOnBy(joinedLabelNow)).toMatchObject({ kind: 'sweep', baseLabel: `${label}-n`, rightAfter: 10, skipped: 1 });
    await db`UPDATE football_grid_judge_versions SET activated_at = now() + interval '1 minute' WHERE id = ${joined}`;
    expect(await hq.switchedOnBy(joinedLabelNow)).toBeNull();
    // The makeup counts what the version stores, each kind of proof as itself.
    const makeup = await hq.makeup(joined);
    const [stored] = await db<{ total: number; release: number; records: number; twin: number }[]>`
      SELECT count(*)::int AS total, count(*) FILTER (WHERE proof_ref LIKE 'm:%')::int AS release, count(*) FILTER (WHERE proof_ref LIKE 'f:%')::int AS records,
             count(*) FILTER (WHERE proof_ref LIKE 'twin:%')::int AS twin
        FROM football_grid_criterion_players WHERE judge_version_id = ${joined}`;
    expect(makeup).toMatchObject({ total: stored.total, proofs: { release: stored.release, records: stored.records, twin: stored.twin, other: 0 } });
    // Who decided a name checked in a game: a model reading a stored career page is an AI decision, not a record's.
    const actor = randomUUID();
    const counted = async () => { const c = await hq.liveChecks(1); return [c.total, c.byModel, c.byCareer, c.bySheet, c.cached, c.modelYes, c.awaitingReview]; };
    const none = await counted();
    try {
      await db.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        for (const [model, details, verdict] of [['lumen-1', {}, 'yes'], ['career', { decidedBy: 'career' }, 'yes'], ['career', { decidedBy: 'sheet' }, 'yes'], ['career', { decidedBy: 'sheet' }, 'no'], ['cache', {}, 'no']] as const) {
          await tx`INSERT INTO football_grid_live_checks (command_inbox_id, match_id, turn_number, state_version, actor_user_id, cell_index, football_player_id, judge_version_id,
              row_key, column_key, typed, policy, outcome, verdict, model, check_details, cutoff_at, decided_at)
            VALUES (${randomUUID()}, ${randomUUID()}, 1, 1, ${actor}, 0, ${randomUUID()}, ${joined}, ${ROW_KEYS[0]}, ${COL_KEYS[0]}, 'Quill', 'unranked',
              ${verdict === 'yes' ? 'accepted' : 'refused'}, ${verdict}, ${model}, ${JSON.stringify(details)}::text::jsonb, now() + interval '5 seconds', now())`;
        }
      });
      expect((await counted()).map((n, k) => n - none[k])).toEqual([5, 1, 1, 2, 1, 2, 2]);
    } finally {
      await db`DELETE FROM football_grid_live_checks WHERE actor_user_id = ${actor}`;
    }
    expect(stored.records).toBeGreaterThan(0);
    expect(Object.values(makeup.families).reduce((a, b) => a + b, 0)).toBe(stored.total);
    await db`DELETE FROM football_grid_answer_runs WHERE night = '2001-01-03'`;
    await db`DELETE FROM football_grid_answer_nights WHERE night BETWEEN '2001-01-01' AND '2001-01-05'`;

    // A night that stopped half way leaves its version behind: the next one clears it, but never one that was in use.
    const [sealedLeft, onceUsed] = [`nightly-2001-01-03-${stamp}`, `nightly-2001-01-04-${stamp}`];
    await db`INSERT INTO football_grid_judge_versions (label, status, ready_at) VALUES (${sealedLeft}, 'ready', now())`;
    await db`INSERT INTO football_grid_judge_versions (label, status, ready_at, activated_at) VALUES (${onceUsed}, 'ready', now(), now())`;
    // One a run may still be working on (younger than the limit) is left alone.
    await nightly.clearLeftovers(db);
    expect((await db`SELECT status FROM football_grid_judge_versions WHERE label = ${sealedLeft}`)[0].status).toBe('ready');
    await expect(m.builder.revoke(db, onceUsed)).rejects.toThrow(/never in use/);
    await nightly.clearLeftovers(db, 0);
    expect(await db`SELECT label, status FROM football_grid_judge_versions WHERE label IN (${sealedLeft}, ${onceUsed}) ORDER BY label`).toEqual([
      { label: sealedLeft, status: 'revoked' }, { label: onceUsed, status: 'ready' },
    ]);

    // A stopped nightly update is revoked: its new footballers never reach the typeahead, and it can never be switched on.
    const ulla = { player_id: randomUUID(), name_en: 'Ulla Brin', name_ka: 'ულა ბრინი', name_ru: 'Улла Брин', name_el: 'Ούλα Μπριν', name_ar: 'أولا برين' };
    put('facts.jsonl', [{ player_id: ulla.player_id, criterion_key: ROW_KEYS[0], family: 'club' }]);
    put('players.jsonl', [ulla]);
    const stopped = `it-join-stopped-${stamp}`;
    await extend(stopped);
    expect(await suggested(ulla.player_id)).toBe(false);
    await m.builder.revoke(db, stopped);
    expect(await suggested(ulla.player_id)).toBe(false);
    // A game it judged still shows its answers afterwards; it judges nothing new.
    const [revoked] = await db<{ id: string }[]>`SELECT id FROM football_grid_judge_versions WHERE label = ${stopped}`;
    expect((await m.judge.getBoardAnswers(BOARD_IDS[0], revoked.id))?.size).toBeGreaterThan(0);
    await expect(m.judge.getJudgedBoard(BOARD_IDS[0], revoked.id)).rejects.toThrow();
    await expect(m.builder.revoke(db, stopped)).rejects.toThrow(/not a ready version/);
    await expect(m.builder.activate(db, stopped)).rejects.toThrow(/only a ready version/);
  });

  it('refuses to activate a version that leaves a pack without boards', async (context) => {
    if (!ready(context)) return;
    await activateVersion(factVersion);
    const label = `it-empty-${Date.now()}`;
    await db`INSERT INTO football_grid_judge_versions (label, status, ready_at) VALUES (${label}, 'ready', now())`;
    // An update built on answers that are no longer in use never replaces the newer ones.
    await expect(m.builder.activate(db, label, 'it-not-in-use')).rejects.toThrow(/answers in use changed/);
    await expect(m.builder.activate(db, label)).rejects.toThrow(/no board to deal/);
    // A board kept for a daily day is never dealt in a match, so it does not keep its pack open.
    const [daily] = await db<{ id: string; theme: string }[]>`SELECT id, theme FROM football_grid_boards WHERE id = ${BOARD_IDS[0]}`;
    const onlyDaily = `${label}-daily`;
    const [built] = await db<{ id: string }[]>`INSERT INTO football_grid_judge_versions (label, status) VALUES (${onlyDaily}, 'building') RETURNING id`;
    await db`INSERT INTO football_grid_board_certifications (judge_version_id, board_id, status) VALUES (${built.id}, ${daily.id}, 'certified')`;
    await db`UPDATE football_grid_judge_versions SET status = 'ready', ready_at = now() WHERE id = ${built.id}`;
    // By id only: the seeded boards share one checksum, and the pack must keep its other board in play now.
    await db`INSERT INTO grid_daily_days (day, number, content_version, board) VALUES ('2099-01-01', 2099001, 1, ${db.json({ boardId: daily.id })})`;
    try {
      await expect(m.builder.activate(db, onlyDaily)).rejects.toThrow(new RegExp(`no board to deal in: .*${daily.theme}`));
    } finally {
      await db`DELETE FROM grid_daily_days WHERE day = '2099-01-01'`;
    }
    const [active] = await db<{ id: string }[]>`SELECT id FROM football_grid_judge_versions WHERE status = 'active'`;
    expect(active.id).toBe(factVersion);
  });

  it('where every board is dealt, lets a version with pointless but checked boards in, never one that judges no board of a pack', async (context) => {
    if (!ready(context)) return;
    await activateVersion(factVersion);
    const make = async (label: string, dealable: boolean | null) => {
      const [built] = await db<{ id: string }[]>`INSERT INTO football_grid_judge_versions (label, status) VALUES (${label}, 'building') RETURNING id`;
      if (dealable !== null) {
        await db`INSERT INTO football_grid_board_certifications (judge_version_id, board_id, status, metrics)
                 SELECT ${built.id}, id, 'certified', ${db.json({ dealable })} FROM football_grid_boards`;
      }
      await db`UPDATE football_grid_judge_versions SET status = 'ready', ready_at = now() WHERE id = ${built.id}`;
      return built.id;
    };
    const stamp = Date.now();
    await make(`it-unjudged-${stamp}`, null);
    await expect(m.builder.activate(db, `it-unjudged-${stamp}`, undefined, undefined, false)).rejects.toThrow(/no board it judges/);
    const pointless = await make(`it-pointless-${stamp}`, false);
    await expect(m.builder.activate(db, `it-pointless-${stamp}`, undefined, undefined, true)).rejects.toThrow(/no board to deal/);
    try {
      await m.builder.activate(db, `it-pointless-${stamp}`, undefined, undefined, false);
      const [active] = await db<{ id: string }[]>`SELECT id FROM football_grid_judge_versions WHERE status = 'active'`;
      expect(active.id).toBe(pointless);
    } finally {
      await activateVersion(factVersion);
    }
  });

  it('reads the HQ page from the database: boards, refusals and short names, typed answers only', async (context) => {
    if (!ready(context)) return;
    await activateVersion(factVersion);
    await setRollout(100);
    const { footballGridHqRepo: hq } = await import('../../src/modules/football-grid/football-grid-hq.repo.js');
    const all = await hq.boards(factVersion, '2099-01-01');
    expect(all.map((row) => row.id)).toEqual((await hq.boards(factVersion, '2099-01-01')).map((row) => row.id));
    const mine = all.filter((row) => BOARD_IDS.includes(row.id));
    expect(mine.length).toBeGreaterThan(0);
    expect(mine[0]).toMatchObject({ status: 'certified', inPool: true, daily: false });
    const criteria = await hq.criteria(factVersion);
    expect(criteria.some((row) => row.definitionId && (row.members ?? 0) > 0)).toBe(true);
    expect(criteria.filter((row) => !row.definitionId).every((row) => row.members === null)).toBe(true);
    // A day the seed script holds but has not published is listed as reserved.
    await db`INSERT INTO grid_daily_days (day, number, content_version, board) VALUES ('2099-01-02', 2099002, 1, '{"reserved": true}'::jsonb)`;
    try {
      expect((await hq.days('2099-01-01')).find((row) => row.day === '2099-01-02')).toEqual({ day: '2099-01-02', boardId: null, reserved: true, board: { reserved: true }, found: false });
    } finally {
      await db`DELETE FROM grid_daily_days WHERE day = '2099-01-02'`;
    }
    await hq.offBoards();
    await hq.disagreements(factVersion, 0.9, 20);
    const refusedNow = async () => (await hq.refusals(factVersion, 1)).filter((row) => row.playerId === ADDED_PLAYER && row.withId).reduce((sum, row) => sum + row.times, 0);
    const shortNow = async () => (await hq.shortNames(factVersion, 1)).filter((row) => row.typed === 'quillfact').reduce((sum, row) => sum + row.times, 0);
    const before = [await refusedNow(), await shortNow()];
    const match = await startMatch();
    expect((await answer(match, 1, 'Nova Quillfact')).outcome).toBe('wrong');
    const short = await startMatch();
    const tried = await answer(short, 0, 'Quillfact');
    const afterTyped = [await refusedNow(), await shortNow()];
    expect(afterTyped[0]).toBe(before[0] + 1);
    expect(afterTyped[1]).toBe(before[1] + (tried.outcome === 'wrong' ? 1 : 0));
    expect((await hq.answerCounts(1)).some((row) => row.reason === 'recognized_not_in_cell')).toBe(true);
    // The same refusal in a pick-from-four match is our own decoy: not counted.
    await db`UPDATE football_grid_matches SET settings = '{"answerMode":"choice"}'::jsonb WHERE match_id = ${match.matchId}`;
    expect(await refusedNow()).toBe(before[0]);
  });

  it('validates claims on both paths in the database', async (context) => {
    if (!ready(context)) return;
    await activateVersion(factVersion);
    await setRollout(100);
    const versioned = await startMatch();
    await setRollout(0);
    const legacy = await startMatch();
    expect(versioned.judgeVersionId).toBe(factVersion);
    expect(legacy.judgeVersionId).toBeNull();
    const insertClaim = (match: typeof versioned, cell: number, playerId: string) => db.begin(async (tx) => {
      // Turn bookkeeping the engine would do, so only the answer check can refuse.
      await tx`UPDATE football_grid_matches SET turn_number = turn_number + 1, current_player_user_id = ${match.playerB} WHERE match_id = ${match.matchId}`;
      const [turn] = await tx<{ turn_number: number }[]>`SELECT turn_number FROM football_grid_matches WHERE match_id = ${match.matchId}`;
      await tx`INSERT INTO football_grid_claims (match_id, cell_index, football_player_id, claimant_user_id, turn_number, submitted_locale)
               VALUES (${match.matchId}, ${cell}, ${playerId}, ${match.playerA}, ${turn.turn_number - 1}, 'en')`;
      throw new Error('rollback');
    });
    await expect(insertClaim(versioned, 0, ADDED_PLAYER)).rejects.toThrow('rollback');
    await expect(insertClaim(versioned, 1, ADDED_PLAYER)).rejects.toThrow(/not valid for the cell under the pinned judge version/);
    await expect(insertClaim(legacy, 0, ADDED_PLAYER)).rejects.toThrow(/not valid for the pinned board cell/);
    await expect(insertClaim(legacy, 0, playerOf(0, 1))).rejects.toThrow('rollback');
  });

  it('settles whom an unrecognised name meant before it costs the move', async (context) => {
    if (!ready(context)) return;
    const { config } = await import('../../src/core/config.js');
    const { onFootballGridLiveCheck } = await import('../../src/modules/football-grid/football-grid-live-check.js');
    const events: Array<{ typed: string; cellIndex: number }> = [];
    const claimed = async (matchId: string) => (await db<{ id: string }[]>`SELECT football_player_id AS id FROM football_grid_claims WHERE match_id = ${matchId}`).map((row) => row.id);
    const before = config.FOOTBALL_GRID_LIVE_CHECK_ENABLED;
    const [listed, other] = [playerOf(0, 1), playerOf(8, 1)];
    const nameOf = (id: string) => `Quill Judge ${id.slice(-4)}`;
    try {
      await activateVersion(factVersion);
      await setRollout(100);
      config.FOOTBALL_GRID_LIVE_CHECK_ENABLED = true;
      model.on = true;
      onFootballGridLiveCheck((event) => events.push(event));

      // On the square's list under a spelling we did not know: credited without a check of the facts.
      model.names.mockResolvedValue([{ name: nameOf(listed), born: null }]);
      const first = await startMatch();
      expect(await answer(first, 0, 'Zzyxqva')).toMatchObject({ outcome: 'correct', resolvedPlayerId: listed });
      expect(await claimed(first.matchId)).toEqual([listed]);
      expect(events).toMatchObject([{ typed: 'Zzyxqva', cellIndex: 0 }]);
      expect(model.recall).not.toHaveBeenCalled();

      // Not on it: the live check decides, and its stored decision is what the claim trigger accepts.
      model.names.mockResolvedValue([{ name: nameOf(other), born: null }]);
      model.recall.mockResolvedValueOnce({ verdict: 'yes', name: nameOf(other), rarity: 2, source: null });
      const second = await startMatch();
      expect(await answer(second, 0, 'Zzyxqvb')).toMatchObject({ outcome: 'correct', resolvedPlayerId: other });
      expect(await claimed(second.matchId)).toEqual([other]);

      // Ranked: the model's own "no" stands, a "yes" needs a searched page.
      const third = await startMatch();
      await db`UPDATE football_grid_matches SET origin = 'random' WHERE match_id = ${third.matchId}`;
      model.recall.mockResolvedValueOnce({ verdict: 'no', name: nameOf(other), rarity: 2, source: null });
      expect((await answer(third, 0, 'Zzyxqvb')).outcome).toBe('wrong');
      expect(model.search).not.toHaveBeenCalled();
      const fourth = await startMatch();
      await db`UPDATE football_grid_matches SET origin = 'random' WHERE match_id = ${fourth.matchId}`;
      model.recall.mockResolvedValueOnce({ verdict: 'yes', name: nameOf(other), rarity: 2, source: null });
      model.search.mockResolvedValueOnce({ verdict: 'yes', name: nameOf(other), rarity: 2, source: 'https://example.org/quill' });
      expect((await answer(fourth, 0, 'Zzyxqvb')).outcome).toBe('correct');

      // Interrupted before anything was stored: the player answers again, it is never a miss.
      const fifth = await startMatch();
      const inbox = await m.repo.admitCommand({
        matchId: fifth.matchId, actorUserId: fifth.playerA, commandId: randomUUID(), expectedStateVersion: fifth.stateVersion,
        commandType: 'answer', cellIndex: 0, locale: 'en', submittedText: 'Zzyxqva', payloadHash: 'names-interrupted',
      });
      await expect(m.service.recoverPendingCommand(inbox)).rejects.toBeInstanceOf(m.JudgeUnavailable);
      expect((await m.repo.loadState(fifth.matchId))?.stateVersion).toBe(fifth.stateVersion);

      // Nobody read out of it: refused as before.
      model.names.mockResolvedValue([]);
      expect((await answer(await startMatch(), 0, 'Zzyxqvc')).outcome).toBe('wrong');
    } finally {
      config.FOOTBALL_GRID_LIVE_CHECK_ENABLED = before;
      model.on = false;
      onFootballGridLiveCheck(null);
    }
  });

  it('refuses rather than falling back when a version cannot judge a board', async (context) => {
    if (!ready(context)) return;
    const [building] = await db<{ id: string }[]>`
      INSERT INTO football_grid_judge_versions (label) VALUES (${`it-building-${Date.now()}`}) RETURNING id`;
    await expect(m.judge.getJudgedBoard(BOARD_IDS[0], building.id)).rejects.toBeInstanceOf(m.JudgeUnavailable);
    // A sealed version that binds none of the board's criteria refuses too; a later call reads again (nothing cached).
    await db`UPDATE football_grid_judge_versions SET status = 'ready', ready_at = now() WHERE id = ${building.id}`;
    await expect(m.judge.getJudgedBoard(BOARD_IDS[0], building.id)).rejects.toBeInstanceOf(m.JudgeUnavailable);
    await expect(m.solo.footballGridSoloService.judge({ boardId: BOARD_IDS[0], cellIndex: 0, text: 'Nova Quillfact', usedPlayerIds: [], judgeVersionId: building.id }))
      .rejects.toBeInstanceOf(m.JudgeUnavailable);
  });

  it('gives the bot and the pick-from-four options the pinned cells only', async (context) => {
    if (!ready(context)) return;
    await activateVersion(factVersion);
    await setRollout(100);
    const match = await startMatch();
    const board = await m.judge.getJudgedBoard(match.boardId, factVersion);
    // The bot loads the pinned cells before its transaction; inside it nothing else is read from the pool.
    await expect(m.repo.runInTransaction((tx) => m.repo.getUnusedAnswersForCellsInTx(tx, match.matchId, [0, 4])))
      .rejects.toBeInstanceOf(m.JudgeUnavailable);
    const unused = await m.repo.runInTransaction((tx) => m.repo.getUnusedAnswersForCellsInTx(tx, match.matchId, [0, 4], board));
    expect(unused.get(0)).toEqual(board.validPlayerIdsByCell.get(0));
    expect(unused.get(0)).toContain(ADDED_PLAYER);
    const options = await m.solo.footballGridSoloService.options({ boardId: match.boardId, cellIndex: 0, usedPlayerIds: [], optionSeed: 'seed-1', judgeVersionId: factVersion });
    expect(options).toHaveLength(4);
    const right = options!.filter((option) => board.validPlayerIdsByCell.get(0)!.includes(option.playerId));
    expect(right).toHaveLength(1);
  });

  it('judges a same-phone game by the version its ticket pinned, and an unpinned ticket by the board', async (context) => {
    if (!ready(context)) return;
    const pinned = m.solo.assertFootballGridSoloTicket(BOARD_IDS[0], m.solo.signFootballGridSoloTicket(BOARD_IDS[0], Date.now(), factVersion), Date.now());
    const verdict = await m.solo.footballGridSoloService.judge({ boardId: BOARD_IDS[0], cellIndex: 0, text: 'Nova Quillfact', usedPlayerIds: [], ...pinned });
    expect(verdict).toMatchObject({ outcome: 'correct', player: { playerId: ADDED_PLAYER } });
    const legacy = await m.solo.footballGridSoloService.judge({ boardId: BOARD_IDS[0], cellIndex: 0, text: 'Nova Quillfact', usedPlayerIds: [], judgeVersionId: null });
    expect(legacy.outcome).toBe('wrong');
  });

  it('keeps the previous version kept when warming a newer one fails, so a rollback stays warm', async (context) => {
    if (!ready(context)) return;
    m.judge.resetCaches();
    await m.judge.warmVersion(factVersion);
    const failing = vi.spyOn(m.eligibility, 'getAliasesPart').mockRejectedValueOnce(new Error('pooler busy'));
    await expect(m.judge.warmVersion(compatVersion)).rejects.toThrow('pooler busy');
    failing.mockRestore();
    expect(m.judge.isVersionLoaded(factVersion)).toBe(true);
    // Older versions used by answers afterwards still do not evict it.
    await m.judge.getJudgedBoard(BOARD_IDS[0], compatVersion);
    await m.judge.getJudgedBoard(BOARD_IDS[0], await copyOfCompatVersion('it-after-failure'));
    expect(m.judge.isVersionLoaded(factVersion)).toBe(true);
  });

  it('folds a duplicate record of one footballer into the identified record: never two cells for one person', async (context) => {
    if (!ready(context)) return;
    const real = playerOf(0, 0);
    // The compatibility version mirrors legacy: both records exist; the fact version folds the stub away.
    const compat = await m.judge.getJudgedBoard(BOARD_IDS[0], compatVersion);
    expect(compat.validPlayerIdsByCell.get(1)).toContain(TWIN_STUB);
    const board = await m.judge.getJudgedBoard(BOARD_IDS[0], factVersion);
    expect([...board.validPlayerIdsByCell.values()].flat()).not.toContain(TWIN_STUB);
    expect(board.validPlayerIdsByCell.get(1)).toContain(real);           // the stub's membership moved to him
    expect(m.judge.resolveTyped(board, 1, TWIN_STUB_KA, [])).toMatchObject({ outcome: 'correct', playerId: real });
    // Claimed in cell 0 under his own name, the stub's spelling cannot score him again in cell 1.
    expect(m.judge.resolveTyped(board, 1, TWIN_STUB_KA, [real]).outcome).toBe('already_used');
    // The stub's curated spelling names the canonical record; its display name never replaces his.
    expect(m.judge.resolveTyped(board, 1, 'Stubby Quillson', [])).toMatchObject({ outcome: 'correct', playerId: real });
    expect(board.playerNamesById.get(real)?.nameEn).toBe(`Quill Judge ${real.slice(-4)}`);
    // Ids recorded before the fold (a legacy claim or pick of the stub) read as the canonical record.
    const { footballGridJudgeAnswer } = await import('../../src/modules/football-grid/football-grid-judge.service.js');
    expect((await footballGridJudgeAnswer(board, 1, TWIN_STUB_KA, null, async () => [TWIN_STUB])).outcome).toBe('already_used');
    expect(await footballGridJudgeAnswer(board, 1, 'anything', TWIN_STUB, async () => [])).toMatchObject({ outcome: 'correct', playerId: real });
  });

  it('knows how well known each footballer of a version is, and a star value lifts one with few facts', async (context) => {
    if (!ready(context)) return;
    const board = await m.judge.getJudgedBoard(BOARD_IDS[0], factVersion);
    const id = playerOf(0, 0);
    const facts = board.renown!.get(id)!;
    expect(facts).toBeGreaterThan(0);
    const [before] = await db<Array<{ value: string | null }>>`SELECT peak_value_eur::text AS value FROM football_players WHERE id = ${id}`;
    try {
      await db`UPDATE football_players SET peak_value_eur = 60000000 WHERE id = ${id}`;
      expect((await m.eligibility.getRenown(factVersion)).get(id)).toBe(Math.max(facts, 11));
    } finally {
      await db`UPDATE football_players SET peak_value_eur = ${before.value}::bigint WHERE id = ${id}`;
    }
  });

  it('ranks the known ones by fame, and leaves the little-known where they are', async (context) => {
    if (!ready(context)) return;
    const release = 'it-fame-newest';
    const [star, other, lost, little] = [playerOf(0, 0), playerOf(0, 1), playerOf(0, 2), playerOf(1, 0)];
    const everybody = async (tx: postgres.Sql) => new Map((await tx<Array<{ id: string; rank: number }>>`
      SELECT football_player_id::text AS id, rank_score::int AS rank FROM football_grid_judge_players WHERE judge_version_id = ${factVersion}`).map((row) => [row.id, row.rank]));
    /** The three places that only ask whether somebody is little known. */
    const below = async (tx: postgres.Sql) => ({
      listed: (await tx<Array<{ id: string }>>`SELECT football_player_id::text AS id FROM football_grid_judge_players WHERE judge_version_id = ${factVersion} AND rank_score >= 0 ORDER BY 1`).map((row) => row.id),
      page: (await tx<Array<{ id: string }>>`SELECT football_player_id::text AS id FROM football_grid_judge_players WHERE judge_version_id = ${factVersion} AND rank_score < 0 ORDER BY 1`).map((row) => row.id),
      renown: (await tx<Array<{ id: string; n: number }>>`
        SELECT cp.football_player_id::text AS id, CASE WHEN jp.rank_score < 0 THEN least(count(*), 10) ELSE count(*) END::int AS n FROM football_grid_criterion_players cp
          JOIN football_grid_judge_players jp ON jp.judge_version_id = cp.judge_version_id AND jp.football_player_id = cp.football_player_id
         WHERE cp.judge_version_id = ${factVersion} GROUP BY 1, jp.rank_score ORDER BY 1`).map((row) => [row.id, row.n]),
    });
    const taken = new Error('taken back');
    // A sealed version takes no writes: its guards are off inside this transaction only, and nothing of it stays.
    await expect(db.begin(async (transaction) => {
      const tx = transaction as unknown as postgres.Sql;
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`DELETE FROM wordgame_releases`;
      await tx`UPDATE football_grid_judge_players SET rank_score = -1 WHERE judge_version_id = ${factVersion} AND football_player_id = ${little}`;
      const inside = Object.assign((...args: Parameters<postgres.Sql>) => tx(...args), { begin: (work: (sql: postgres.Sql) => Promise<unknown>) => work(tx) }) as unknown as postgres.Sql;
      const before = [await everybody(tx), await below(tx)] as const;
      expect(await m.builder.rankByFame(inside, factVersion)).toBe(0);
      expect(await everybody(tx)).toEqual(before[0]);

      await tx`INSERT INTO wordgame_releases (id, fingerprint, matcher_version, players, created_at) VALUES ('it-fame-older', 'aaaaaaaa', 1, 1, now() - interval '1 day'), (${release}, 'bbbbbbbb', 1, 4, now())`;
      await tx`UPDATE football_players SET wikidata_id = 'Q-it-fame-1' WHERE id = ${star}`;
      for (const [id, pid, fame] of [['it-fame-older', lost, 90], [release, star, 3], [release, 'wd:Q-it-fame-1', 77], [release, other, 12], [release, little, 99]] as const)
        await tx`INSERT INTO wordgame_players (release_id, pid, name, game_name, fame) VALUES (${id}, ${pid}, 'Quill', 'Quill', ${fame})`;
      expect(await m.builder.rankByFame(inside, factVersion)).toBe(2);
      const ranks = await everybody(tx);
      expect([star, other, lost, little].map((id) => ranks.get(id))).toEqual([77, 12, 0, -1]);
      expect(await below(tx)).toEqual(before[1]);
      throw taken;
    })).rejects.toBe(taken);
  });

  it('one the version calls little known stays so, however many facts it holds of him', async (context) => {
    if (!ready(context)) return;
    const id = playerOf(0, 0);
    const [ranked] = await db<Array<{ rank: number }>>`SELECT rank_score AS rank FROM football_grid_judge_players WHERE judge_version_id = ${factVersion} AND football_player_id = ${id}`;
    // A sealed version takes no writes: its guards are off inside these transactions only.
    const inPrivate = (work: (tx: postgres.TransactionSql) => Promise<unknown>) => db.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await work(tx);
    });
    const setRank = (rank: number) => inPrivate((tx) => tx`UPDATE football_grid_judge_players SET rank_score = ${rank} WHERE judge_version_id = ${factVersion} AND football_player_id = ${id}`);
    const extra = Array.from({ length: 14 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    try {
      await inPrivate(async (tx) => {
        const [one] = await tx`SELECT * FROM football_grid_criterion_players WHERE judge_version_id = ${factVersion} AND football_player_id = ${id} LIMIT 1`;
        for (const definition_id of extra) await tx`INSERT INTO football_grid_criterion_players ${tx({ ...one, definition_id })}`;
      });
      expect((await m.eligibility.getRenown(factVersion)).get(id)).toBeGreaterThan(14);
      await setRank(-1);
      expect((await m.eligibility.getRenown(factVersion)).get(id)).toBe(10);
    } finally {
      await setRank(ranked.rank);
      await inPrivate((tx) => tx`DELETE FROM football_grid_criterion_players WHERE judge_version_id = ${factVersion} AND definition_id = ANY(${extra}::uuid[])`);
    }
  });

  it('reads stub ids sent by a same-phone game as the canonical record', async (context) => {
    if (!ready(context)) return;
    const real = playerOf(0, 0);
    const used = await m.solo.footballGridSoloService.judge({ boardId: BOARD_IDS[0], cellIndex: 1, text: TWIN_STUB_KA, usedPlayerIds: [TWIN_STUB], judgeVersionId: factVersion });
    expect(used.outcome).toBe('already_used');
    const picked = await m.solo.footballGridSoloService.judge({ boardId: BOARD_IDS[0], cellIndex: 1, text: 'pick', usedPlayerIds: [], optionPlayerId: TWIN_STUB, judgeVersionId: factVersion });
    expect(picked).toMatchObject({ outcome: 'correct', player: { playerId: real } });
  });

  it('refuses an identity file with a self-map or a chain before anything is sealed', async (context) => {
    if (!ready(context)) return;
    for (const [suffix, lines] of [
      ['self', [{ stub_player_id: TWIN_STUB, identified_player_id: TWIN_STUB }]],
      ['chain', [{ stub_player_id: TWIN_STUB, identified_player_id: playerOf(0, 0) }, { stub_player_id: playerOf(0, 0), identified_player_id: playerOf(0, 1) }]],
    ] as const) {
      const dir = mkdtempSync(join(tmpdir(), 'grid-judge-bad-identity-'));
      writeFileSync(join(dir, 'facts.jsonl'), '');
      writeFileSync(join(dir, 'players.jsonl'), '');
      writeFileSync(join(dir, 'identity.jsonl'), lines.map((line) => JSON.stringify(line)).join('\n'));
      writeFileSync(join(dir, 'manifest.json'), '{}');
      const label = `it-bad-identity-${suffix}-${Date.now()}`;
      await expect(m.builder.build(db, { label, facts: dir, compatOnly: false, wordgameKa: false, allowProduction: false })).rejects.toThrow(/itself|chains or cycles/);
      await m.builder.discard(db, label);
    }
  });

  it('stops judging with a revoked version at once, even from a warm cache', async (context) => {
    if (!ready(context)) return;
    const extra = { id: await copyOfCompatVersion('it-revoke') };
    await expect(db`INSERT INTO football_grid_judge_players (judge_version_id, football_player_id, name_en) VALUES (${extra.id}, ${ADDED_PLAYER}, 'Late')`)
      .rejects.toThrow(/immutable once built/);
    const warm = await m.judge.getJudgedBoard(BOARD_IDS[0], extra.id);
    expect(m.judge.resolveTyped(warm, 0, `Quill Judge ${playerOf(0, 0).slice(-4)}`, []).outcome).toBe('correct');
    await db`UPDATE football_grid_judge_versions SET status = 'revoked', revoked_at = now(), revoked_reason = 'integration' WHERE id = ${extra.id}`;
    await expect(m.judge.getJudgedBoard(BOARD_IDS[0], extra.id)).rejects.toBeInstanceOf(m.JudgeUnavailable);
  });

  it('keeps a sealed version\'s cell order when a board row is published after the seal', async (context) => {
    if (!ready(context)) return;
    m.judge.resetCaches();
    const before = (await m.judge.getJudgedBoard(LATE_BOARD_ID, factVersion)).validPlayerIdsByCell.get(0);
    expect(before?.[0]).toBe(playerOf(0, 0));
    // A late sample row for the fact-added footballer: read live it would lead the cell (samples sort first).
    await db`INSERT INTO football_grid_board_answers (board_id, release_id, cell_index, football_player_id, recognizable_rank, is_sample)
             VALUES (${LATE_BOARD_ID}, ${RELEASES[3].id}, 0, ${ADDED_PLAYER}, null, true) ON CONFLICT DO NOTHING`;
    m.judge.resetCaches();
    const after = (await m.judge.getJudgedBoard(LATE_BOARD_ID, factVersion)).validPlayerIdsByCell.get(0);
    expect(after).toEqual(before);
  });

  it('refuses an answer of a match whose version was revoked as retryable, without ending the match', async (context) => {
    if (!ready(context)) return;
    const versionId = await copyOfCompatVersion('it-refuse');
    await activateVersion(versionId);
    await setRollout(100);
    const match = await startMatch();
    expect(match.judgeVersionId).toBe(versionId);
    await db`UPDATE football_grid_judge_versions SET status = 'revoked', revoked_at = now(), revoked_reason = 'integration' WHERE id = ${versionId}`;
    // Three refusals: a failure would have spent the budget that ends a match in service interruption.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(answer(match, 0, `Quill Judge ${playerOf(0, 0).slice(-4)}`)).rejects.toMatchObject({ details: { gridCode: 'GRID_JUDGE_UNAVAILABLE' } });
    }
    const inbox = await db<{ status: string; result_code: string | null }[]>`
      SELECT status, result_code FROM football_grid_command_inbox WHERE match_id = ${match.matchId}`;
    expect(inbox.length).toBe(3);
    expect(inbox.every((row) => row.status === 'cancelled' && row.result_code === 'GRID_JUDGE_UNAVAILABLE')).toBe(true);
    const [state] = await db<{ phase: string }[]>`SELECT phase FROM football_grid_matches WHERE match_id = ${match.matchId}`;
    expect(state.phase).toBe('turn');
    await activateVersion(factVersion);
  });

  it('takes in a release that brings boards only: whole, once, out of clues it already knows, and no longer once it is taken back', async (context) => {
    if (!ready(context)) return;
    const release = async (version: number, kind: string | null = 'boards-over', status = 'published') => {
      await db`
        INSERT INTO football_grid_content_releases (id, version, status, relationship_snapshot, alias_version, resolver_policy_version, manifest_checksum, approved_by, approved_at, published_at)
        VALUES (${uuid(version)}, ${version}, ${status}, ${db.json(kind ? { kind } : {})}, 1, 1, ${`${'8'.repeat(58)}${version}`}, 'integration-test', now(), now())`;
      return uuid(version);
    };
    const retire = (version: number) => db`UPDATE football_grid_content_releases SET status = 'retired' WHERE version = ${version} AND status = 'published'`;
    // The clues of an earlier release, its columns now the rows; the number of footballers in a clue's metadata is of its day.
    const clue = (version: number, axis: 'r' | 'c', i: number) => uuid(version * 100 + (axis === 'r' ? 0 : 10) + i);
    const copy = (version: number, axis: 'r' | 'c', i: number, over: { subtype?: string; label?: string } = {}) => db`
      INSERT INTO football_grid_criteria (id, release_id, criterion_key, family, subtype, label_en, label_ka, metadata, difficulty, familiarity_score)
      SELECT ${clue(version, axis, i)}, ${uuid(version)}, criterion_key, family, coalesce(${over.subtype ?? null}::text, subtype), coalesce(${over.label ?? null}::text, label_en), label_ka, metadata || '{"memberCount": 77}', difficulty, familiarity_score
        FROM football_grid_criteria WHERE id = ${criterionId(0, axis, i)}`;
    const board = (version: number, id: string, theme: string) => db`
      INSERT INTO football_grid_boards (id, release_id, version, row_criteria, column_criteria, theme, difficulty, familiarity_score, canonical_checksum, approved_by, published_at)
      VALUES (${id}, ${uuid(version)}, 1, ${[0, 1, 2].map((i) => clue(version, 'c', i))}, ${[0, 1, 2].map((i) => clue(version, 'r', i))}, ${theme}, 'easy', 50,
              ${canonicalFootballGridBoardChecksum(COL_KEYS as [string, string, string], ROW_KEYS as [string, string, string])}, 'integration-test', now())`;
    // In its first square the second well-known answer is a man who joins the list only on the night the release is taken in,
    // in its second a second record that is folded that night.
    const joiner = { player_id: randomUUID(), name_en: 'Orvel Quandry', name_ka: 'ორველ ქვანდრი', name_ru: 'Орвел Квандри', name_el: 'Όρβελ Κουάντρι', name_ar: 'أورفيل كواندري' };
    const fill = async (version: number, id: string, known: (cell: number, p: number) => string) => {
      for (let cell = 0; cell < 9; cell += 1) {
        for (let p = 0; p < 3; p += 1) await db`INSERT INTO football_grid_board_answers (board_id, release_id, cell_index, football_player_id, recognizable_rank, is_sample) VALUES (${id}, ${uuid(version)}, ${cell}, ${known(cell, p)}, ${p < 2 ? p + 1 : null}, ${p === 0})`;
      }
    };
    const plain = (cell: number, p: number) => playerOf((cell % 3) * 3 + Math.floor(cell / 3), p);
    const dir = mkdtempSync(join(tmpdir(), 'grid-judge-boards-'));
    const put = (file: string, rows: object[]) => writeFileSync(join(dir, file), rows.map((row) => JSON.stringify(row)).join('\n'));
    const extend = (label: string, from: string, more: object = {}) => m.builder.extend(db, { label, extend: from, facts: dir, compatOnly: false, wordgameKa: false, allowProduction: false, ...more });
    const labelOf = async (id: string) => (await db<{ label: string }[]>`SELECT label FROM football_grid_judge_versions WHERE id = ${id}`)[0]!.label;
    const read = async (version: string, id: string) => (await db<{ releases: string[]; status: string | null; dealable: string | null; hints: number; clues: number }[]>`
      SELECT (SELECT array_agg(r->>'version') FROM jsonb_array_elements(v.source->'releases') r) AS releases, c.status, c.metrics->>'dealable' AS dealable,
             (SELECT count(*)::int FROM football_grid_judge_board_hints h WHERE h.judge_version_id = v.id AND h.board_id = b.id) AS hints,
             (SELECT count(*)::int FROM football_grid_criterion_bindings x JOIN football_grid_criteria k ON k.id = x.criterion_id WHERE x.judge_version_id = v.id AND k.release_id = b.release_id) AS clues
        FROM football_grid_judge_versions v JOIN football_grid_boards b ON b.id = ${id} LEFT JOIN football_grid_board_certifications c ON c.judge_version_id = v.id AND c.board_id = b.id WHERE v.id = ${version}`)[0]!;
    const stamp = Date.now();
    const base = await labelOf(factVersion);
    const mine = uuid(998_005);
    try {
      put('facts.jsonl', []);
      await release(996_006, null);
      await release(996_008, 'boards-over', 'draft');
      expect(await extend(`it-boards-none-${stamp}`, base)).toBeNull();

      // Empty, or with a square that has one well-known answer only: refused, for it would never be read again.
      await release(996_005);
      for (const axis of ['r', 'c'] as const) for (const i of [0, 1, 2]) await copy(996_005, axis, i);
      await expect(extend(`it-boards-empty-${stamp}`, base)).rejects.toThrow(/not complete: 0 boards/);
      await board(996_005, mine, 'argentina');
      await expect(extend(`it-boards-half-${stamp}`, base)).rejects.toThrow(/not complete: 1 boards, 1 of them/);
      await db`INSERT INTO football_players (id, name) VALUES (${joiner.player_id}, ${joiner.name_en})`;
      const second = { ...joiner, player_id: randomUUID(), name_en: 'Quandry Orvel', name_ka: 'ქვანდრი ორველ', name_ru: 'Квандри Орвел', name_el: 'Κουάντρι Όρβελ', name_ar: 'كواندري أورفيل' };
      const of = (player: string, axis: 'r' | 'c', i: number) => ({ player_id: player, criterion_key: (axis === 'r' ? ROW_KEYS : COL_KEYS)[i], family: axis === 'r' ? 'club' : 'country' });
      put('players.jsonl', [second]);
      put('facts.jsonl', [of(second.player_id, 'r', 1), of(second.player_id, 'c', 0)]);
      await retire(996_005);
      const before = await labelOf((await extend(`it-boards-before-${stamp}`, base))!);

      await release(996_009);
      for (const axis of ['r', 'c'] as const) for (const i of [0, 1, 2]) await copy(996_009, axis, i);
      const whole = uuid(998_009);
      await board(996_009, whole, 'argentina');
      await fill(996_009, whole, (cell, p) => (p === 1 && cell === 0 ? joiner.player_id : p === 1 && cell === 1 ? second.player_id : plain(cell, p)));
      put('players.jsonl', [joiner]);
      put('facts.jsonl', [of(joiner.player_id, 'r', 0), of(joiner.player_id, 'c', 0)]);
      const link = { stub_player_id: second.player_id, identified_player_id: plain(1, 1) };
      put('identity.jsonl', [link]);
      put('approved.jsonl', [{ ...link, proof: 'read' }]);
      const version = (await extend(`it-boards-${stamp}`, before, { approvedLinks: join(dir, 'approved.jsonl') }))!;
      const taken = await read(version, whole);
      expect(taken).toMatchObject({ status: 'certified', dealable: 'true', hints: 18, clues: 6 });
      expect(taken.releases.filter((v) => Number(v) >= 996_005)).toEqual(['996009']);
      const judged = await m.judge.getJudgedBoard(whole, version);
      expect(judged.validPlayerIdsByCell.get(0)).toContain(joiner.player_id);
      expect(judged.validPlayerIdsByCell.get(1)).toEqual((await m.judge.getJudgedBoard(BOARD_IDS[0], version)).validPlayerIdsByCell.get(3));
      for (const file of ['players.jsonl', 'identity.jsonl']) rmSync(join(dir, file));
      put('facts.jsonl', []);
      const label = await labelOf(version);
      expect(await extend(`it-boards-again-${stamp}`, label)).toBeNull();

      // Taken back: the next version carries nothing of it, but for a board that was a day.
      await retire(996_009);
      put('facts.jsonl', [of(joiner.player_id, 'c', 2)]);
      const day = await db`INSERT INTO grid_daily_days (day, number, content_version, board) VALUES ('2031-01-01', 4000, 1, ${db.json({ boardId: whole, checksum: 'x' })}) RETURNING day`;
      expect(day).toHaveLength(1);
      expect(await read((await extend(`it-boards-day-${stamp}`, label))!, whole)).toMatchObject({ status: 'certified', hints: 18, clues: 6 });
      await db`DELETE FROM grid_daily_days WHERE day = '2031-01-01'`;
      const without = await read((await extend(`it-boards-back-${stamp}`, label))!, whole);
      expect(without).toMatchObject({ status: null, hints: 0, clues: 0 });
      expect(without.releases).not.toContain('996009');

      // A clue that only looks like a known one is not guessed at: another kind, or another name under the same key.
      for (const [odd, over] of [[996_007, { subtype: 'another-meaning' }], [996_010, { label: 'Invented judge-it:club:lumen-a U21' }]] as const) {
        await release(odd);
        for (const axis of ['r', 'c'] as const) for (const i of [0, 1, 2]) await copy(odd, axis, i, axis === 'r' && i === 0 ? over : {});
        await board(odd, uuid(998_000 + odd - 996_000), 'argentina');
        await fill(odd, uuid(998_000 + odd - 996_000), plain);
        await expect(extend(`it-boards-odd-${odd}-${stamp}`, label)).rejects.toThrow(/1 of its clues are not one known clue: judge-it:club:lumen-a/);
        await retire(odd);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await db`UPDATE football_grid_content_releases SET status = 'retired' WHERE version BETWEEN 996005 AND 996010 AND status = 'published'`;
    }
  });

  it('keeps TRUNCATE (which skips the immutability triggers) away from every role', async (context) => {
    if (!ready(context)) return;
    const rows = await db<{ role: string; relation: string; allowed: boolean }[]>`
      SELECT r.rolname AS role, t.relation, has_table_privilege(r.rolname, 'public.' || t.relation, 'TRUNCATE') AS allowed
        FROM pg_roles r
        CROSS JOIN unnest(ARRAY['football_grid_criterion_players', 'football_grid_judge_versions', 'football_grid_judge_aliases', 'football_grid_judge_board_hints']) AS t(relation)
       WHERE r.rolname IN ('anon', 'authenticated', 'service_role')`;
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.filter((row) => row.allowed)).toEqual([]);
  });
});
