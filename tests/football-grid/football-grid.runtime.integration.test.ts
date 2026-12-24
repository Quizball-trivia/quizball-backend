import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi, type TestContext } from 'vitest';
import postgres from 'postgres';
import { normalizeFootballGridAnswer } from '../../src/modules/football-grid/football-grid.answer-resolver.js';
import '../setup.js';

vi.hoisted(() => {
process.env.FOOTBALL_GRID_COINS_ENABLED = 'true';
process.env.FOOTBALL_GRID_POINTS_ENABLED = 'true';
process.env.FOOTBALL_GRID_XP_ENABLED = 'true';
process.env.FOOTBALL_GRID_RISK_HASH_SECRET = 'integration-football-grid-risk-secret-0001';
});

/** Season 3 rank writes inside the settlement: real by default; a test can make them fail with a real SQL error. */
const rankFault = vi.hoisted(() => ({ season: false, seasonId: null as number | null, contest: false, hold: null as null | { matchId: string; reached: () => void; released: Promise<void> } }));
vi.mock('../../src/modules/football-grid/football-grid.rank.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/modules/football-grid/football-grid.rank.js')>();
  const fault = async (tx: unknown) => { await (tx as postgres.Sql)`SELECT 1 / 0`; };
  return {
    ...real,
    gridRatedSeason: async (...args: Parameters<typeof real.gridRatedSeason>) => {
      if (rankFault.season) await fault(args[0]);
      if (rankFault.seasonId !== null) return rankFault.seasonId;
      return real.gridRatedSeason(...args);
    },
    recordGridContestTx: async (...args: Parameters<typeof real.recordGridContestTx>) => {
      const hold = rankFault.hold?.matchId === args[1].matchId ? rankFault.hold : null;
      if (hold) { hold.reached(); await hold.released; }
      if (rankFault.contest) await fault(args[0]);
      return real.recordGridContestTx(...args);
    },
  };
});

const DB_URL = process.env.DATABASE_URL ?? 'postgresql://test:test@localhost:5432/test';
const REQUIRE_DB = process.env.FOOTBALL_GRID_REQUIRE_DB === 'true';
const RELEASE_ID = '00000000-0000-4000-8000-000000990001';
const CORRECTION_RELEASE_ID = '00000000-0000-4000-8000-000000990003';
const CORRECTION_BOARD_ID = '00000000-0000-4000-8000-000000993003';
const BOARD_ID = '00000000-0000-4000-8000-000000993001';
const ENGLAND_BOARD_ID = '00000000-0000-4000-8000-000000993002';
const CORRECTION_ROW_CRITERION_ID = '00000000-0000-4000-8000-000000991201';
const CORRECTION_COLUMN_CRITERION_ID = '00000000-0000-4000-8000-000000991202';
const CORRECTION_OTHER_CRITERION_IDS = [
  '00000000-0000-4000-8000-000000991203',
  '00000000-0000-4000-8000-000000991204',
  '00000000-0000-4000-8000-000000991205',
  '00000000-0000-4000-8000-000000991206',
];
const OUT_OF_BOARD_PLAYER_ID = '00000000-0000-4000-8000-000000992999';
const CRITERION_IDS = Array.from(
  { length: 6 },
  (_, index) => `00000000-0000-4000-8000-${String(991001 + index).padStart(12, '0')}`,
);
const PLAYER_IDS = Array.from(
  { length: 9 },
  (_, index) => `00000000-0000-4000-8000-${String(992001 + index).padStart(12, '0')}`,
);

const LOCALE_ANSWERS = [
  { locale: 'en', name: 'Grid Player 1', input: 'GRID PLAYER 1' },
  { locale: 'ka', name: 'გრიდ მოთამაშე 1', input: 'გრიდ მოთამაშე 1'.toUpperCase() },
  { locale: 'es', name: 'Jugador Álvarez', input: 'Jugador Alvarez' },
  { locale: 'tr', name: 'Oyuncu Yılmaz', input: 'Oyuncu Yilmaz' },
] as const;

let db: postgres.Sql;
let dbAvailable = false;
let setupError: unknown = null;
let footballGridRepo: typeof import('../../src/modules/football-grid/football-grid.repo.js').footballGridRepo;
let footballGridService: typeof import('../../src/modules/football-grid/football-grid.service.js').footballGridService;
let footballGridBotService: typeof import('../../src/modules/football-grid/football-grid-bot.service.js').footballGridBotService;
let footballGridBotGovernorService: typeof import('../../src/modules/football-grid/football-grid-bot-governor.service.js').footballGridBotGovernorService;
let footballGridSettlementService: typeof import('../../src/modules/football-grid/football-grid-settlement.service.js').footballGridSettlementService;
let footballGridAdminService: typeof import('../../src/modules/football-grid/football-grid-admin.service.js').footballGridAdminService;
let footballGridRealtimeService: typeof import('../../src/realtime/services/football-grid-realtime.service.js').footballGridRealtimeService;
let runtimeConfig: typeof import('../../src/core/config.js').config;
let lobbiesRepo: typeof import('../../src/modules/lobbies/lobbies.repo.js').lobbiesRepo;
let rebuildCacheFromDB: typeof import('../../src/realtime/match-cache.js').rebuildCacheFromDB;
let buildFinalResultsPayload: typeof import('../../src/realtime/services/match-final-results.service.js').buildFinalResultsPayload;
const runtimeUserIds: string[] = [];
const runtimeMatchIds: string[] = [];
const runtimeSeriesIds: string[] = [];
const runtimeLobbyIds: string[] = [];
const runtimeGovernorTiers = new Set<string>();

function hasRuntimeDb(context: TestContext): boolean {
  if (dbAvailable) return true;
  context.skip(setupError instanceof Error ? setupError.message : 'local integration database unavailable');
  return false;
}

async function seedImmutableContent(): Promise<void> {
  await db`
    INSERT INTO football_players (id, name, display_name, data_quality_status)
    VALUES (
      ${OUT_OF_BOARD_PLAYER_ID}, 'Grid Outsider',
      ${{ en: 'Grid Outsider', ka: 'გრიდ აუტსაიდერი' }}, 'usable'
    ) ON CONFLICT (id) DO NOTHING
  `;
  for (let index = 0; index < PLAYER_IDS.length; index += 1) {
    await db`
      INSERT INTO football_players (id, name, display_name, data_quality_status)
      VALUES (${PLAYER_IDS[index]}, ${`Grid Player ${index + 1}`}, ${{ en: `Grid Player ${index + 1}`, ka: `გრიდ მოთამაშე ${index + 1}` }}, 'usable')
      ON CONFLICT (id) DO NOTHING
    `;
  }
  await db`
    INSERT INTO football_grid_content_releases (
      id, version, status, relationship_snapshot, alias_version,
      resolver_policy_version, manifest_checksum, approved_by,
      approved_at, published_at
    ) VALUES (
      ${RELEASE_ID}, 990001, 'published', '{}', 1, 1,
      '9999999999999999999999999999999999999999999999999999999999990001',
      'integration-test', now(), now()
    ) ON CONFLICT (id) DO NOTHING
  `;
  await db`
    INSERT INTO football_grid_content_releases (
      id, version, status, relationship_snapshot, alias_version,
      resolver_policy_version, manifest_checksum, approved_by,
      approved_at, published_at
    ) VALUES (
      ${CORRECTION_RELEASE_ID}, 990003, 'published', '{}', 1, 1,
      '9999999999999999999999999999999999999999999999999999999999990003',
      'integration-test', now(), now()
    ) ON CONFLICT (id) DO NOTHING
  `;
  for (let index = 0; index < CRITERION_IDS.length; index += 1) {
    await db`
      INSERT INTO football_grid_criteria (
        id, release_id, criterion_key, family, subtype, label_en,
        label_ka, difficulty, familiarity_score
      ) VALUES (
        ${CRITERION_IDS[index]}, ${RELEASE_ID}, ${`integration-${index + 1}`},
        ${index < 3 ? 'club' : 'country'}, 'integration',
        ${`Criterion ${index + 1}`}, ${`კრიტერიუმი ${index + 1}`}, 'easy', 100
      ) ON CONFLICT (id) DO NOTHING
    `;
  }
  await db`
    INSERT INTO football_grid_criteria (
      id, release_id, criterion_key, family, subtype, label_en,
      label_ka, difficulty, familiarity_score
    ) VALUES
      (
        ${CORRECTION_ROW_CRITERION_ID}, ${CORRECTION_RELEASE_ID}, 'integration-3',
        'club', 'integration-correction', 'Corrected row', 'შესწორებული მწკრივი', 'easy', 100
      ),
      (
        ${CORRECTION_COLUMN_CRITERION_ID}, ${CORRECTION_RELEASE_ID}, 'integration-6',
        'country', 'integration-correction', 'Corrected column', 'შესწორებული სვეტი', 'easy', 100
      )
    ON CONFLICT (id) DO NOTHING
  `;
  for (let index = 0; index < CORRECTION_OTHER_CRITERION_IDS.length; index += 1) {
    await db`
      INSERT INTO football_grid_criteria (
        id, release_id, criterion_key, family, subtype, label_en,
        label_ka, difficulty, familiarity_score
      ) VALUES (
        ${CORRECTION_OTHER_CRITERION_IDS[index]}, ${CORRECTION_RELEASE_ID},
        ${`integration-${[1, 2, 4, 5][index]}`}, ${index < 2 ? 'club' : 'country'},
        'integration-correction', ${`Other criterion ${index}`},
        ${`სხვა კრიტერიუმი ${index}`}, 'easy', 100
      ) ON CONFLICT (id) DO NOTHING
    `;
  }
  await db`
    INSERT INTO football_grid_criterion_memberships (
      release_id, criterion_id, football_player_id, relationship_subtype,
      verified_by, reviewed_at
    ) VALUES
      (
        ${CORRECTION_RELEASE_ID}, ${CORRECTION_ROW_CRITERION_ID}, ${OUT_OF_BOARD_PLAYER_ID},
        'reviewed_correction', 'integration-test', now()
      ),
      (
        ${CORRECTION_RELEASE_ID}, ${CORRECTION_COLUMN_CRITERION_ID}, ${OUT_OF_BOARD_PLAYER_ID},
        'reviewed_correction', 'integration-test', now()
      )
    ON CONFLICT DO NOTHING
  `;
  await db`
    INSERT INTO football_grid_player_aliases (
      release_id, football_player_id, alias, normalized_alias, locale,
      alias_type, acceptance_policy, reviewed_by, reviewed_at
    ) VALUES (
      ${CORRECTION_RELEASE_ID}, ${OUT_OF_BOARD_PLAYER_ID}, 'Definitely Missing 0',
      'definitely missing 0', 'en', 'full_name', 'unique_only', 'integration-test', now()
    ) ON CONFLICT DO NOTHING
  `;
  await db`
    INSERT INTO football_grid_boards (
      id, release_id, version, row_criteria, column_criteria,
      difficulty, familiarity_score, canonical_checksum, approved_by, published_at
    ) VALUES (
      ${BOARD_ID}, ${RELEASE_ID}, 1, ${CRITERION_IDS.slice(0, 3)}, ${CRITERION_IDS.slice(3)},
      'easy', 100,
      '9999999999999999999999999999999999999999999999999999999999993001',
      'integration-test', now()
    ) ON CONFLICT (id) DO NOTHING
  `;
  for (let playerIndex = 0; playerIndex < PLAYER_IDS.length; playerIndex += 1) {
    const playerId = PLAYER_IDS[playerIndex];
    await db`
      INSERT INTO football_grid_player_aliases (
        release_id, football_player_id, alias, normalized_alias, locale,
        alias_type, acceptance_policy, reviewed_by, reviewed_at
      ) VALUES (
        ${RELEASE_ID}, ${playerId}, ${`Grid Player ${playerIndex + 1}`},
        ${`grid player ${playerIndex + 1}`}, 'en', 'full_name', 'exact',
        'integration-test', now()
      ) ON CONFLICT DO NOTHING
    `;
    await db`
      INSERT INTO football_grid_player_aliases (
        release_id, football_player_id, alias, normalized_alias, locale,
        alias_type, acceptance_policy, reviewed_by, reviewed_at
      ) VALUES (
        ${RELEASE_ID}, ${playerId}, ${`გრიდ მოთამაშე ${playerIndex + 1}`},
        ${`გრიდ მოთამაშე ${playerIndex + 1}`}, 'ka', 'georgian', 'exact',
        'integration-test', now()
      ) ON CONFLICT DO NOTHING
    `;
    for (let cellIndex = 0; cellIndex < 9; cellIndex += 1) {
      await db`
        INSERT INTO football_grid_board_answers (
          board_id, release_id, cell_index, football_player_id,
          recognizable_rank, is_sample
        ) VALUES (
          ${BOARD_ID}, ${RELEASE_ID}, ${cellIndex}, ${playerId},
          ${playerIndex + 1}, ${playerIndex < 2}
        ) ON CONFLICT DO NOTHING
      `;
    }
  }
  for (const { locale, name } of LOCALE_ANSWERS) {
    await db`
      INSERT INTO football_grid_player_aliases (
        release_id, football_player_id, alias, normalized_alias, locale,
        alias_type, acceptance_policy, reviewed_by, reviewed_at
      ) VALUES (${RELEASE_ID}, ${PLAYER_IDS[0]}, ${name}, ${normalizeFootballGridAnswer(name)},
        ${locale}, 'full_name', 'exact', 'integration-test', now())
      ON CONFLICT DO NOTHING
    `;
  }
}

async function seedEnglandBoard(): Promise<void> {
  await db`
    INSERT INTO football_grid_boards (
      id, release_id, version, row_criteria, column_criteria, theme,
      difficulty, familiarity_score, canonical_checksum, approved_by, published_at
    ) VALUES (
      ${ENGLAND_BOARD_ID}, ${RELEASE_ID}, 1, ${CRITERION_IDS.slice(0, 3)}, ${CRITERION_IDS.slice(3)}, 'england',
      'easy', 100, '9999999999999999999999999999999999999999999999999999999999993002',
      'integration-test', now()
    ) ON CONFLICT (id) DO NOTHING
  `;
  await db`
    INSERT INTO football_grid_board_answers (board_id, release_id, cell_index, football_player_id, recognizable_rank, is_sample)
    SELECT ${ENGLAND_BOARD_ID}, release_id, cell_index, football_player_id, recognizable_rank, is_sample
      FROM football_grid_board_answers WHERE board_id = ${BOARD_ID}
    ON CONFLICT DO NOTHING
  `;
}

async function createUsers(): Promise<[string, string]> {
  const stamp = `${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
  const rows = await db<{ id: string }[]>`
    INSERT INTO users (nickname, onboarding_complete)
    VALUES (${`grid-a-${stamp}`}, true), (${`grid-b-${stamp}`}, true)
    RETURNING id
  `;
  runtimeUserIds.push(...rows.map((row) => row.id));
  return [rows[0].id, rows[1].id];
}

async function createReadyTurn(
  origin: 'random' | 'private',
  seriesId?: string,
  existingPlayers?: [string, string],
  lobbyId?: string,
  seriesFormat: 'single' | 'bo3' = 'single',
  theme?: string,
): Promise<{
  matchId: string;
  playerA: string;
  playerB: string;
  stateVersion: number;
}> {
  const [playerA, playerB] = existingPlayers ?? await createUsers();
  const pairingToken = randomUUID();
  await footballGridRepo.createPairing({
    pairingToken,
    searchAId: randomUUID(),
    searchBId: randomUUID(),
    userAId: playerA,
    userBId: playerB,
    opponentType: 'human',
  });
  let state = (await footballGridService.createMatch({
    seriesFormat,
    theme,
    pairingToken,
    lobbyId,
    origin,
    seriesId,
    players: [
      { userId: playerA, seat: 1 },
      { userId: playerB, seat: 2 },
    ],
    openerUserId: playerA,
  })).state;
  runtimeMatchIds.push(state.matchId);
  await Promise.all([
    footballGridRepo.recordRewardRiskObservation({
      matchId: state.matchId,
      userId: playerA,
      deviceHash: `device:${playerA}`,
      networkHash: `network:${playerA}`,
      source: 'integration-test',
    }),
    footballGridRepo.recordRewardRiskObservation({
      matchId: state.matchId,
      userId: playerB,
      deviceHash: `device:${playerB}`,
      networkHash: `network:${playerB}`,
      source: 'integration-test',
    }),
  ]);
  state = await footballGridService.acknowledgeHandoff({
    matchId: state.matchId,
    userId: playerA,
    expectedStateVersion: state.stateVersion,
  });
  state = await footballGridService.acknowledgeHandoff({
    matchId: state.matchId,
    userId: playerB,
    expectedStateVersion: state.stateVersion,
  });
  state = await footballGridService.markReady({
    matchId: state.matchId,
    userId: playerA,
    commandId: randomUUID(),
    expectedStateVersion: state.stateVersion,
  });
  state = await footballGridService.markReady({
    matchId: state.matchId,
    userId: playerB,
    commandId: randomUUID(),
    expectedStateVersion: state.stateVersion,
  });
  const readyRows = await db<Array<{ ready_command_id: string | null }>>`
    SELECT ready_command_id FROM football_grid_participants
     WHERE match_id = ${state.matchId} ORDER BY seat
  `;
  expect(readyRows).toHaveLength(2);
  expect(readyRows.every((row) => row.ready_command_id !== null)).toBe(true);
  await db`UPDATE football_grid_matches SET phase_deadline_at = now() - interval '1 second' WHERE match_id = ${state.matchId}`;
  state = (await footballGridService.handlePhaseDeadline(state.matchId, state.stateVersion, true)).state;
  return { matchId: state.matchId, playerA, playerB, stateVersion: state.stateVersion };
}

async function seedBotGovernorTier(input: {
  tier: string;
  adjustment?: number;
  scoreEma?: number | null;
  observationCount?: number;
  observationsAtAdjustment?: number;
  adjustmentUpdatedAt?: Date | null;
}): Promise<void> {
  runtimeGovernorTiers.add(input.tier);
  await db`
    INSERT INTO football_grid_bot_governor_state (
      bot_model_version, bot_config_version, bot_tier, strength_adjustment,
      score_ema, observation_count, observations_at_adjustment,
      adjustment_updated_at
    ) VALUES (
      2, 1, ${input.tier}, ${input.adjustment ?? 0},
      ${input.scoreEma ?? null}, ${input.observationCount ?? 0},
      ${input.observationsAtAdjustment ?? 0}, ${input.adjustmentUpdatedAt ?? null}
    )
    ON CONFLICT (bot_model_version, bot_config_version, bot_tier)
    DO UPDATE SET
      strength_adjustment = EXCLUDED.strength_adjustment,
      score_ema = EXCLUDED.score_ema,
      observation_count = EXCLUDED.observation_count,
      observations_at_adjustment = EXCLUDED.observations_at_adjustment,
      adjustment_updated_at = EXCLUDED.adjustment_updated_at,
      updated_at = now()
  `;
}

async function createV2BotMatch(tier: string, opener: 'human' | 'bot' = 'bot'): Promise<{
  matchId: string;
  humanUserId: string;
  botUserId: string;
  stateVersion: number;
}> {
  const [humanUserId, botUserId] = await createUsers();
  const pairingToken = randomUUID();
  await footballGridRepo.createPairing({
    pairingToken,
    searchAId: randomUUID(),
    userAId: humanUserId,
    userBId: botUserId,
    opponentType: 'bot',
  });
  const state = (await footballGridService.createMatch({
      seriesFormat: 'single',
    pairingToken,
    origin: 'random',
    players: [
      { userId: humanUserId, seat: 1 },
      { userId: botUserId, seat: 2, isBot: true },
    ],
    openerUserId: opener === 'bot' ? botUserId : humanUserId,
    botReservationFence: 1,
    botRp: 1_500,
    botTier: tier,
    botModelVersion: 2,
    botConfigVersion: 1,
    botRngSeed: 123_456,
  })).state;
  runtimeMatchIds.push(state.matchId);
  return { matchId: state.matchId, humanUserId, botUserId, stateVersion: state.stateVersion };
}

async function forceCompetitiveBotWin(match: {
  matchId: string;
  botUserId: string;
}): Promise<void> {
  const rows = await db<Array<{ state_version: number; reward_schedule_version: number }>>`
    SELECT state_version, reward_schedule_version
      FROM football_grid_matches WHERE match_id = ${match.matchId}
  `;
  const terminalVersion = rows[0].state_version + 1;
  await db`
    UPDATE football_grid_matches
       SET status = 'completed', phase = 'terminal', winner_user_id = ${match.botUserId},
           current_player_user_id = null, completion_reason = 'line',
           state_version = ${terminalVersion}, ended_at = now(), updated_at = now()
     WHERE match_id = ${match.matchId}
  `;
  await db`
    UPDATE matches
       SET status = 'completed', winner_user_id = ${match.botUserId}, ended_at = now(), updated_at = now()
     WHERE id = ${match.matchId}
  `;
  await db`
    INSERT INTO football_grid_settlement_outbox (
      match_id, terminal_state_version, reward_schedule_version, payload
    ) VALUES (
      ${match.matchId}, ${terminalVersion}, ${rows[0].reward_schedule_version},
      ${{ winnerUserId: match.botUserId, reason: 'line' }}
    ) ON CONFLICT (match_id, terminal_state_version) DO NOTHING
  `;
}

async function playWinningLine(
  origin: 'random' | 'private',
  seriesId?: string,
  existingPlayers?: [string, string],
  lobbyId?: string,
  seriesFormat: 'single' | 'bo3' = 'single',
) {
  const runtime = await createReadyTurn(origin, seriesId, existingPlayers, lobbyId, seriesFormat);
  let version = runtime.stateVersion;
  let firstCommandId = '';
  for (let index = 0; index < 3; index += 1) {
    const commandId = randomUUID();
    if (index === 0) firstCommandId = commandId;
    const answer = await footballGridService.submitAnswer({
      matchId: runtime.matchId,
      userId: runtime.playerA,
      commandId,
      expectedStateVersion: version,
      cellIndex: index,
      text: index === 1 ? 'გრიდ მოთამაშე 2' : `Grid Player ${index + 1}`,
      locale: index === 1 ? 'ka' : 'en',
    });
    expect(answer.outcome).toBe('correct');
    expect(answer).not.toHaveProperty('diagnostics');
    expect(answer).not.toHaveProperty('resolutionDiagnostics');
    const [acceptedAudit] = await db`SELECT resolution_diagnostics FROM football_grid_attempts WHERE id=${answer.attemptId!}`;
    expect(acceptedAudit.resolution_diagnostics).toMatchObject({ version: 1, reason: 'accepted', method: 'exact' });
    version = answer.state.stateVersion;
    if (index === 0) {
      const duplicate = await footballGridService.submitAnswer({
        matchId: runtime.matchId,
        userId: runtime.playerA,
        commandId: firstCommandId,
        expectedStateVersion: runtime.stateVersion,
        cellIndex: 0,
        text: 'Grid Player 1',
        locale: 'en',
      });
      expect(duplicate.duplicate).toBe(true);
      expect(duplicate.outcome).toBe('correct');
    }
    if (index < 2) {
      const wrong = await footballGridService.submitAnswer({
        matchId: runtime.matchId,
        userId: runtime.playerB,
        commandId: randomUUID(),
        expectedStateVersion: version,
        cellIndex: 8 - index,
        text: `Definitely Missing ${index}`,
        locale: 'en',
      });
      expect(wrong.outcome).toBe('wrong');
      version = wrong.state.stateVersion;
      expect(wrong.attemptId).toBeTruthy();
      expect(wrong).not.toHaveProperty('diagnostics');
      const [rejectedAudit] = await db`SELECT resolution_diagnostics FROM football_grid_attempts WHERE id=${wrong.attemptId!}`;
      expect(rejectedAudit.resolution_diagnostics).toMatchObject({ reason: 'no_matching_alias', candidateCount: 0 });
      if (index === 0) {
        const reportId = await footballGridService.reportMissingAnswer(wrong.attemptId!, runtime.playerB);
        expect(reportId).toMatch(/^[0-9a-f-]{36}$/);
      }
    }
  }
  const state = await footballGridService.getState(runtime.matchId, runtime.playerA);
  expect(state.phase).toBe('terminal');
  expect(state.winnerUserId).toBe(runtime.playerA);
  expect(state.claims.map((claim) => claim.cellIndex)).toEqual([0, 1, 2]);
  await db`UPDATE football_grid_matches SET created_at = now() - interval '60 seconds' WHERE match_id = ${runtime.matchId}`;
  return { ...runtime, state };
}

beforeAll(async () => {
  let connected = false;
  try {
    db = postgres(DB_URL, { max: 4, connect_timeout: 5 });
    await db`SELECT 1`;
    connected = true;
    const tables = await db<{ found: boolean }[]>`
      SELECT to_regclass('public.football_grid_matches') IS NOT NULL AS found
    `;
    if (!tables[0]?.found) throw new Error('football grid migration is not installed');
    await seedImmutableContent();
    ({ footballGridRepo } = await import('../../src/modules/football-grid/football-grid.repo.js'));
    ({ footballGridService } = await import('../../src/modules/football-grid/football-grid.service.js'));
    ({ footballGridBotService } = await import('../../src/modules/football-grid/football-grid-bot.service.js'));
    ({ footballGridBotGovernorService } = await import('../../src/modules/football-grid/football-grid-bot-governor.service.js'));
    ({ footballGridSettlementService } = await import('../../src/modules/football-grid/football-grid-settlement.service.js'));
    ({ footballGridAdminService } = await import('../../src/modules/football-grid/football-grid-admin.service.js'));
    ({ footballGridRealtimeService } = await import('../../src/realtime/services/football-grid-realtime.service.js'));
    ({ config: runtimeConfig } = await import('../../src/core/config.js'));
    ({ lobbiesRepo } = await import('../../src/modules/lobbies/lobbies.repo.js'));
    ({ rebuildCacheFromDB } = await import('../../src/realtime/match-cache.js'));
    ({ buildFinalResultsPayload } = await import('../../src/realtime/services/match-final-results.service.js'));
    dbAvailable = true;
  } catch (error) {
    setupError = error;
    // Only an unavailable optional local database may skip. Once connected,
    // missing migrations, schema defects, seed failures, or import failures are
    // real regressions and must fail in every environment. The repository's
    // default CI has no database, so only the explicit opt-in requires one.
    if (REQUIRE_DB || connected) throw error;
    console.warn(`\nSkipping Football Grid runtime integration: ${error instanceof Error ? error.message : String(error)}\n`);
  }
});

afterEach(async () => {
  if (!dbAvailable || runtimeUserIds.length === 0) return;
  await db`DELETE FROM football_grid_pairings WHERE user_a_id = ANY(${runtimeUserIds}::uuid[]) OR user_b_id = ANY(${runtimeUserIds}::uuid[])`;
  await db`DELETE FROM football_grid_missing_answer_reports WHERE reporting_user_id = ANY(${runtimeUserIds}::uuid[])`;
  if (runtimeMatchIds.length > 0) {
    await db`
      DELETE FROM football_grid_coin_event_audit a
       USING football_grid_coin_events e
       WHERE a.coin_event_id = e.id AND e.match_id = ANY(${runtimeMatchIds}::uuid[])
    `;
    await db`
      DELETE FROM football_grid_point_event_audit a
       USING football_grid_point_events e
       WHERE a.point_event_id = e.id AND e.match_id = ANY(${runtimeMatchIds}::uuid[])
    `;
    // Series rows are created by createMatch itself now; collect them so the
    // winner FK does not block the user cleanup below.
    const linkedSeries = await db<Array<{ series_id: string }>>`
      SELECT DISTINCT series_id FROM football_grid_matches
       WHERE match_id = ANY(${runtimeMatchIds}::uuid[]) AND series_id IS NOT NULL
    `;
    for (const row of linkedSeries) if (!runtimeSeriesIds.includes(row.series_id)) runtimeSeriesIds.push(row.series_id);
    await db`DELETE FROM matches WHERE id = ANY(${runtimeMatchIds}::uuid[])`;
  }
  if (runtimeSeriesIds.length > 0) {
    await db`DELETE FROM football_grid_series WHERE id = ANY(${runtimeSeriesIds}::uuid[])`;
  }
  if (runtimeLobbyIds.length > 0) {
    await db`DELETE FROM lobbies WHERE id = ANY(${runtimeLobbyIds}::uuid[])`;
  }
  await db`
    DELETE FROM audit_logs
     WHERE user_id = ANY(${runtimeUserIds}::uuid[])
       AND entity_type IN ('football_grid_board', 'football_grid_release')
  `;
  await db`DELETE FROM users WHERE id = ANY(${runtimeUserIds}::uuid[])`;
  if (runtimeGovernorTiers.size > 0) {
    await db`
      DELETE FROM football_grid_bot_governor_state
       WHERE bot_model_version = 2 AND bot_config_version = 1
         AND bot_tier = ANY(${[...runtimeGovernorTiers]}::text[])
    `;
  }
  // Published content is append-only. Retire the report-only fixture instead
  // of leaving its single corrected cell selectable by later match fixtures.
  await db`UPDATE football_grid_content_releases SET status = 'retired'
            WHERE id = ${CORRECTION_RELEASE_ID} AND status = 'published'
              AND EXISTS (SELECT 1 FROM football_grid_boards WHERE id = ${CORRECTION_BOARD_ID})`;
  runtimeMatchIds.length = 0;
  runtimeSeriesIds.length = 0;
  runtimeLobbyIds.length = 0;
  runtimeUserIds.length = 0;
  runtimeGovernorTiers.clear();
});

afterAll(async () => {
  if (db) await db.end();
});

describe('Football Grid authoritative runtime + settlement', { timeout: 15_000 }, () => {
  it('rejects activation when a verified source is retired before activation commits', async (context) => {
    if (!hasRuntimeDb(context)) return;
    const { activateWithPinnedSources } = await import('../../scripts/football-grid-content.js');
    const version = 800_000_000 + Math.floor(Math.random() * 100_000_000);
    const rows = await db<Array<{id: string; version: number; manifest_checksum: string}>>`
      INSERT INTO football_grid_content_releases (version, status, relationship_snapshot, alias_version,
        resolver_policy_version, manifest_checksum, approved_by, approved_at, published_at)
      VALUES (${version}, 'published', '{}', 1, 1, ${randomUUID().replaceAll('-', '').repeat(2)}, 'integration-test', now(), now()),
             (${version + 1}, 'feasibility', '{}', 1, 1, ${randomUUID().replaceAll('-', '').repeat(2)}, 'integration-test', now(), null)
      RETURNING id, version, manifest_checksum`;
    const source = rows.find(r => r.version === version)!;
    const candidate = rows.find(r => r.version === version + 1)!;
    await db`UPDATE football_grid_content_releases SET status = 'retired' WHERE id = ${source.id}`;
    await expect(activateWithPinnedSources(candidate.version, candidate.manifest_checksum, [source])).rejects.toThrow('Verified source changed');
    const [unchanged] = await db`SELECT status FROM football_grid_content_releases WHERE id = ${candidate.id}`;
    expect(unchanged.status).toBe('feasibility');
    const [liveSource] = await db<Array<{id: string; version: number; manifest_checksum: string}>>`
      SELECT id, version, manifest_checksum FROM football_grid_content_releases WHERE id = ${RELEASE_ID}`;
    await expect(activateWithPinnedSources(candidate.version, candidate.manifest_checksum, [{ ...liveSource, manifest_checksum: 'wrong' }])).rejects.toThrow('Verified source changed');
    await activateWithPinnedSources(candidate.version, candidate.manifest_checksum, [liveSource]);
    const [activated] = await db`SELECT status FROM football_grid_content_releases WHERE id = ${candidate.id}`;
    expect(activated.status).toBe('published');
  });

  for (const [uiLocale, aliasLocale] of [['en', 'ka'], ['ka', 'es']] as const) {
    const text = LOCALE_ANSWERS.find(({ locale }) => locale === aliasLocale)!.input;
    it(`accepts ${aliasLocale} aliases in the ${uiLocale} interface and persists that locale`, async (context) => {
      if (!hasRuntimeDb(context)) return;
      const runtime = await createReadyTurn('random');
      const answer = await footballGridService.submitAnswer({
        matchId: runtime.matchId, userId: runtime.playerA, commandId: randomUUID(),
        expectedStateVersion: runtime.stateVersion, cellIndex: 0, text, locale: uiLocale,
      });
      expect(answer).toMatchObject({ outcome: 'correct', resolvedPlayerId: PLAYER_IDS[0] });
      expect(answer.state.claims).toEqual((await footballGridRepo.loadState(runtime.matchId))?.claims);
      const [saved] = await db`
        SELECT i.locale AS inbox_locale, a.locale AS attempt_locale, c.submitted_locale
        FROM football_grid_attempts a
        JOIN football_grid_command_inbox i ON i.id = a.inbox_id
        JOIN football_grid_claims c ON c.match_id = a.match_id AND c.cell_index = a.cell_index
        WHERE a.id = ${answer.attemptId!}
      `;
      expect(saved).toEqual({ inbox_locale: uiLocale, attempt_locale: uiLocale, submitted_locale: uiLocale });
    });
  }

  it('folds concurrent same-tier settlements once each and ignores replays', async (context) => {
    if (!hasRuntimeDb(context)) return;
    await seedBotGovernorTier({ tier: 'Captain' });
    const first = await createV2BotMatch('Captain');
    const second = await createV2BotMatch('Captain');
    await Promise.all([forceCompetitiveBotWin(first), forceCompetitiveBotWin(second)]);

    await Promise.all([
      footballGridSettlementService.settleMatch(first.matchId),
      footballGridSettlementService.settleMatch(second.matchId),
    ]);
    const beforeGovernor = await db<Array<{ count: number }>>`
      SELECT count(*)::int AS count
        FROM football_grid_bot_governor_observations
       WHERE match_id IN (${first.matchId}, ${second.matchId})
    `;
    expect(beforeGovernor[0].count).toBe(0);
    await Promise.all([
      footballGridBotGovernorService.observeCompletedMatch(first.matchId),
      footballGridBotGovernorService.observeCompletedMatch(second.matchId),
    ]);
    await Promise.all([
      footballGridBotGovernorService.observeCompletedMatch(first.matchId),
      footballGridBotGovernorService.observeCompletedMatch(second.matchId),
    ]);

    const governor = await db<Array<{
      observation_count: number;
      score_ema: string;
      strength_adjustment: string;
    }>>`
      SELECT observation_count, score_ema, strength_adjustment
        FROM football_grid_bot_governor_state
       WHERE bot_model_version = 2 AND bot_config_version = 1 AND bot_tier = 'Captain'
    `;
    const observations = await db<Array<{ count: number }>>`
      SELECT count(*)::int AS count
        FROM football_grid_bot_governor_observations
       WHERE match_id IN (${first.matchId}, ${second.matchId})
    `;
    expect(governor[0].observation_count).toBe(2);
    expect(Number(governor[0].score_ema)).toBe(1);
    expect(Number(governor[0].strength_adjustment)).toBe(0);
    expect(observations[0].count).toBe(2);
  });

  it('persists lifecycle, bilingual answers, idempotent commands, claims, reports, and random rewards', async (context) => {
    if (!hasRuntimeDb(context)) return;
    const match = await playWinningLine('random');
    const rewards = await footballGridSettlementService.settleMatch(match.matchId);
    expect(rewards.get(match.playerA)).toMatchObject({ xp: 70, coins: 700, tp: 50, eligibilityReason: 'eligible' });
    expect(rewards.get(match.playerB)).toMatchObject({ xp: 50, coins: 250, tp: 10, eligibilityReason: 'eligible' });
    const before = await db<{ coins: number }[]>`SELECT coins FROM users WHERE id = ${match.playerA}`;
    const replayed = await footballGridSettlementService.settleMatch(match.matchId);
    const after = await db<{ coins: number }[]>`SELECT coins FROM users WHERE id = ${match.playerA}`;
    expect(replayed.get(match.playerA)?.coins).toBe(700);
    expect(replayed.get(match.playerA)?.tp).toBe(50);
    expect(after[0].coins).toBe(before[0].coins);
    const base = await db<{ game_variant: string; status: string; winner_user_id: string; settled: boolean }[]>`
      SELECT game_variant, status, winner_user_id,
             state_payload @> '{"footballGridRewardsSettled":true}'::jsonb AS settled
        FROM matches WHERE id = ${match.matchId}
    `;
    expect(base[0]).toMatchObject({
      game_variant: 'football_grid',
      status: 'completed',
      winner_user_id: match.playerA,
      settled: true,
    });
    expect(await rebuildCacheFromDB(match.matchId)).toBeNull();
    expect(await buildFinalResultsPayload(match.matchId, 1)).toBeNull();
  });

  describe('a Season 3 rank write that fails', () => {
    afterEach(() => { rankFault.season = false; rankFault.seasonId = null; rankFault.contest = false; rankFault.hold = null; });
    const settledState = async (matchId: string) => (await db<{ settled: boolean; outbox: string }[]>`
      SELECT m.state_payload @> '{"footballGridRewardsSettled":true}'::jsonb AS settled, o.status AS outbox
        FROM matches m JOIN football_grid_settlement_outbox o ON o.match_id = m.id WHERE m.id = ${matchId}`)[0];

    it('a failed season lookup pays nothing and leaves the settlement to the outbox, which then settles the series rated, once', async (context) => {
      if (!hasRuntimeDb(context)) return;
      const [season] = await db<{ id: number }[]>`INSERT INTO seasons (number, status, ends_at) VALUES (${900_000 + Math.floor(Math.random() * 90_000)}, 'closed', now()) RETURNING id`;
      const match = await playWinningLine('random');
      const [{ contest: contestId }] = await db<{ contest: string }[]>`SELECT COALESCE(series_id, match_id) AS contest FROM football_grid_matches WHERE match_id = ${match.matchId}`;
      const wallets = () => db<{ id: string; coins: number; xp: number }[]>`
        SELECT id, coins::int AS coins, total_xp::int AS xp FROM users WHERE id IN (${match.playerA}, ${match.playerB}) ORDER BY id`;
      const outcomes = () => db`SELECT 1 FROM rated_outcomes WHERE source = 'grid' AND match_id = ${contestId}`;
      try {
        const before = await wallets();
        rankFault.season = true;
        expect((await footballGridSettlementService.settleMatch(match.matchId)).size).toBe(0);
        expect(await wallets()).toEqual(before);
        expect(await db`SELECT 1 FROM football_grid_point_events WHERE match_id = ${match.matchId}`).toHaveLength(0);
        const [outbox] = await db<{ status: string; retried: boolean }[]>`
          SELECT status, next_retry_at IS NOT NULL AS retried FROM football_grid_settlement_outbox WHERE match_id = ${match.matchId}`;
        expect(outbox).toEqual({ status: 'failed', retried: true });

        rankFault.season = false;
        rankFault.seasonId = season.id;
        const rewards = await footballGridSettlementService.settleMatch(match.matchId);
        expect(rewards.get(match.playerA)).toMatchObject({ xp: 70, tp: 50, coinEligibilityReason: 'ranked_layer_pays' });
        expect(rewards.get(match.playerB)).toMatchObject({ xp: 50, tp: 10, coinEligibilityReason: 'ranked_layer_pays' });
        expect(await settledState(match.matchId)).toEqual({ settled: true, outbox: 'completed' });
        expect(await outcomes()).toHaveLength(1);
        const paid = await wallets();
        // Grid's own coins are not paid on top of the ranked ones.
        expect(paid.map((x) => x.coins)).toEqual(before.map((x) => x.coins));
        await footballGridSettlementService.settleMatch(match.matchId);
        expect(await wallets()).toEqual(paid);
        expect(await outcomes()).toHaveLength(1);
      } finally {
        await db`DELETE FROM rated_outcomes WHERE source = 'grid' AND match_id = ${contestId}`;
        await db`DELETE FROM rated_admissions WHERE source = 'grid' AND match_id = ${contestId}`;
        await db`DELETE FROM seasons WHERE id = ${season.id}`;
      }
    });

    it('a failed rated-contest write still commits the settlement (XP and TP paid, outbox done)', async (context) => {
      if (!hasRuntimeDb(context)) return;
      const match = await playWinningLine('random');
      rankFault.seasonId = 2_147_000_000;
      rankFault.contest = true;
      const before = await db<{ xp: number }[]>`SELECT total_xp::int AS xp FROM users WHERE id = ${match.playerA}`;
      const rewards = await footballGridSettlementService.settleMatch(match.matchId);
      expect(rewards.get(match.playerA)).toMatchObject({ xp: 70, tp: 50, coinEligibilityReason: 'ranked_layer_pays' });
      expect(rewards.get(match.playerB)).toMatchObject({ xp: 50, tp: 10 });
      expect(await settledState(match.matchId)).toEqual({ settled: true, outbox: 'completed' });
      const after = await db<{ xp: number }[]>`SELECT total_xp::int AS xp FROM users WHERE id = ${match.playerA}`;
      expect(after[0].xp).toBeGreaterThan(before[0].xp);
      expect(await db`SELECT 1 FROM rated_admissions WHERE source = 'grid' AND season_id = ${rankFault.seasonId}`).toHaveLength(0);
    });

    it('a worker that had picked a parked contest leaves it alone once another worker has tried and postponed it', async (context) => {
      if (!hasRuntimeDb(context)) return;
      const [season] = await db<{ id: number }[]>`INSERT INTO seasons (number, status, ends_at) VALUES (${900_000 + Math.floor(Math.random() * 90_000)}, 'closed', now()) RETURNING id`;
      const [first, second] = [await playWinningLine('random'), await playWinningLine('random')];
      const contestOf = async (matchId: string) => (await db<{ contest: string }[]>`SELECT COALESCE(series_id, match_id) AS contest FROM football_grid_matches WHERE match_id = ${matchId}`)[0].contest;
      const [firstContest, secondContest] = [await contestOf(first.matchId), await contestOf(second.matchId)];
      const outcomes = (contestId: string) => db`SELECT 1 FROM rated_outcomes WHERE source = 'grid' AND match_id = ${contestId}`;
      const outbox = async (matchId: string) => (await db<{ parked: boolean; waiting: boolean; attempts: number; retry: string }[]>`
        SELECT payload ? 'rankContest' AS parked, next_retry_at > now() AS waiting, attempt_count AS attempts, next_retry_at::text AS retry
          FROM football_grid_settlement_outbox WHERE match_id = ${matchId}`)[0];
      let release = (): void => undefined;
      const released = new Promise<void>((resolve) => { release = resolve; });
      let late: Promise<void> | undefined;
      try {
        rankFault.seasonId = season.id;
        rankFault.contest = true;
        for (const [match, age] of [[first, '2 seconds'], [second, '1 second']] as const) {
          await footballGridSettlementService.settleMatch(match.matchId);
          await db`UPDATE football_grid_settlement_outbox SET next_retry_at = now() - ${age}::interval WHERE match_id = ${match.matchId}`;
        }
        const { attempts } = await outbox(second.matchId);

        // The late worker has picked both and is still busy with the first one.
        const busy = new Promise<void>((resolve) => { rankFault.hold = { matchId: first.matchId, reached: resolve, released }; });
        late = footballGridSettlementService.writeParkedContests();
        await busy;
        // Another worker passes over the first, and tries and postpones the second.
        await footballGridSettlementService.writeParkedContests();
        const postponed = await outbox(second.matchId);
        expect(postponed).toMatchObject({ parked: true, waiting: true, attempts: attempts + 1 });

        // The late worker could write both now; the second is not due again yet.
        rankFault.contest = false;
        release();
        await late;
        expect(await outcomes(firstContest)).toHaveLength(1);
        expect(await outbox(second.matchId)).toEqual(postponed);
        expect(await outcomes(secondContest)).toHaveLength(0);
      } finally {
        release();
        await late;
        await db`DELETE FROM rated_outcomes WHERE source = 'grid' AND match_id IN (${firstContest}, ${secondContest})`;
        await db`DELETE FROM rated_admissions WHERE source = 'grid' AND match_id IN (${firstContest}, ${secondContest})`;
        await db`DELETE FROM seasons WHERE id = ${season.id}`;
      }
    });

    it('the contest it could not write is kept and written later, once, with the settlement\'s own facts', async (context) => {
      if (!hasRuntimeDb(context)) return;
      const [season] = await db<{ id: number }[]>`INSERT INTO seasons (number, status, ends_at) VALUES (${900_000 + Math.floor(Math.random() * 90_000)}, 'closed', now()) RETURNING id`;
      const match = await playWinningLine('random');
      const [{ contest: contestId }] = await db<{ contest: string }[]>`SELECT COALESCE(series_id, match_id) AS contest FROM football_grid_matches WHERE match_id = ${match.matchId}`;
      const parked = async () => (await db<{ parked: boolean; waiting: boolean; status: string }[]>`
        SELECT payload ? 'rankContest' AS parked, next_retry_at > now() AS waiting, status FROM football_grid_settlement_outbox WHERE match_id = ${match.matchId}`)[0];
      const due = () => db`UPDATE football_grid_settlement_outbox SET next_retry_at = now() - interval '1 second' WHERE match_id = ${match.matchId}`;
      const outcomes = () => db<{ outcome: { sides: Array<Record<string, unknown>> } }[]>`SELECT outcome FROM rated_outcomes WHERE source = 'grid' AND match_id = ${contestId}`;
      try {
        rankFault.seasonId = season.id;
        rankFault.contest = true;
        // Both players' rewards are held for a check, which leaves held points events.
        await db`INSERT INTO football_grid_reward_risk_decisions (match_id, user_id, evaluator_version, decision, reason, signals, source)
          VALUES (${match.matchId}, ${match.playerA}, 1, 'held', 'linked_device', '{}', 'test'), (${match.matchId}, ${match.playerB}, 1, 'held', 'linked_device', '{}', 'test')`;
        await footballGridSettlementService.settleMatch(match.matchId);
        expect(await parked()).toEqual({ parked: true, waiting: true, status: 'completed' });

        // Still failing: it stays, and waits longer.
        await due();
        await footballGridSettlementService.writeParkedContests();
        expect(await parked()).toEqual({ parked: true, waiting: true, status: 'completed' });
        expect(await outcomes()).toHaveLength(0);

        // An admin decides both holds before the contest exists.
        const events = await db<{ id: string; user_id: string }[]>`SELECT id, user_id FROM football_grid_point_events WHERE match_id = ${match.matchId}`;
        const eventOf = (userId: string) => events.find((e) => e.user_id === userId)!.id;
        await footballGridAdminService.releaseHeldPoints(eventOf(match.playerA), match.playerA, 'cleared');
        await footballGridAdminService.reversePoints(eventOf(match.playerB), match.playerA, 'refused');

        rankFault.contest = false;
        await due();
        await Promise.all([footballGridSettlementService.writeParkedContests(), footballGridSettlementService.writeParkedContests()]);
        expect((await parked()).parked).toBe(false);
        const [row, ...more] = await outcomes();
        expect(more).toHaveLength(0);
        const side = (userId: string) => row.outcome.sides.find((x) => x.userId === userId)!;
        expect(side(match.playerA)).toMatchObject({ result: 'win', forfeit: false, scored: true });
        expect(side(match.playerA)).not.toHaveProperty('hold');
        expect(side(match.playerB)).toMatchObject({ result: 'loss', withhold: true });
        await footballGridSettlementService.settleMatch(match.matchId);
        expect(await outcomes()).toHaveLength(1);
      } finally {
        await db`DELETE FROM rated_outcomes WHERE source = 'grid' AND match_id = ${contestId}`;
        await db`DELETE FROM rated_admissions WHERE source = 'grid' AND match_id = ${contestId}`;
        await db`DELETE FROM seasons WHERE id = ${season.id}`;
      }
    });
  });

  it('does not count the settling match as a prior same-network pairing', async (context) => {
    if (!hasRuntimeDb(context)) return;
    const players = await createUsers();
    const first = await playWinningLine('random', undefined, players);
    await db`
      UPDATE football_grid_reward_risk_observations
         SET network_hash = 'shared-network'
       WHERE match_id = ${first.matchId}
    `;
    const firstRewards = await footballGridSettlementService.settleMatch(first.matchId);
    expect(firstRewards.get(first.playerA)).toMatchObject({ coins: 700, tp: 50, eligibilityReason: 'eligible' });
    expect(firstRewards.get(first.playerB)).toMatchObject({ coins: 250, tp: 10, eligibilityReason: 'eligible' });

    const repeat = await playWinningLine('random', undefined, players);
    await db`
      UPDATE football_grid_reward_risk_observations
         SET network_hash = 'shared-network'
       WHERE match_id = ${repeat.matchId}
    `;
    const repeatRewards = await footballGridSettlementService.settleMatch(repeat.matchId);
    expect(repeatRewards.get(repeat.playerA)).toMatchObject({
      coins: 0,
      tp: 0,
      eligibilityReason: 'risk_hold:linked_network_repeat',
    });
    expect(repeatRewards.get(repeat.playerB)).toMatchObject({
      coins: 0,
      tp: 0,
      eligibilityReason: 'risk_hold:linked_network_repeat',
    });
  });

  it('awards XP but no coins for a private friend match', async (context) => {
    if (!hasRuntimeDb(context)) return;
    const match = await playWinningLine('private');
    const rewards = await footballGridSettlementService.settleMatch(match.matchId);
    expect(rewards.get(match.playerA)).toMatchObject({
      xp: 70,
      coins: 0,
      tp: 0,
      coinEligibilityReason: 'friend_match_no_coins',
      tpEligibilityReason: 'friend_match_no_points',
    });
    expect(rewards.get(match.playerB)).toMatchObject({
      xp: 50,
      coins: 0,
      tp: 0,
      coinEligibilityReason: 'friend_match_no_coins',
      tpEligibilityReason: 'friend_match_no_points',
    });
  });

  it('counts TP-only matches toward the reward-velocity risk hold', async (context) => {
    if (!hasRuntimeDb(context)) return;
    const [anchor] = await createUsers();
    runtimeConfig.FOOTBALL_GRID_COINS_ENABLED = false;
    try {
      for (let index = 0; index < 4; index += 1) {
        const [, opponent] = await createUsers();
        const prior = await playWinningLine('random', undefined, [anchor, opponent]);
        expect((await footballGridSettlementService.settleMatch(prior.matchId)).get(anchor)).toMatchObject({
          tp: 50,
          coinEligibilityReason: 'coins_disabled',
          tpEligibilityReason: 'eligible',
        });
      }
      const [, finalOpponent] = await createUsers();
      const heldMatch = await playWinningLine('random', undefined, [anchor, finalOpponent]);
      expect((await footballGridSettlementService.settleMatch(heldMatch.matchId)).get(anchor)).toMatchObject({
        coins: 0,
        tp: 0,
        coinEligibilityReason: 'coins_disabled',
        tpEligibilityReason: 'risk_hold:reward_velocity',
      });
      const [held] = await db<Array<{ status: string }>>`
        SELECT status FROM football_grid_point_events
         WHERE match_id = ${heldMatch.matchId} AND user_id = ${anchor}
      `;
      expect(held.status).toBe('held');
    } finally {
      runtimeConfig.FOOTBALL_GRID_COINS_ENABLED = true;
    }
  });

  it('replays a no-contest TP verdict without changing its reason', async (context) => {
    if (!hasRuntimeDb(context)) return;
    const [playerA, playerB] = await createUsers();
    const pairingToken = randomUUID();
    await footballGridRepo.createPairing({
      pairingToken,
      searchAId: randomUUID(),
      searchBId: randomUUID(),
      userAId: playerA,
      userBId: playerB,
      opponentType: 'human',
    });
    const state = (await footballGridService.createMatch({
      seriesFormat: 'single',
      pairingToken,
      origin: 'random',
      players: [{ userId: playerA, seat: 1 }, { userId: playerB, seat: 2 }],
      openerUserId: playerA,
    })).state;
    runtimeMatchIds.push(state.matchId);
    await db`
      UPDATE football_grid_matches
         SET phase_deadline_at = now() - interval '1 second'
       WHERE match_id = ${state.matchId}
    `;
    await footballGridService.acknowledgeHandoff({
      matchId: state.matchId,
      userId: playerA,
      expectedStateVersion: state.stateVersion,
    });
    const first = await footballGridSettlementService.settleMatch(state.matchId);
    const replay = await footballGridSettlementService.settleMatch(state.matchId);
    expect(first.get(playerA)).toMatchObject({ tp: 0, tpEligibilityReason: 'no_contest' });
    expect(replay.get(playerA)).toMatchObject({ tp: 0, tpEligibilityReason: 'no_contest' });
  });

  it('keeps TP progressing after the daily coin budget is exhausted', async (context) => {
    if (!hasRuntimeDb(context)) return;
    const match = await playWinningLine('random');
    await db`
      INSERT INTO football_grid_coin_events (
        match_id, user_id, reward_type, amount, status, eligibility_reason, credited_at
      ) VALUES (
        ${match.matchId}, ${match.playerA}, 'integration_prior_daily_budget',
        3300, 'committed', 'integration_budget', now()
      )
    `;
    const rewards = await footballGridSettlementService.settleMatch(match.matchId);
    expect(rewards.get(match.playerA)).toMatchObject({
      coins: 0,
      tp: 50,
      coinEligibilityReason: 'daily_coin_cap',
      tpEligibilityReason: 'eligible',
    });
  });

  it('replays terminal delivery after transport loss until each client explicitly acknowledges it', async (context) => {
    if (!hasRuntimeDb(context)) return;
    const seriesId = await footballGridRepo.createSeries({ origin: 'private', lobbyId: null, format: 'single' });
    runtimeSeriesIds.push(seriesId);
    const match = await playWinningLine('private', seriesId);
    const pending = await db<Array<{ user_id: string; status: string }>>`
      SELECT user_id, status FROM football_grid_result_deliveries
       WHERE match_id = ${match.matchId} ORDER BY user_id
    `;
    expect(pending).toHaveLength(2);
    expect(pending.every((row) => row.status === 'pending')).toBe(true);

    const emitted: Array<{ room: string; event: string; payload: unknown }> = [];
    const sockets = new Map(match.state.players.map((player) => {
      const socket = {
        id: `socket-${player.userId}`,
        data: { user: { id: player.userId }, gridMatchId: match.matchId, matchId: match.matchId },
        leave: async () => undefined,
      };
      return [player.userId, socket] as const;
    }));
    const io = {
      in: (room: string) => ({
        fetchSockets: async () => {
          const userId = room.startsWith('user:') ? room.slice(5) : '';
          const socket = sockets.get(userId);
          return socket ? [socket] : [];
        },
      }),
      to: (room: string) => ({
        emit: (event: string, payload: unknown) => emitted.push({ room, event, payload }),
      }),
      sockets: { sockets: new Map([...sockets.values()].map((socket) => [socket.id, socket])) },
    } as unknown as Parameters<typeof footballGridRealtimeService.recoverTerminalDeliveries>[0];

    // The terminal state version is public, but it must not be sufficient to
    // suppress the richer result payload before a delivery attempt exists.
    const forgedSocket = sockets.get(match.playerA)!;
    await expect(footballGridRealtimeService.handleCompletedAck(
      forgedSocket as unknown as Parameters<typeof footballGridRealtimeService.handleCompletedAck>[0],
      {
        matchId: match.matchId,
        terminalStateVersion: match.state.stateVersion,
        ackToken: randomUUID(),
      },
    )).rejects.toMatchObject({ details: { gridCode: 'COMPLETION_ACK_INVALID' } });
    const stillPending = await db<Array<{ status: string }>>`
      SELECT status FROM football_grid_result_deliveries WHERE match_id = ${match.matchId}
    `;
    expect(stillPending.every((row) => row.status === 'pending')).toBe(true);

    expect(await footballGridRealtimeService.recoverTerminalDeliveries(io, match.matchId)).toBe(2);
    const awaitingAck = await db<Array<{ status: string }>>`
      SELECT status FROM football_grid_result_deliveries WHERE match_id = ${match.matchId}
    `;
    expect(awaitingAck.every((row) => row.status === 'awaiting_ack')).toBe(true);
    const ackLease = await db<Array<{ minimum_seconds: number }>>`
      SELECT min(extract(epoch FROM (next_attempt_at - clock_timestamp())))::float8 AS minimum_seconds
        FROM football_grid_result_deliveries WHERE match_id = ${match.matchId}
    `;
    expect(ackLease[0].minimum_seconds).toBeGreaterThan(25);
    expect(emitted.filter((entry) => entry.event === 'grid:completed')).toHaveLength(2);
    // Their other tabs learn that they are free again.
    for (const player of match.state.players) {
      expect(emitted.filter((entry) => entry.room === `user:${player.userId}` && entry.event === 'session:state').at(-1)?.payload).toMatchObject({ activeMatchId: null });
    }

    // Model a transport disconnect after the server emit but before either
    // client ACK. Resync makes the durable deliveries due and must rebuild the
    // complete result payload, rather than returning only grid:state.
    await Promise.all(match.state.players.map((player) =>
      footballGridRepo.makeResultDeliveryDue(match.matchId, player.userId)));
    expect(await footballGridRealtimeService.recoverTerminalDeliveries(io, match.matchId)).toBe(2);
    expect(emitted.filter((entry) => entry.event === 'grid:completed')).toHaveLength(4);

    for (const player of match.state.players) {
      const socket = sockets.get(player.userId)!;
      const completion = emitted
        .filter((entry) => entry.room === `user:${player.userId}` && entry.event === 'grid:completed')
        .at(-1)?.payload as { terminalStateVersion: number; ackToken: string; state: { createdAt: string } };
      const [row] = await db!<Array<{ created_at: Date }>>`SELECT created_at FROM football_grid_matches WHERE match_id = ${match.matchId}`;
      expect(completion.state.createdAt).toBe(new Date(row.created_at).toISOString());
      expect(completion.ackToken).toMatch(/^[0-9a-f-]{36}$/);
      await footballGridRealtimeService.handleCompletedAck(
        socket as unknown as Parameters<typeof footballGridRealtimeService.handleCompletedAck>[0],
        {
          matchId: match.matchId,
          terminalStateVersion: completion.terminalStateVersion,
          ackToken: completion.ackToken,
        },
      );
    }
    const delivered = await db<Array<{ status: string }>>`
      SELECT status FROM football_grid_result_deliveries WHERE match_id = ${match.matchId}
    `;
    expect(delivered.every((row) => row.status === 'delivered')).toBe(true);
    const series = await db<Array<{ status: string; rematch_expires_at: string | null }>>`
      SELECT status, rematch_expires_at FROM football_grid_series WHERE id = ${seriesId}
    `;
    expect(series[0].status).toBe('rematch_pending');
    expect(series[0].rematch_expires_at).not.toBeNull();
  });

  function deliveryHarness(matchId: string, userIds: string[], online: Set<string>) {
    const emitted: Array<{ room: string; event: string; payload: unknown }> = [];
    const sockets = new Map(userIds.map((userId) => [userId, {
      id: `socket-${userId}`,
      data: { user: { id: userId }, gridMatchId: matchId, matchId },
      leave: async () => undefined,
      emit: () => undefined,
    }] as const));
    const io = {
      in: (room: string) => ({
        fetchSockets: async () => {
          const userId = room.startsWith('user:') ? room.slice(5) : '';
          return online.has(userId) ? [sockets.get(userId)!] : [];
        },
      }),
      to: (room: string) => ({
        emit: (event: string, payload: unknown) => emitted.push({ room, event, payload }),
      }),
      sockets: { sockets: new Map([...sockets.values()].map((socket) => [socket.id, socket])) },
    } as unknown as Parameters<typeof footballGridRealtimeService.recoverTerminalDeliveries>[0];
    const completionsFor = (userId: string) => emitted.filter((entry) =>
      entry.event === 'grid:completed' && entry.room === `user:${userId}`);
    return { io, sockets, emitted, completionsFor };
  }

  async function deliveryRow(matchId: string, userId: string) {
    const rows = await db<Array<{
      status: string;
      last_error: string | null;
      ack_token: string | null;
      due_in_seconds: number;
    }>>`
      SELECT status, last_error, ack_token::text AS ack_token,
             extract(epoch FROM (next_attempt_at - clock_timestamp()))::float8 AS due_in_seconds
        FROM football_grid_result_deliveries
       WHERE match_id = ${matchId} AND user_id = ${userId}
    `;
    return rows[0];
  }

  it('claims only the results of the match and player asked for, and each result once', async (context) => {
    if (!hasRuntimeDb(context)) return;
    const seriesId = await footballGridRepo.createSeries({ origin: 'private', lobbyId: null, format: 'single' });
    runtimeSeriesIds.push(seriesId);
    const match = await createReadyTurn('private', seriesId);
    await footballGridService.forfeit({ matchId: match.matchId, userId: match.playerB, expectedStateVersion: match.stateVersion });
    const mine = { matchId: match.matchId, userId: match.playerA };
    expect(await footballGridRepo.claimPendingResultDeliveries({ matchId: randomUUID() })).toEqual([]);
    expect(await footballGridRepo.claimPendingResultDeliveries({ matchId: match.matchId, userId: randomUUID() })).toEqual([]);
    expect(await footballGridRepo.claimPendingResultDeliveries(mine)).toMatchObject([{ match_id: match.matchId, user_id: match.playerA }]);
    expect(await footballGridRepo.claimPendingResultDeliveries(mine)).toEqual([]);
    const theirs = { matchId: match.matchId, userId: match.playerB };
    await db.begin(async (otherServer) => {
      await otherServer`SELECT 1 FROM football_grid_result_deliveries WHERE match_id = ${theirs.matchId} AND user_id = ${theirs.userId} FOR UPDATE`;
      expect(await footballGridRepo.claimPendingResultDeliveries(theirs)).toEqual([]);
    });
    expect(await footballGridRepo.claimPendingResultDeliveries(theirs)).toMatchObject([{ user_id: match.playerB }]);
    await db`UPDATE football_grid_result_deliveries SET processing_lease_until = now() - interval '1 second'
      WHERE match_id = ${match.matchId} AND user_id = ${match.playerA}`;
    expect(await footballGridRepo.claimPendingResultDeliveries({ matchId: match.matchId })).toMatchObject([{ user_id: match.playerA, attempt_count: 2 }]);
  });

  it('retries at once when a reconnect lands while an offline delivery is being parked', async (context) => {
    if (!hasRuntimeDb(context)) return;
    const seriesId = await footballGridRepo.createSeries({ origin: 'private', lobbyId: null, format: 'single' });
    runtimeSeriesIds.push(seriesId);
    const match = await playWinningLine('private', seriesId);
    const [claimed] = await footballGridRepo.claimPendingResultDeliveries({ matchId: match.matchId, userId: match.playerB });
    expect(claimed.ack_token).toBeTruthy();
    // Replica B handles the reconnect while replica A still holds the claim and
    // has just seen no sockets for this player.
    await footballGridRepo.makeResultDeliveryDue(match.matchId, match.playerB, { preserveUnexpiredAck: true });
    await footballGridRepo.parkOfflineResultDelivery({
      matchId: claimed.match_id,
      userId: claimed.user_id,
      terminalStateVersion: claimed.terminal_state_version,
      ackToken: claimed.ack_token,
    });
    const row = await deliveryRow(match.matchId, match.playerB);
    expect(row).toMatchObject({ status: 'pending', ack_token: null });
    expect(row.due_in_seconds).toBeLessThanOrEqual(1);
  });

  it('never reopens a result acknowledged while a reconnect waits on its row lock', async (context) => {
    if (!hasRuntimeDb(context)) return;
    const seriesId = await footballGridRepo.createSeries({ origin: 'private', lobbyId: null, format: 'single' });
    runtimeSeriesIds.push(seriesId);
    const match = await playWinningLine('private', seriesId);
    const { io } = deliveryHarness(match.matchId, [match.playerA, match.playerB], new Set([match.playerA]));
    await footballGridRealtimeService.recoverTerminalDeliveries(io, match.matchId);
    await db`
      UPDATE football_grid_result_deliveries SET updated_at = now() - interval '31 seconds'
       WHERE match_id = ${match.matchId} AND user_id = ${match.playerA}
    `;
    let reconnect: Promise<void> | undefined;
    await db.begin(async (tx) => {
      await tx`
        UPDATE football_grid_result_deliveries SET status = 'delivered', delivered_at = now()
         WHERE match_id = ${match.matchId} AND user_id = ${match.playerA}
      `;
      reconnect = footballGridRepo.makeResultDeliveryDue(match.matchId, match.playerA, { preserveUnexpiredAck: true });
      const deadline = Date.now() + 5_000;
      while (true) {
        const [waiting] = await db<Array<{ count: number }>>`
          SELECT count(*)::int AS count FROM pg_stat_activity
           WHERE wait_event_type = 'Lock' AND query LIKE '%UPDATE football_grid_result_deliveries%'
             AND pid <> pg_backend_pid()
        `;
        if (waiting.count > 0) break;
        if (Date.now() > deadline) throw new Error('reconnect never waited on the delivery row lock');
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    });
    await reconnect;
    expect((await deliveryRow(match.matchId, match.playerA)).status).toBe('delivered');
  });

  it('commutes simultaneous two-client handoff acknowledgements and readiness', async (context) => {
    if (!hasRuntimeDb(context)) return;
    const [playerA, playerB] = await createUsers();
    const pairingToken = randomUUID();
    await footballGridRepo.createPairing({
      pairingToken,
      searchAId: randomUUID(),
      searchBId: randomUUID(),
      userAId: playerA,
      userBId: playerB,
      opponentType: 'human',
    });
    const created = (await footballGridService.createMatch({
      seriesFormat: 'single',
      pairingToken,
      origin: 'random',
      players: [{ userId: playerA, seat: 1 }, { userId: playerB, seat: 2 }],
      openerUserId: playerA,
    })).state;
    runtimeMatchIds.push(created.matchId);
    await Promise.all([
      footballGridService.acknowledgeHandoff({
        matchId: created.matchId, userId: playerA, expectedStateVersion: created.stateVersion,
      }),
      footballGridService.acknowledgeHandoff({
        matchId: created.matchId, userId: playerB, expectedStateVersion: created.stateVersion,
      }),
    ]);
    const loading = await footballGridService.getState(created.matchId, playerA);
    expect(loading.phase).toBe('loading');
    await Promise.all([
      footballGridService.markReady({
        matchId: created.matchId, userId: playerA, commandId: randomUUID(), expectedStateVersion: loading.stateVersion,
      }),
      footballGridService.markReady({
        matchId: created.matchId, userId: playerB, commandId: randomUUID(), expectedStateVersion: loading.stateVersion,
      }),
    ]);
    expect((await footballGridService.getState(created.matchId, playerA)).phase).toBe('countdown');
  });

  it('accepts only the exact barrier version or the single peer-advance predecessor', async (context) => {
    if (!hasRuntimeDb(context)) return;
    const [playerA, playerB] = await createUsers();
    const pairingToken = randomUUID();
    await footballGridRepo.createPairing({
      pairingToken,
      searchAId: randomUUID(),
      searchBId: randomUUID(),
      userAId: playerA,
      userBId: playerB,
      opponentType: 'human',
    });
    const created = (await footballGridService.createMatch({
      seriesFormat: 'single',
      pairingToken,
      origin: 'random',
      players: [{ userId: playerA, seat: 1 }, { userId: playerB, seat: 2 }],
      openerUserId: playerA,
    })).state;
    runtimeMatchIds.push(created.matchId);

    const afterFirstAck = await footballGridService.acknowledgeHandoff({
      matchId: created.matchId,
      userId: playerA,
      expectedStateVersion: created.stateVersion,
    });
    await expect(footballGridService.acknowledgeHandoff({
      matchId: created.matchId,
      userId: playerB,
      expectedStateVersion: afterFirstAck.stateVersion + 1,
    })).rejects.toMatchObject({ details: { gridCode: 'STALE_STATE' } });
    const loading = await footballGridService.acknowledgeHandoff({
      matchId: created.matchId,
      userId: playerB,
      expectedStateVersion: created.stateVersion,
    });
    expect(loading.phase).toBe('loading');

    const afterFirstReady = await footballGridService.markReady({
      matchId: created.matchId,
      userId: playerA,
      commandId: randomUUID(),
      expectedStateVersion: loading.stateVersion,
    });
    await expect(footballGridService.markReady({
      matchId: created.matchId,
      userId: playerB,
      commandId: randomUUID(),
      expectedStateVersion: loading.stateVersion - 1,
    })).rejects.toMatchObject({ details: { gridCode: 'STALE_STATE' } });
    const countdown = await footballGridService.markReady({
      matchId: created.matchId,
      userId: playerB,
      commandId: randomUUID(),
      expectedStateVersion: afterFirstReady.stateVersion - 1,
    });
    expect(countdown.phase).toBe('countdown');
  });

  it('keeps the base match activity clock fresh across Grid state transitions', async (context) => {
    if (!hasRuntimeDb(context)) return;
    const runtime = await createReadyTurn('random');
    await db`UPDATE matches SET updated_at = now() - interval '20 minutes' WHERE id = ${runtime.matchId}`;
    await footballGridService.pass({
      matchId: runtime.matchId,
      userId: runtime.playerA,
      commandId: randomUUID(),
      expectedStateVersion: runtime.stateVersion,
    });
    const rows = await db<Array<{ fresh: boolean }>>`
      SELECT updated_at > now() - interval '1 minute' AS fresh FROM matches WHERE id = ${runtime.matchId}
    `;
    expect(rows[0].fresh).toBe(true);
  });

  it('increments bigint event sequences numerically through a long match', async (context) => {
    if (!hasRuntimeDb(context)) return;
    const runtime = await createReadyTurn('random');
    let state = await footballGridService.getState(runtime.matchId, runtime.playerA);

    for (let turn = 0; turn < 20; turn += 1) {
      const result = await footballGridService.pass({
        matchId: runtime.matchId,
        userId: state.currentPlayerUserId!,
        commandId: randomUUID(),
        expectedStateVersion: state.stateVersion,
      });
      state = result.state;
    }

    const [sequence] = await db<Array<{
      last_event_sequence: string;
      event_count: number;
      max_event_sequence: string;
    }>>`
      SELECT gm.last_event_sequence::text,
             count(e.event_sequence)::int AS event_count,
             max(e.event_sequence)::text AS max_event_sequence
        FROM football_grid_matches gm
        JOIN football_grid_events e ON e.match_id = gm.match_id
       WHERE gm.match_id = ${runtime.matchId}
       GROUP BY gm.match_id, gm.last_event_sequence
    `;
    expect(Number(sequence.last_event_sequence)).toBe(sequence.event_count);
    expect(sequence.max_event_sequence).toBe(sequence.last_event_sequence);
    expect(Number(sequence.last_event_sequence)).toBeLessThan(100);
  });

  it('enforces command retry backoff and replays a persisted terminal rejection', async (context) => {
    if (!hasRuntimeDb(context)) return;
    const runtime = await createReadyTurn('random');
    const inbox = await footballGridRepo.admitCommand({
      matchId: runtime.matchId,
      actorUserId: runtime.playerA,
      commandId: randomUUID(),
      expectedStateVersion: runtime.stateVersion,
      commandType: 'pass',
      payloadHash: 'integration-retry-backoff',
    });
    const firstFence = randomUUID();
    expect(await footballGridRepo.leaseCommand(inbox.id, firstFence)).not.toBeNull();
    await footballGridRepo.markCommandFailed({
      commandInboxId: inbox.id,
      processingFence: firstFence,
      errorMessage: 'transient resolver outage',
    });
    expect(await footballGridRepo.leaseCommand(inbox.id, randomUUID())).toBeNull();

    await db`
      UPDATE football_grid_command_inbox SET next_retry_at = now() - interval '1 second'
       WHERE id = ${inbox.id}
    `;
    await db`UPDATE football_grid_matches SET state_version = state_version + 1 WHERE match_id = ${runtime.matchId}`;
    await expect(footballGridService.recoverPendingCommand(inbox)).rejects.toMatchObject({
      details: { gridCode: 'STALE_STATE' },
    });
    const terminal = await footballGridRepo.getCommandInbox(inbox.id);
    expect(terminal).toMatchObject({ status: 'cancelled', result_code: 'STALE_STATE' });
    await expect(footballGridService.recoverPendingCommand(inbox)).rejects.toMatchObject({
      details: { gridCode: 'STALE_STATE', duplicate: true },
    });
  });

  it('keeps single-statement command admission idempotent without orphaning rejected commands', async (context) => {
    if (!hasRuntimeDb(context)) return;
    const runtime = await createReadyTurn('random');
    const commandId = randomUUID();
    const firstFence = randomUUID();
    const first = await footballGridRepo.admitCommand({
      matchId: runtime.matchId,
      actorUserId: runtime.playerA,
      commandId,
      expectedStateVersion: runtime.stateVersion,
      commandType: 'pass',
      payloadHash: 'integration-single-statement-admission',
      processingFence: firstFence,
    });

    const replay = await footballGridRepo.admitCommand({
      matchId: runtime.matchId,
      actorUserId: runtime.playerA,
      commandId,
      expectedStateVersion: runtime.stateVersion,
      commandType: 'pass',
      payloadHash: 'integration-single-statement-admission',
      processingFence: randomUUID(),
    });
    expect(replay).toMatchObject({ id: first.id, processing_fence: firstFence });

    await expect(footballGridRepo.admitCommand({
      matchId: runtime.matchId,
      actorUserId: runtime.playerA,
      commandId,
      expectedStateVersion: runtime.stateVersion,
      commandType: 'pass',
      payloadHash: 'integration-reused-command-id',
      processingFence: randomUUID(),
    })).rejects.toThrow('COMMAND_ID_REUSED');

    const rejectedCommandId = randomUUID();
    await expect(footballGridRepo.admitCommand({
      matchId: runtime.matchId,
      actorUserId: runtime.playerA,
      commandId: rejectedCommandId,
      expectedStateVersion: runtime.stateVersion,
      commandType: 'pass',
      payloadHash: 'integration-command-in-progress-rejection',
      processingFence: randomUUID(),
    })).rejects.toThrow('COMMAND_IN_PROGRESS');
    const rejectedRows = await db<Array<{ count: number }>>`
      SELECT count(*)::int AS count
        FROM football_grid_command_inbox
       WHERE match_id = ${runtime.matchId} AND command_id = ${rejectedCommandId}
    `;
    expect(rejectedRows[0].count).toBe(0);

    await footballGridRepo.cancelCommand({
      commandInboxId: first.id,
      processingFence: firstFence,
      reason: 'integration cleanup',
      resultCode: 'TEST_CLEANUP',
    });
  });

  it('holds risk-flagged random coins without crediting the wallet until an audited release', async (context) => {
    if (!hasRuntimeDb(context)) return;
    const match = await playWinningLine('random');
    const before = await db<Array<{ coins: number; tic_tac_toe_points: number }>>`
      SELECT coins, tic_tac_toe_points FROM users WHERE id = ${match.playerA}
    `;
    await db`
      INSERT INTO football_grid_reward_risk_decisions (
        match_id, user_id, decision, reason, signals, source
      ) VALUES (
        ${match.matchId}, ${match.playerA}, 'held', 'linked_account_review',
        ${{ rule: 'test-linked-account' }}, 'integration-test'
      )
    `;
    const rewards = await footballGridSettlementService.settleMatch(match.matchId);
    expect(rewards.get(match.playerA)).toMatchObject({
      xp: 70,
      coins: 0,
      tp: 0,
      eligibilityReason: 'risk_hold:linked_account_review',
    });
    const held = await db<Array<{ id: string; amount: number; status: string }>>`
      SELECT id, amount, status FROM football_grid_coin_events
       WHERE match_id = ${match.matchId} AND user_id = ${match.playerA}
    `;
    expect(held[0]).toMatchObject({ amount: 700, status: 'held' });
    const heldPoints = await db<Array<{ id: string; amount: number; status: string }>>`
      SELECT id, amount, status FROM football_grid_point_events
       WHERE match_id = ${match.matchId} AND user_id = ${match.playerA}
    `;
    expect(heldPoints[0]).toMatchObject({ amount: 50, status: 'held' });
    const whileHeld = await db<Array<{ coins: number; tic_tac_toe_points: number }>>`
      SELECT coins, tic_tac_toe_points FROM users WHERE id = ${match.playerA}
    `;
    expect(whileHeld[0].coins).toBe(before[0].coins);
    expect(whileHeld[0].tic_tac_toe_points).toBe(before[0].tic_tac_toe_points);

    await footballGridAdminService.releaseHeldCoin(
      held[0].id,
      match.playerB,
      'integration release review',
    );
    await footballGridAdminService.releaseHeldPoints(
      heldPoints[0].id,
      match.playerB,
      'integration points release review',
    );
    const released = await db<Array<{ coins: number; tic_tac_toe_points: number }>>`
      SELECT coins, tic_tac_toe_points FROM users WHERE id = ${match.playerA}
    `;
    expect(released[0].coins).toBe(before[0].coins + 700);
    expect(released[0].tic_tac_toe_points).toBe(before[0].tic_tac_toe_points + 50);
    const credited = await db<Array<{ status: string; credited_at: string | null }>>`
      SELECT status, credited_at FROM football_grid_coin_events WHERE id = ${held[0].id}
    `;
    expect(credited[0].status).toBe('committed');
    expect(credited[0].credited_at).not.toBeNull();
    expect((await footballGridSettlementService.settleMatch(match.matchId)).get(match.playerA)?.tp).toBe(50);
  });

  it('automatically holds coins for linked-device opponents', async (context) => {
    if (!hasRuntimeDb(context)) return;
    const match = await playWinningLine('random');
    await db`
      UPDATE football_grid_reward_risk_observations
         SET device_hash = 'shared-device'
       WHERE match_id = ${match.matchId}
    `;
    const rewards = await footballGridSettlementService.settleMatch(match.matchId);
    expect(rewards.get(match.playerA)).toMatchObject({
      coins: 0,
      eligibilityReason: 'risk_hold:linked_device',
    });
    expect(rewards.get(match.playerB)).toMatchObject({
      coins: 0,
      eligibilityReason: 'risk_hold:linked_device',
    });

    const originalWallet = await db<Array<{ coins: number }>>`
      SELECT coins FROM users WHERE id = ${match.playerA}
    `;
    const held = await db<Array<{ id: string }>>`
      SELECT id FROM football_grid_coin_events
       WHERE match_id = ${match.matchId} AND user_id = ${match.playerA}
         AND status = 'held' AND reversal_of IS NULL
    `;
    const pointEvent = await db<Array<{ id: string }>>`
      SELECT id FROM football_grid_point_events
       WHERE match_id = ${match.matchId} AND user_id = ${match.playerA}
         AND status = 'held' AND reversal_of IS NULL
    `;
    await footballGridAdminService.reverseCoin(held[0].id, match.playerB, 'deny linked-device hold');
    await footballGridAdminService.reversePoints(pointEvent[0].id, match.playerB, 'deny linked-device points hold');
    const afterDenial = await db<Array<{ coins: number }>>`
      SELECT coins FROM users WHERE id = ${match.playerA}
    `;
    expect(afterDenial[0].coins).toBe(originalWallet[0].coins);
    expect((await footballGridSettlementService.settleMatch(match.matchId)).get(match.playerA)?.coins).toBe(0);
    const eligibility = await db<Array<{
      decision: string;
      reason: string;
      points_decision: string;
      points_reason: string;
    }>>`
      SELECT decision, reason, points_decision, points_reason FROM football_grid_reward_eligibility
       WHERE match_id = ${match.matchId} AND user_id = ${match.playerA}
    `;
    expect(eligibility[0]).toMatchObject({
      decision: 'ineligible',
      reason: 'risk_hold_denied',
      points_decision: 'ineligible',
      points_reason: 'points_reversed',
    });
  });

  it('keeps an old unresolved hold inside the current release budget', async (context) => {
    if (!hasRuntimeDb(context)) return;
    const match = await playWinningLine('random');
    await db`
      INSERT INTO football_grid_reward_risk_decisions (
        match_id, user_id, decision, reason, signals, source
      ) VALUES (
        ${match.matchId}, ${match.playerA}, 'held', 'manual_review',
        ${{ rule: 'test-old-hold' }}, 'integration-test'
      )
    `;
    await footballGridSettlementService.settleMatch(match.matchId);
    const held = await db<Array<{ id: string }>>`
      SELECT id FROM football_grid_coin_events
       WHERE match_id = ${match.matchId} AND user_id = ${match.playerA}
         AND reward_type = 'football_grid_match'
    `;
    await db`
      INSERT INTO football_grid_coin_events (
        match_id, user_id, reward_type, amount, status, eligibility_reason, created_at
      ) VALUES (
        ${match.matchId}, ${match.playerA}, 'integration_old_unresolved_hold',
        3000, 'held', 'risk_hold:manual_review', now() - interval '3 days'
      )
    `;
    await expect(footballGridAdminService.releaseHeldCoin(
      held[0].id,
      match.playerB,
      'must respect unresolved historical holds',
    )).rejects.toThrow('rolling coin cap');
  });

  it('requires an immutable correcting release before accepting a missing-answer report', async (context) => {
    if (!hasRuntimeDb(context)) return;
    await expect(footballGridAdminService.decideReport({
      reportId: randomUUID(),
      status: 'accepted',
      notes: 'accepted without a release must fail closed',
      actorUserId: randomUUID(),
    })).rejects.toThrow('correcting content release');

    const match = await playWinningLine('random');
    const reports = await db<Array<{ id: string }>>`
      SELECT id FROM football_grid_missing_answer_reports
       WHERE reporting_user_id = ${match.playerB} AND status = 'open'
       ORDER BY created_at LIMIT 1
    `;
    const originalCheck = await footballGridAdminService.checkProposedPlayer(
      reports[0].id, OUT_OF_BOARD_PLAYER_ID,
    );
    expect(originalCheck).toMatchObject({
      rowMember: false, columnMember: false, boardAnswer: false,
      submittedNameRecognized: false,
    });
    await expect(footballGridAdminService.decideReport({
      reportId: reports[0].id,
      status: 'accepted',
      notes: 'the pinned release is not a correction',
      decisionReleaseId: RELEASE_ID,
      actorUserId: match.playerA,
    })).rejects.toThrow('newer published release');
    await db`DELETE FROM football_grid_board_answers WHERE board_id = ${CORRECTION_BOARD_ID}`;
    await db`DELETE FROM football_grid_boards WHERE id = ${CORRECTION_BOARD_ID}`;
    await expect(footballGridAdminService.decideReport({
      reportId: reports[0].id,
      status: 'accepted',
      notes: 'alias and memberships without a board do not fix gameplay',
      decisionReleaseId: CORRECTION_RELEASE_ID,
      actorUserId: match.playerA,
    })).rejects.toThrow('matching board cells accept');
    await db`
      INSERT INTO football_grid_boards (
        id, release_id, version, row_criteria, column_criteria,
        difficulty, familiarity_score, canonical_checksum, approved_by, published_at
      ) VALUES (
        ${CORRECTION_BOARD_ID}, ${CORRECTION_RELEASE_ID}, 1,
        ${[...CORRECTION_OTHER_CRITERION_IDS.slice(0, 2), CORRECTION_ROW_CRITERION_ID]},
        ${[...CORRECTION_OTHER_CRITERION_IDS.slice(2), CORRECTION_COLUMN_CRITERION_ID]},
        'easy', 100,
        '9999999999999999999999999999999999999999999999999999999999993003',
        'integration-test', now()
      )
    `;
    await expect(footballGridAdminService.decideReport({
      reportId: reports[0].id,
      status: 'accepted',
      notes: 'a matching board without a cell answer does not fix gameplay',
      decisionReleaseId: CORRECTION_RELEASE_ID,
      actorUserId: match.playerA,
    })).rejects.toThrow('matching board cells accept');
    await db`
      INSERT INTO football_grid_board_answers (
        board_id, release_id, cell_index, football_player_id, recognizable_rank, is_sample
      ) VALUES (
        ${CORRECTION_BOARD_ID}, ${CORRECTION_RELEASE_ID}, 8,
        ${OUT_OF_BOARD_PLAYER_ID}, 1, true
      )
    `;
    await footballGridAdminService.decideReport({
      reportId: reports[0].id,
      status: 'accepted',
      notes: 'reviewed correction resolves the reported cell intersection',
      decisionReleaseId: CORRECTION_RELEASE_ID,
      actorUserId: match.playerA,
    });
    const accepted = await db<Array<{ status: string; decision_release_id: string | null }>>`
      SELECT status, decision_release_id FROM football_grid_missing_answer_reports
       WHERE id = ${reports[0].id}
    `;
    expect(accepted[0]).toMatchObject({
      status: 'accepted',
      decision_release_id: CORRECTION_RELEASE_ID,
    });
  });

  it('projects a reversed coin reward deterministically as zero', async (context) => {
    if (!hasRuntimeDb(context)) return;
    const match = await playWinningLine('random');
    await footballGridSettlementService.settleMatch(match.matchId);
    const events = await db<Array<{ id: string }>>`
      SELECT id FROM football_grid_coin_events
       WHERE match_id = ${match.matchId} AND user_id = ${match.playerA} AND reversal_of IS NULL
    `;
    await footballGridAdminService.reverseCoin(events[0].id, match.playerB, 'integration reversal');
    const replayed = await footballGridSettlementService.settleMatch(match.matchId);
    expect(replayed.get(match.playerA)?.coins).toBe(0);
  });

  it('reverses committed TP exactly once and projects the replay as zero', async (context) => {
    if (!hasRuntimeDb(context)) return;
    const match = await playWinningLine('random');
    await footballGridSettlementService.settleMatch(match.matchId);
    const [event] = await db<Array<{ id: string }>>`
      SELECT id FROM football_grid_point_events
       WHERE match_id = ${match.matchId} AND user_id = ${match.playerA}
         AND reversal_of IS NULL
    `;
    await footballGridAdminService.reversePoints(event.id, match.playerB, 'integration TP reversal');
    await expect(
      footballGridAdminService.reversePoints(event.id, match.playerB, 'duplicate TP reversal'),
    ).rejects.toThrow('already reversed');
    const replayed = await footballGridSettlementService.settleMatch(match.matchId);
    expect(replayed.get(match.playerA)?.tp).toBe(0);
  });

  it('keeps the handoff no-show barrier instead of entering reconnect pause', async (context) => {
    if (!hasRuntimeDb(context)) return;
    const [playerA, playerB] = await createUsers();
    const pairingToken = randomUUID();
    await footballGridRepo.createPairing({
      pairingToken,
      searchAId: randomUUID(),
      searchBId: randomUUID(),
      userAId: playerA,
      userBId: playerB,
      opponentType: 'human',
    });
    const state = (await footballGridService.createMatch({
      seriesFormat: 'single',
      pairingToken,
      origin: 'random',
      players: [{ userId: playerA, seat: 1 }, { userId: playerB, seat: 2 }],
      openerUserId: playerA,
    })).state;
    runtimeMatchIds.push(state.matchId);
    const disconnected = await footballGridService.markDisconnected(state.matchId, playerA, 0);
    expect(disconnected.phase).toBe('handoff');
    expect(String(disconnected.phaseDeadlineAt)).toBe(String(state.phaseDeadlineAt));
    let healed = await footballGridService.markReconnected(state.matchId, playerA);
    healed = await footballGridService.acknowledgeHandoff({
      matchId: state.matchId, userId: playerA, expectedStateVersion: healed.stateVersion,
    });
    healed = await footballGridService.acknowledgeHandoff({
      matchId: state.matchId, userId: playerB, expectedStateVersion: healed.stateVersion,
    });
    healed = await footballGridService.markReady({
      matchId: state.matchId, userId: playerA, commandId: randomUUID(), expectedStateVersion: healed.stateVersion,
    });
    healed = await footballGridService.markReady({
      matchId: state.matchId, userId: playerB, commandId: randomUUID(), expectedStateVersion: healed.stateVersion,
    });
    expect(healed.phase).toBe('countdown');
    const expiredAgain = await footballGridService.reconcileDisconnected(state.matchId, playerA, 2);
    expect(expiredAgain.state).toMatchObject({ phase: 'paused', pausedFromPhase: 'countdown' });
  });

  it('rejects forged claims and non-monotonic audit events at the database boundary', async (context) => {
    if (!hasRuntimeDb(context)) return;
    const runtime = await createReadyTurn('random');
    const wrong = await footballGridService.submitAnswer({
      matchId: runtime.matchId,
      userId: runtime.playerA,
      commandId: randomUUID(),
      expectedStateVersion: runtime.stateVersion,
      cellIndex: 0,
      text: 'Not A Published Player',
      locale: 'en',
    });
    expect(wrong.outcome).toBe('wrong');

    await expect(db`
      INSERT INTO football_grid_claims (
        match_id, cell_index, football_player_id, claimant_user_id,
        turn_number, submitted_locale
      ) VALUES (
        ${runtime.matchId}, 0, ${OUT_OF_BOARD_PLAYER_ID}, ${runtime.playerA}, 0, 'en'
      )
    `).rejects.toThrow(/pinned board cell/);

    const runtimeRow = await db<Array<{ last_event_sequence: string; state_version: number }>>`
      SELECT last_event_sequence::text, state_version
        FROM football_grid_matches WHERE match_id = ${runtime.matchId}
    `;
    await expect(db`
      INSERT INTO football_grid_events (
        match_id, event_sequence, state_version, event_type, payload
      ) VALUES (
        ${runtime.matchId}, ${Number(runtimeRow[0].last_event_sequence) + 1},
        ${runtimeRow[0].state_version}, 'forged_event', '{}'
      )
    `).rejects.toThrow(/event_sequence_mismatch/);
  });

  it('keeps a permanent quarantine active after a newer temporary disable expires', async (context) => {
    if (!hasRuntimeDb(context)) return;
    const rollbackMarker = new Error('rollback quarantine state-machine fixture');
    await expect(db.begin(async (tx) => {
      await tx`
        INSERT INTO football_grid_content_quarantines (
          release_id, board_id, action, reason, actor, expires_at, created_at
        )
        SELECT id, null, 'disable', 'permanent integration quarantine',
               'integration-test', null, now()
          FROM football_grid_content_releases WHERE status = 'published'
      `;
      await tx`
        INSERT INTO football_grid_content_quarantines (
          release_id, board_id, action, reason, actor, expires_at, created_at
        )
        SELECT id, null, 'disable', 'later temporary integration quarantine',
               'integration-test', now() - interval '1 second', now() + interval '1 second'
          FROM football_grid_content_releases WHERE status = 'published'
      `;
      expect(await footballGridRepo.selectBoardIdForUsers(tx, [])).toBeNull();
      throw rollbackMarker;
    })).rejects.toBe(rollbackMarker);
  });

  it('deduplicates friend rematch accepts and creates exactly one alternating-opener match', async (context) => {
    if (!hasRuntimeDb(context)) return;
    const seriesId = await footballGridRepo.createSeries({ origin: 'private', lobbyId: null, format: 'single' });
    runtimeSeriesIds.push(seriesId);
    const firstMatch = await playWinningLine('private', seriesId);
    await footballGridRepo.advanceSeriesAfterGame(firstMatch.matchId);
    await footballGridRepo.openRematchWindow(firstMatch.matchId);
    const info = await footballGridRepo.getRematchInfo(firstMatch.matchId);
    expect(info?.eligible).toBe(true);
    const firstCommandId = randomUUID();
    const firstPairingToken = randomUUID();
    const firstAccept = await footballGridRepo.offerRematch({
      matchId: firstMatch.matchId,
      userId: firstMatch.playerA,
      commandId: firstCommandId,
      expectedSeriesVersion: info!.seriesVersion,
      proposedPairingToken: firstPairingToken,
    });
    expect(firstAccept.readyToCreate).toBe(false);
    const replay = await footballGridRepo.offerRematch({
      matchId: firstMatch.matchId,
      userId: firstMatch.playerA,
      commandId: firstCommandId,
      expectedSeriesVersion: info!.seriesVersion,
      proposedPairingToken: randomUUID(),
    });
    expect(replay.seriesVersion).toBe(firstAccept.seriesVersion);
    expect(replay.pairingToken).toBe(firstPairingToken);

    const secondAccept = await footballGridRepo.offerRematch({
      matchId: firstMatch.matchId,
      userId: firstMatch.playerB,
      commandId: randomUUID(),
      expectedSeriesVersion: firstAccept.seriesVersion,
      proposedPairingToken: randomUUID(),
    });
    expect(secondAccept.readyToCreate).toBe(true);
    expect(secondAccept.pairingToken).toBe(firstPairingToken);
    await footballGridRepo.createPairing({
      pairingToken: secondAccept.pairingToken,
      searchAId: seriesId,
      searchBId: seriesId,
      userAId: secondAccept.players[0].userId,
      userBId: secondAccept.players[1].userId,
      opponentType: 'human',
    });
    const opener = secondAccept.players.find((player) => player.seat === secondAccept.openerSeat)!;
    const nextMatch = await footballGridService.createMatch({
      seriesFormat: 'single',
      pairingToken: secondAccept.pairingToken,
      origin: secondAccept.origin,
      players: secondAccept.players,
      openerUserId: opener.userId,
      seriesId,
      rematchOfMatchId: firstMatch.matchId,
      rematchIndex: secondAccept.rematchIndex,
    });
    runtimeMatchIds.push(nextMatch.state.matchId);
    const replayedCreate = await footballGridService.createMatch({
      seriesFormat: 'single',
      pairingToken: secondAccept.pairingToken,
      origin: secondAccept.origin,
      players: secondAccept.players,
      openerUserId: opener.userId,
      seriesId,
      rematchOfMatchId: firstMatch.matchId,
      rematchIndex: secondAccept.rematchIndex,
    });
    expect(nextMatch.created).toBe(true);
    expect(replayedCreate.created).toBe(false);
    expect(replayedCreate.state.matchId).toBe(nextMatch.state.matchId);
    expect(nextMatch.state.openerUserId).not.toBe(firstMatch.state.openerUserId);
    const fresh = await footballGridRepo.getSeriesInfoForMatch(nextMatch.state.matchId);
    expect(fresh).toMatchObject({ format: 'single', gameIndex: 1, finished: false, draws: 0 });
    expect(fresh!.seriesId).not.toBe(seriesId);
    runtimeSeriesIds.push(fresh!.seriesId);
    expect(await footballGridRepo.getSeriesInfoForMatch(firstMatch.matchId)).toMatchObject({ finished: true, winnerUserId: firstMatch.playerA });
    expect(await footballGridRepo.openRematchWindow(firstMatch.matchId)).toBeNull();
  });

  it('a BO3 rematch starts at board 1 and an accepted draw advances to playable board 2', async (context) => {
    if (!hasRuntimeDb(context)) return;
    await seedEnglandBoard();
    const first = await createReadyTurn('private', undefined, undefined, undefined, 'bo3', 'england');
    await footballGridService.forfeit({ matchId: first.matchId, userId: first.playerB, expectedStateVersion: first.stateVersion });
    await footballGridRepo.advanceSeriesAfterGame(first.matchId);
    const window = await footballGridRepo.openRematchWindow(first.matchId);
    const a = await footballGridRepo.offerRematch({ matchId: first.matchId, userId: first.playerA, commandId: randomUUID(), expectedSeriesVersion: window!.seriesVersion, proposedPairingToken: randomUUID() });
    const b = await footballGridRepo.offerRematch({ matchId: first.matchId, userId: first.playerB, commandId: randomUUID(), expectedSeriesVersion: a.seriesVersion, proposedPairingToken: randomUUID() });
    await footballGridRepo.createPairing({ pairingToken: b.pairingToken, searchAId: b.seriesId, searchBId: b.seriesId, userAId: first.playerA, userBId: first.playerB, opponentType: 'human' });
    let state = (await footballGridService.createMatch({ pairingToken: b.pairingToken, origin: 'private', players: b.players, openerUserId: b.players.find(p => p.seat === b.openerSeat)!.userId, seriesId: b.seriesId, rematchOfMatchId: first.matchId, rematchIndex: b.rematchIndex })).state;
    runtimeMatchIds.push(state.matchId);
    const fresh = await footballGridRepo.getSeriesInfoForMatch(state.matchId);
    runtimeSeriesIds.push(fresh!.seriesId);
    expect(fresh).toMatchObject({ gameIndex: 1, finished: false, draws: 0, wins: { [first.playerA]: 0, [first.playerB]: 0 } });
    expect(fresh!.seriesId).not.toBe(b.seriesId);
    expect(await footballGridRepo.getMatchTheme(state.matchId)).toBe('england');
    for (const userId of [first.playerA, first.playerB]) state = await footballGridService.acknowledgeHandoff({ matchId: state.matchId, userId, expectedStateVersion: state.stateVersion });
    for (const userId of [first.playerA, first.playerB]) state = await footballGridService.markReady({ matchId: state.matchId, userId, commandId: randomUUID(), expectedStateVersion: state.stateVersion });
    await db`UPDATE football_grid_matches SET phase_deadline_at = now() - interval '1 second' WHERE match_id = ${state.matchId}`;
    state = (await footballGridService.handlePhaseDeadline(state.matchId, state.stateVersion, true)).state;
    state = await footballGridService.offerDraw({ matchId: state.matchId, userId: first.playerA, expectedStateVersion: state.stateVersion });
    state = await footballGridService.respondToDraw({ matchId: state.matchId, userId: first.playerB, accept: true, expectedStateVersion: state.stateVersion });
    const advance = await footballGridRepo.advanceSeriesAfterGame(state.matchId);
    expect(advance.kind).toBe('continued');
    if (advance.kind !== 'continued') throw new Error('Expected second board');
    expect(advance.rematchIndex).toBe(1);
    await footballGridRepo.createPairing({ pairingToken: advance.pairingToken!, searchAId: advance.seriesId, searchBId: advance.seriesId, userAId: first.playerA, userBId: first.playerB, opponentType: 'human' });
    let next = (await footballGridService.createMatch({ pairingToken: advance.pairingToken!, origin: 'private', players: advance.players, openerUserId: advance.players.find(p => p.seat === advance.openerSeat)!.userId, seriesId: advance.seriesId, rematchOfMatchId: state.matchId, rematchIndex: advance.rematchIndex })).state;
    runtimeMatchIds.push(next.matchId);
    // This tiny pack has only one board; the existing exhausted-pack policy
    // falls back to European for the next board instead of stranding players.
    expect(await footballGridRepo.getMatchTheme(next.matchId)).toBe('european');
    expect(await footballGridRepo.getSeriesInfoForMatch(next.matchId)).toMatchObject({ seriesId: fresh!.seriesId, gameIndex: 2, draws: 1, finished: false });
    for (const userId of [first.playerA, first.playerB]) next = await footballGridService.acknowledgeHandoff({ matchId: next.matchId, userId, expectedStateVersion: next.stateVersion });
    for (const userId of [first.playerA, first.playerB]) next = await footballGridService.markReady({ matchId: next.matchId, userId, commandId: randomUUID(), expectedStateVersion: next.stateVersion });
    await db`UPDATE football_grid_matches SET phase_deadline_at = now() - interval '1 second' WHERE match_id = ${next.matchId}`;
    next = (await footballGridService.handlePhaseDeadline(next.matchId, next.stateVersion, true)).state;
    expect(next.phase).toBe('turn');
    const answer = await footballGridService.submitAnswer({ matchId: next.matchId, userId: next.currentPlayerUserId!, commandId: randomUUID(), expectedStateVersion: next.stateVersion, cellIndex: 0, text: 'Grid Player 1', locale: 'en' });
    expect(answer.outcome).toBe('correct');
    expect(await footballGridRepo.advanceSeriesAfterGame(state.matchId)).toMatchObject({ kind: 'continued', nextMatchId: next.matchId });
  });

  it('pauses safely after the durable command retry budget is exhausted', async (context) => {
    if (!hasRuntimeDb(context)) return;
    const runtime = await createReadyTurn('random');
    const inbox = await footballGridRepo.admitCommand({
      matchId: runtime.matchId,
      actorUserId: runtime.playerA,
      commandId: randomUUID(),
      expectedStateVersion: runtime.stateVersion,
      commandType: 'answer',
      cellIndex: 0,
      locale: 'en',
      submittedText: 'Grid Player 1',
      payloadHash: 'integration-poisoned-resolver',
    });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const processingFence = randomUUID();
      const leased = await footballGridRepo.leaseCommand(inbox.id, processingFence);
      expect(leased).not.toBeNull();
      await footballGridRepo.markCommandFailed({
        commandInboxId: inbox.id,
        processingFence,
        errorMessage: 'integration resolver failure',
      });
      if (attempt < 2) {
        await db`UPDATE football_grid_command_inbox SET next_retry_at = now() - interval '1 second' WHERE id = ${inbox.id}`;
      }
    }
    const state = await footballGridService.getState(runtime.matchId, runtime.playerA);
    expect(state.phase).toBe('service_interruption');
    const heartbeat = await footballGridService.markReconnected(runtime.matchId, runtime.playerA);
    expect(heartbeat.phase).toBe('service_interruption');
    const rows = await db<Array<{ status: string; pending_command_id: string | null; retry_count: number }>>`
      SELECT i.status, gm.pending_command_id, i.retry_count
        FROM football_grid_command_inbox i
        JOIN football_grid_matches gm ON gm.match_id = i.match_id
       WHERE i.id = ${inbox.id}
    `;
    expect(rows[0]).toMatchObject({ status: 'failed', pending_command_id: null, retry_count: 3 });
  });

  it('finalizes handoff, loading, reconnect, and bot actions against database cutoffs', async (context) => {
    if (!hasRuntimeDb(context)) return;
    const [handoffA, handoffB] = await createUsers();
    const handoffPairing = randomUUID();
    await footballGridRepo.createPairing({
      pairingToken: handoffPairing,
      searchAId: randomUUID(),
      searchBId: randomUUID(),
      userAId: handoffA,
      userBId: handoffB,
      opponentType: 'human',
    });
    const handoff = (await footballGridService.createMatch({
      seriesFormat: 'single',
      pairingToken: handoffPairing,
      origin: 'random',
      players: [{ userId: handoffA, seat: 1 }, { userId: handoffB, seat: 2 }],
      openerUserId: handoffA,
    })).state;
    runtimeMatchIds.push(handoff.matchId);
    await db`UPDATE football_grid_matches SET phase_deadline_at = now() - interval '1 second' WHERE match_id = ${handoff.matchId}`;
    const lateHandoff = await footballGridService.acknowledgeHandoff({
      matchId: handoff.matchId,
      userId: handoffA,
      expectedStateVersion: handoff.stateVersion,
    });
    expect(lateHandoff).toMatchObject({ phase: 'terminal', completionReason: 'loading_no_show' });
    await expect(footballGridService.acknowledgeHandoff({
      matchId: handoff.matchId,
      userId: handoffB,
      expectedStateVersion: handoff.stateVersion,
    })).resolves.toMatchObject({ phase: 'terminal', completionReason: 'loading_no_show' });

    const [readyA, readyB] = await createUsers();
    const readyPairing = randomUUID();
    await footballGridRepo.createPairing({
      pairingToken: readyPairing,
      searchAId: randomUUID(),
      searchBId: randomUUID(),
      userAId: readyA,
      userBId: readyB,
      opponentType: 'human',
    });
    let loading = (await footballGridService.createMatch({
      seriesFormat: 'single',
      pairingToken: readyPairing,
      origin: 'random',
      players: [{ userId: readyA, seat: 1 }, { userId: readyB, seat: 2 }],
      openerUserId: readyA,
    })).state;
    runtimeMatchIds.push(loading.matchId);
    loading = await footballGridService.acknowledgeHandoff({
      matchId: loading.matchId, userId: readyA, expectedStateVersion: loading.stateVersion,
    });
    loading = await footballGridService.acknowledgeHandoff({
      matchId: loading.matchId, userId: readyB, expectedStateVersion: loading.stateVersion,
    });
    await db`UPDATE football_grid_matches SET phase_deadline_at = now() - interval '1 second' WHERE match_id = ${loading.matchId}`;
    const lateReady = await footballGridService.markReady({
      matchId: loading.matchId,
      userId: readyA,
      commandId: randomUUID(),
      expectedStateVersion: loading.stateVersion,
    });
    expect(lateReady).toMatchObject({ phase: 'terminal', completionReason: 'loading_no_show' });
    await expect(footballGridService.markReady({
      matchId: loading.matchId,
      userId: readyB,
      commandId: randomUUID(),
      expectedStateVersion: loading.stateVersion,
    })).resolves.toMatchObject({ phase: 'terminal', completionReason: 'loading_no_show' });

    const reconnect = await createReadyTurn('random');
    const paused = await footballGridService.markDisconnected(reconnect.matchId, reconnect.playerA, 0);
    expect(paused.phase).toBe('paused');
    await db`
      UPDATE football_grid_matches
         SET phase_deadline_at = now() - interval '1 second',
             reconnect_deadline_at = now() - interval '1 second'
       WHERE match_id = ${reconnect.matchId}
    `;
    const lateReconnect = await footballGridService.markReconnected(reconnect.matchId, reconnect.playerA);
    expect(lateReconnect).toMatchObject({
      phase: 'terminal',
      winnerUserId: reconnect.playerB,
      completionReason: 'disconnect_timeout',
    });

    const [human, bot] = await createUsers();
    const botPairing = randomUUID();
    await footballGridRepo.createPairing({
      pairingToken: botPairing,
      searchAId: randomUUID(),
      userAId: human,
      userBId: bot,
      opponentType: 'bot',
    });
    let botState = (await footballGridService.createMatch({
      seriesFormat: 'single',
      pairingToken: botPairing,
      origin: 'random',
      players: [{ userId: human, seat: 1 }, { userId: bot, seat: 2, isBot: true }],
      openerUserId: bot,
      botReservationFence: 1,
      botRp: 500,
      botTier: 'Reserve',
      botModelVersion: 1,
      botConfigVersion: 1,
      botRngSeed: 42,
    })).state;
    runtimeMatchIds.push(botState.matchId);
    botState = await footballGridService.acknowledgeHandoff({
      matchId: botState.matchId,
      userId: human,
      expectedStateVersion: botState.stateVersion,
    });
    botState = await footballGridService.markReady({
      matchId: botState.matchId,
      userId: human,
      commandId: randomUUID(),
      expectedStateVersion: botState.stateVersion,
    });
    await db`UPDATE football_grid_matches SET phase_deadline_at = now() - interval '1 second' WHERE match_id = ${botState.matchId}`;
    botState = (await footballGridService.handlePhaseDeadline(botState.matchId, botState.stateVersion, true)).state;
    await db`
      UPDATE football_grid_matches
         SET turn_deadline_at = now() - interval '1 second',
             phase_deadline_at = now() - interval '1 second'
       WHERE match_id = ${botState.matchId}
    `;
    const lateBot = await footballGridBotService.performTurn({
      matchId: botState.matchId,
      expectedStateVersion: botState.stateVersion,
      turnNumber: botState.turnNumber,
    });
    expect(lateBot.changed).toBe(false);
    expect(lateBot.state.stateVersion).toBe(botState.stateVersion);
  });

  it('recovers a crash after the final command lease and pauses the match', async (context) => {
    if (!hasRuntimeDb(context)) return;
    const runtime = await createReadyTurn('random');
    const inbox = await footballGridRepo.admitCommand({
      matchId: runtime.matchId,
      actorUserId: runtime.playerA,
      commandId: randomUUID(),
      expectedStateVersion: runtime.stateVersion,
      commandType: 'answer',
      cellIndex: 0,
      locale: 'en',
      submittedText: 'Grid Player 1',
      payloadHash: 'integration-final-lease-crash',
    });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const fence = randomUUID();
      expect(await footballGridRepo.leaseCommand(inbox.id, fence)).not.toBeNull();
      await footballGridRepo.markCommandFailed({
        commandInboxId: inbox.id,
        processingFence: fence,
        errorMessage: 'retryable integration failure',
      });
      await db`UPDATE football_grid_command_inbox SET next_retry_at = now() - interval '1 second' WHERE id = ${inbox.id}`;
    }
    expect(await footballGridRepo.leaseCommand(inbox.id, randomUUID())).not.toBeNull();
    await db`
      UPDATE football_grid_command_inbox
         SET processing_lease_until = now() - interval '1 second'
       WHERE id = ${inbox.id}
    `;
    expect(await footballGridRepo.finalizeExpiredExhaustedCommands()).toContain(runtime.matchId);
    const recovered = await footballGridService.getState(runtime.matchId, runtime.playerA);
    expect(recovered.phase).toBe('service_interruption');
    const row = await db<Array<{ status: string; pending_command_id: string | null }>>`
      SELECT i.status, gm.pending_command_id
        FROM football_grid_command_inbox i
        JOIN football_grid_matches gm ON gm.match_id = i.match_id
       WHERE i.id = ${inbox.id}
    `;
    expect(row[0]).toMatchObject({ status: 'failed', pending_command_id: null });
  });

  it('defers disconnect reconciliation behind an admitted on-time command', async (context) => {
    if (!hasRuntimeDb(context)) return;
    const runtime = await createReadyTurn('random');
    const inbox = await footballGridRepo.admitCommand({
      matchId: runtime.matchId,
      actorUserId: runtime.playerA,
      commandId: randomUUID(),
      expectedStateVersion: runtime.stateVersion,
      commandType: 'answer',
      cellIndex: 0,
      locale: 'en',
      submittedText: 'Grid Player 1',
      payloadHash: 'integration-disconnect-after-admission',
    });
    const reconciled = await footballGridService.reconcileDisconnected(runtime.matchId, runtime.playerA, 0);
    expect(reconciled.deferred).toBe(true);
    expect(reconciled.state).toMatchObject({ phase: 'turn', stateVersion: runtime.stateVersion });
    const participant = await db<Array<{ absent_since: string | null; presence_generation: string }>>`
      SELECT absent_since, presence_generation::text
        FROM football_grid_participants
       WHERE match_id = ${runtime.matchId} AND user_id = ${runtime.playerA}
    `;
    expect(participant[0]).toMatchObject({ absent_since: null, presence_generation: '0' });
    const committed = await footballGridService.recoverPendingCommand(inbox);
    expect(committed).toMatchObject({ outcome: 'correct', state: { phase: 'turn' } });
    const remainingBeforePause = Date.parse(committed.state.turnDeadlineAt ?? '') - Date.now();
    const afterCommit = await footballGridService.reconcileDisconnected(runtime.matchId, runtime.playerA, 0);
    expect(afterCommit.deferred).toBe(false);
    expect(afterCommit.state.phase).toBe('paused');
    expect(afterCommit.state.turnRemainingMs).toBeGreaterThan(15_000);
    expect(afterCommit.state.turnRemainingMs).toBeGreaterThan(remainingBeforePause - 2_500);
  });

  it('closes an expired friend lobby without reopening it on result redelivery', async (context) => {
    if (!hasRuntimeDb(context)) return;
    const players = await createUsers();
    const lobby = await lobbiesRepo.createLobbyWithMembers({
      mode: 'friendly',
      hostUserId: players[0],
      inviteCode: `G${Math.random().toString(36).slice(2, 7).toUpperCase()}`,
      gameMode: 'football_grid',
      isPublic: false,
    }, [
      { userId: players[0], isReady: true },
      { userId: players[1], isReady: true },
    ]);
    runtimeLobbyIds.push(lobby.id);
    await lobbiesRepo.setLobbyStatus(lobby.id, 'active');
    const seriesId = await footballGridRepo.createSeries({ origin: 'private', lobbyId: lobby.id });
    runtimeSeriesIds.push(seriesId);
    const match = await playWinningLine('private', seriesId, players, lobby.id);
    const window = await footballGridRepo.openRematchWindow(match.matchId);
    expect(window).not.toBeNull();
    await db`
      UPDATE football_grid_series SET rematch_expires_at = now() - interval '1 second'
       WHERE id = ${seriesId}
    `;
    await expect(footballGridRepo.offerRematch({
      matchId: match.matchId,
      userId: players[0],
      commandId: randomUUID(),
      expectedSeriesVersion: window!.seriesVersion,
      proposedPairingToken: randomUUID(),
    })).rejects.toThrow('REMATCH_EXPIRED');
    const expired = await footballGridRepo.expireRematch(seriesId, window!.seriesVersion);
    expect(expired?.lobbyId).toBe(lobby.id);
    const lobbyState = await lobbiesRepo.getById(lobby.id);
    expect(lobbyState?.status).toBe('closed');
    expect(await lobbiesRepo.countMembers(lobby.id)).toBe(2); // history retained
    expect(await lobbiesRepo.findOpenLobbyForUser(players[0])).toBeNull();
    expect(await footballGridRepo.openRematchWindow(match.matchId)).toBeNull();
    expect(await footballGridRepo.expireRematch(seriesId, window!.seriesVersion)).toBeNull();
    await expect(footballGridRepo.createSeries({ origin: 'private', lobbyId: lobby.id })).rejects.toThrow('GRID_LOBBY_START_STALE');
  });

  async function finishedFriendLobby() {
    const players = await createUsers();
    const lobby = await lobbiesRepo.createLobbyWithMembers({
      mode: 'friendly', hostUserId: players[0], gameMode: 'football_grid', isPublic: false,
      inviteCode: `G${Math.random().toString(36).slice(2, 7).toUpperCase()}`,
    }, players.map(userId => ({ userId, isReady: true })));
    runtimeLobbyIds.push(lobby.id);
    await lobbiesRepo.setLobbyStatus(lobby.id, 'active');
    const seriesId = await footballGridRepo.createSeries({ origin: 'private', lobbyId: lobby.id, format: 'single' });
    runtimeSeriesIds.push(seriesId);
    const match = await playWinningLine('private', seriesId, players, lobby.id);
    await footballGridRepo.advanceSeriesAfterGame(match.matchId);
    const window = (await footballGridRepo.openRematchWindow(match.matchId))!;
    expect(window).not.toBeNull();
    return { players, lobby, seriesId, match, window };
  }

  it('serializes expired rematch creation against cleanup without leaving an active match in a closed room', async (context) => {
    if (!hasRuntimeDb(context)) return;
    const { players, lobby, seriesId, match, window } = await finishedFriendLobby();
    const a = await footballGridRepo.offerRematch({ matchId: match.matchId, userId: players[0], commandId: randomUUID(), expectedSeriesVersion: window.seriesVersion, proposedPairingToken: randomUUID() });
    const b = await footballGridRepo.offerRematch({ matchId: match.matchId, userId: players[1], commandId: randomUUID(), expectedSeriesVersion: a.seriesVersion, proposedPairingToken: randomUUID() });
    await footballGridRepo.createPairing({ pairingToken: b.pairingToken, searchAId: seriesId, searchBId: seriesId, userAId: players[0], userBId: players[1], opponentType: 'human' });
    await db`UPDATE football_grid_series SET rematch_expires_at = now() - interval '1 second' WHERE id = ${seriesId}`;
    const [creation] = await Promise.allSettled([
      footballGridService.createMatch({ pairingToken: b.pairingToken, lobbyId: lobby.id, origin: 'private', players: b.players, openerUserId: b.players.find(p => p.seat === b.openerSeat)!.userId, seriesId, rematchOfMatchId: match.matchId, rematchIndex: b.rematchIndex }),
      footballGridRepo.expireRematch(seriesId, b.seriesVersion),
    ]);
    if (creation.status === 'fulfilled') {
      runtimeMatchIds.push(creation.value.state.matchId);
      expect((await lobbiesRepo.getById(lobby.id))?.status).toBe('active');
      expect(await footballGridRepo.hasOpenSeriesForLobby(lobby.id)).toBe(true);
    } else {
      expect(creation.reason.message).toBe('SERIES_CLOSED');
      expect((await lobbiesRepo.getById(lobby.id))?.status).toBe('closed');
      expect(await footballGridRepo.hasOpenSeriesForLobby(lobby.id)).toBe(false);
    }
    expect(await lobbiesRepo.countMembers(lobby.id)).toBe(2);
  });

  it('commits lobby activation with match creation and rejects a stale second start', async (context) => {
    if (!hasRuntimeDb(context)) return;
    const players = await createUsers();
    const lobby = await lobbiesRepo.createLobbyWithMembers({
      mode: 'friendly',
      hostUserId: players[0],
      inviteCode: `S${Math.random().toString(36).slice(2, 7).toUpperCase()}`,
      gameMode: 'football_grid',
      isPublic: false,
    }, [
      { userId: players[0], isReady: true },
      { userId: players[1], isReady: true },
    ]);
    runtimeLobbyIds.push(lobby.id);
    const firstPairing = randomUUID();
    await footballGridRepo.createPairing({
      pairingToken: firstPairing,
      searchAId: lobby.id,
      searchBId: lobby.id,
      userAId: players[0],
      userBId: players[1],
      opponentType: 'human',
    });
    const created = await footballGridService.createMatch({
      seriesFormat: 'single',
      pairingToken: firstPairing,
      lobbyId: lobby.id,
      origin: 'private',
      players: [{ userId: players[0], seat: 1 }, { userId: players[1], seat: 2 }],
      openerUserId: players[0],
      afterCreateInTx: async (tx) => {
        const activated = await tx.unsafe<Array<{ id: string }>>(
          `UPDATE lobbies SET status = 'active'
            WHERE id = $1 AND status = 'waiting' RETURNING id`,
          [lobby.id],
        );
        if (!activated[0]) throw new Error('GRID_LOBBY_START_STALE');
      },
    });
    runtimeMatchIds.push(created.state.matchId);
    expect((await lobbiesRepo.getById(lobby.id))?.status).toBe('active');

    const stalePairing = randomUUID();
    await footballGridRepo.createPairing({
      pairingToken: stalePairing,
      searchAId: lobby.id,
      searchBId: lobby.id,
      userAId: players[0],
      userBId: players[1],
      opponentType: 'human',
    });
    await expect(footballGridService.createMatch({
      seriesFormat: 'single',
      pairingToken: stalePairing,
      lobbyId: lobby.id,
      origin: 'private',
      players: [{ userId: players[0], seat: 1 }, { userId: players[1], seat: 2 }],
      openerUserId: players[1],
      afterCreateInTx: async (tx) => {
        const activated = await tx.unsafe<Array<{ id: string }>>(
          `UPDATE lobbies SET status = 'active'
            WHERE id = $1 AND status = 'waiting' RETURNING id`,
          [lobby.id],
        );
        if (!activated[0]) throw new Error('GRID_LOBBY_START_STALE');
      },
    })).rejects.toThrow('GRID_ACTIVE_SESSION_CONFLICT');
    const rolledBack = await db<Array<{ found: boolean }>>`
      SELECT EXISTS (
        SELECT 1 FROM football_grid_matches WHERE pairing_token = ${stalePairing}
      ) AS found
    `;
    expect(rolledBack[0].found).toBe(false);
  });

  it('rolls back match creation when recovery has already failed the pairing claim', async (context) => {
    if (!hasRuntimeDb(context)) return;
    const players = await createUsers();
    const pairingToken = randomUUID();
    await footballGridRepo.createPairing({
      pairingToken,
      searchAId: randomUUID(),
      searchBId: randomUUID(),
      userAId: players[0],
      userBId: players[1],
      opponentType: 'human',
    });
    expect(await footballGridRepo.heartbeatPairing(pairingToken)).toBe(true);
    await footballGridRepo.markPairingFailed(pairingToken, 'forced_recovery_race');
    expect(await footballGridRepo.heartbeatPairing(pairingToken)).toBe(false);

    await expect(footballGridService.createMatch({
      seriesFormat: 'single',
      pairingToken,
      origin: 'random',
      players: [{ userId: players[0], seat: 1 }, { userId: players[1], seat: 2 }],
      openerUserId: players[0],
    })).rejects.toThrow('GRID_PAIRING_CLAIM_LOST');

    const [result] = await db<Array<{ grid_matches: number; base_matches: number }>>`
      SELECT
        (SELECT count(*)::int FROM football_grid_matches WHERE pairing_token = ${pairingToken}) AS grid_matches,
        (SELECT count(*)::int FROM matches m
          WHERE EXISTS (
            SELECT 1 FROM football_grid_matches gm
             WHERE gm.match_id = m.id AND gm.pairing_token = ${pairingToken}
          )) AS base_matches
    `;
    expect(result).toEqual({ grid_matches: 0, base_matches: 0 });
  });

  it('best of 3: game 1 settles as in progress, game 2 is dealt with the other opener, a forfeit decides and pays once', async (context) => {
    if (!hasRuntimeDb(context)) return;
    const game1 = await playWinningLine('random', undefined, undefined, undefined, 'bo3');
    const info1 = await footballGridRepo.getSeriesInfoForMatch(game1.matchId);
    expect(info1).toMatchObject({ format: 'bo3', gameIndex: 1, targetWins: 2, finished: false });

    const advance = await footballGridRepo.advanceSeriesAfterGame(game1.matchId);
    expect(advance.kind).toBe('continued');
    if (advance.kind !== 'continued') return;
    expect(advance.pairingToken).toBeTruthy();
    expect(advance.openerSeat).toBe(2);
    expect(advance.rematchIndex).toBe(1);

    // Until the next game commits, a failure can still close on this game.
    expect((await footballGridSettlementService.settleMatch(game1.matchId)).size).toBe(0);

    await footballGridRepo.createPairing({
      pairingToken: advance.pairingToken!,
      searchAId: advance.seriesId,
      searchBId: advance.seriesId,
      userAId: game1.playerA,
      userBId: game1.playerB,
      opponentType: 'human',
    });
    const game2 = (await footballGridService.createMatch({
      pairingToken: advance.pairingToken!,
      lobbyId: null,
      origin: 'random',
      theme: advance.theme,
      players: advance.players.map((player) => ({ userId: player.userId, seat: player.seat })),
      openerUserId: advance.players.find((player) => player.seat === advance.openerSeat)!.userId,
      seriesId: advance.seriesId,
      rematchOfMatchId: game1.matchId,
      rematchIndex: advance.rematchIndex,
    })).state;
    runtimeMatchIds.push(game2.matchId);
    expect(game2.openerUserId).toBe(game1.playerB);
    const rewards1 = await footballGridSettlementService.settleMatch(game1.matchId);
    expect(rewards1.get(game1.playerA)).toMatchObject({ xp: 0, coins: 0, tp: 0, coinEligibilityReason: 'series_in_progress' });
    expect(rewards1.get(game1.playerB)).toMatchObject({ xp: 0, coins: 0, tp: 0, tpEligibilityReason: 'series_in_progress' });

    // The fixture release holds a single board, so the pack-exhausted fallback deals it again.
    const info2 = await footballGridRepo.getSeriesInfoForMatch(game2.matchId);
    expect(info2).toMatchObject({ gameIndex: 2, finished: false, draws: 0 });
    expect(info2?.wins[game1.playerA]).toBe(1);
    expect(info2?.wins[game1.playerB]).toBe(0);

    // A replay of the advance for game 1 reports the already-dealt game 2.
    const replay = await footballGridRepo.advanceSeriesAfterGame(game1.matchId);
    expect(replay).toMatchObject({ kind: 'continued', nextMatchId: game2.matchId });

    const forfeited = await footballGridService.forfeit({
      matchId: game2.matchId, userId: game1.playerB, expectedStateVersion: game2.stateVersion,
    });
    expect(forfeited.phase).toBe('terminal');
    const closed = await footballGridRepo.advanceSeriesAfterGame(game2.matchId);
    expect(closed).toMatchObject({ kind: 'closed', winnerUserId: game1.playerA, alreadyRecorded: false });
    const info3 = await footballGridRepo.getSeriesInfoForMatch(game2.matchId);
    expect(info3).toMatchObject({ finished: true, winnerUserId: game1.playerA });

    // The deciding game settles for the series; a forfeit pays no coins, like a single match.
    const rewards2 = await footballGridSettlementService.settleMatch(game2.matchId);
    expect(rewards2.get(game1.playerA)).toMatchObject({ coins: 0, coinEligibilityReason: 'forfeit_no_coins' });
    expect(rewards2.get(game1.playerA)?.xp).toBeGreaterThan(0);
    expect(rewards2.get(game1.playerB)).toMatchObject({ coins: 0, tp: 0 });
    expect(await footballGridRepo.advanceSeriesAfterGame(game2.matchId)).toMatchObject({ kind: 'closed', alreadyRecorded: true });
  });

  /** A series one board in (the first player leads 1-0), its second board dealt and nobody on it yet. */
  async function secondBoard() {
    const first = await playWinningLine('random', undefined, undefined, undefined, 'bo3');
    const advance = await footballGridRepo.advanceSeriesAfterGame(first.matchId);
    if (advance.kind !== 'continued') throw new Error('the series did not go on');
    await footballGridRepo.createPairing({
      pairingToken: advance.pairingToken!, searchAId: advance.seriesId, searchBId: advance.seriesId,
      userAId: first.playerA, userBId: first.playerB, opponentType: 'human',
    });
    const board = (await footballGridService.createMatch({
      pairingToken: advance.pairingToken!, lobbyId: null, origin: 'random', theme: advance.theme,
      players: advance.players.map((player) => ({ userId: player.userId, seat: player.seat })),
      openerUserId: first.playerB, seriesId: advance.seriesId, rematchOfMatchId: first.matchId, rematchIndex: advance.rematchIndex,
    })).state;
    runtimeMatchIds.push(board.matchId);
    return { ...first, board };
  }
  const pastDeadline = (matchId: string) => db`UPDATE football_grid_matches SET phase_deadline_at = now() - interval '1 second' WHERE match_id = ${matchId}`;

  describe('a player who walks out between the boards of a series', () => {
    it('loses it to the one who came to the next board, whoever led', async (context) => {
      if (!hasRuntimeDb(context)) return;
      const { board, playerA, playerB } = await secondBoard();
      const here = await footballGridService.acknowledgeHandoff({ matchId: board.matchId, userId: playerB, expectedStateVersion: board.stateVersion });
      await pastDeadline(board.matchId);
      const { state } = await footballGridService.handlePhaseDeadline(board.matchId, here.stateVersion);
      expect(state).toMatchObject({ phase: 'terminal', winnerUserId: playerB, completionReason: 'disconnect_timeout' });
      expect(await footballGridRepo.advanceSeriesAfterGame(board.matchId)).toMatchObject({ kind: 'closed', winnerUserId: playerB });
      expect(playerA).not.toBe(playerB);
    });

    it('also when they never got ready, and when their late "ready" is what closes it', async (context) => {
      if (!hasRuntimeDb(context)) return;
      const { board, playerA, playerB } = await secondBoard();
      let state = board;
      for (const userId of [playerA, playerB]) state = await footballGridService.acknowledgeHandoff({ matchId: board.matchId, userId, expectedStateVersion: state.stateVersion });
      state = await footballGridService.markReady({ matchId: board.matchId, userId: playerA, commandId: randomUUID(), expectedStateVersion: state.stateVersion });
      await pastDeadline(board.matchId);
      state = await footballGridService.markReady({ matchId: board.matchId, userId: playerB, commandId: randomUUID(), expectedStateVersion: state.stateVersion });
      expect(state).toMatchObject({ phase: 'terminal', winnerUserId: playerA, completionReason: 'disconnect_timeout' });
    });

    it('nobody wins when neither came', async (context) => {
      if (!hasRuntimeDb(context)) return;
      const { board } = await secondBoard();
      await pastDeadline(board.matchId);
      const { state } = await footballGridService.handlePhaseDeadline(board.matchId, board.stateVersion);
      expect(state).toMatchObject({ phase: 'terminal', winnerUserId: null, completionReason: 'loading_no_show' });
    });
  });

  describe("a best of 3 on the players' record pages", () => {
    const record = async (userId: string) => {
      const { playHistoryRepo } = await import('../../src/modules/play/play.history.repo.js');
      const { HISTORY_GAMES } = await import('../../src/modules/play/play.history.rules.js');
      return (await playHistoryRepo.versus(userId, HISTORY_GAMES['mini-football-grid'])).rows
        .map(({ mode, outcome, walkedOut, place, opponentId }) => ({ mode, outcome, walkedOut, place, opponentId }));
    };

    it('is one match, counted once it is over, for whoever won the series', async (context) => {
      if (!hasRuntimeDb(context)) return;
      const { board, playerA, playerB } = await secondBoard();
      // The leader is one board up: nothing is won yet.
      expect(await record(playerA)).toEqual([]);
      const over = await footballGridService.forfeit({ matchId: board.matchId, userId: playerA, expectedStateVersion: board.stateVersion });
      expect(over.phase).toBe('terminal');
      await footballGridRepo.advanceSeriesAfterGame(board.matchId);
      expect(await record(playerA)).toEqual([{ mode: 'online', outcome: 'loss', walkedOut: true, place: 2, opponentId: playerB }]);
      expect(await record(playerB)).toEqual([{ mode: 'online', outcome: 'win', walkedOut: false, place: 1, opponentId: playerA }]);
      // A rematch being offered does not make it any less over.
      await db`UPDATE football_grid_series SET status = 'rematch_pending', rematch_expires_at = now() + interval '30 seconds' WHERE current_match_id = ${board.matchId}`;
      expect(await record(playerB)).toMatchObject([{ outcome: 'win' }]);
    });

    it('is no match when it was called off, and a single game still counts by itself', async (context) => {
      if (!hasRuntimeDb(context)) return;
      const { board, playerA } = await secondBoard();
      await pastDeadline(board.matchId);
      await footballGridService.handlePhaseDeadline(board.matchId, board.stateVersion);
      await footballGridRepo.advanceSeriesAfterGame(board.matchId);
      expect(await record(playerA)).toEqual([]);
      const single = await playWinningLine('random');
      await footballGridRepo.advanceSeriesAfterGame(single.matchId);
      expect(await record(single.playerA)).toMatchObject([{ outcome: 'win' }]);
    });
  });

  /** A first board just dealt from two searches, nobody on it yet. */
  async function justPaired(seriesFormat: 'single' | 'bo3' = 'bo3') {
    const [playerA, playerB] = await createUsers();
    const pairingToken = randomUUID();
    const searchAId = randomUUID();
    const searchBId = randomUUID();
    await footballGridRepo.createPairing({ pairingToken, searchAId, searchBId, userAId: playerA, userBId: playerB, opponentType: 'human' });
    const board = (await footballGridService.createMatch({
      seriesFormat, pairingToken, origin: 'random', players: [{ userId: playerA, seat: 1 }, { userId: playerB, seat: 2 }], openerUserId: playerA,
    })).state;
    runtimeMatchIds.push(board.matchId);
    return { board, playerA, playerB, searchAId, searchBId };
  }

  describe('a search cancelled just as it found a match', () => {
    it('is a match that never started, not a forfeit', async (context) => {
      if (!hasRuntimeDb(context)) return;
      const { board, playerA, playerB } = await justPaired();
      await footballGridService.acknowledgeHandoff({ matchId: board.matchId, userId: playerB, expectedStateVersion: board.stateVersion });
      const state = await footballGridService.forfeit({ matchId: board.matchId, userId: playerA, expectedStateVersion: board.stateVersion });
      expect(state).toMatchObject({ phase: 'terminal', winnerUserId: null, completionReason: 'loading_no_show' });
      expect(await footballGridRepo.advanceSeriesAfterGame(board.matchId)).toMatchObject({ kind: 'closed', winnerUserId: null });
    });

    it('a player who had already opened it, or is in a running series, still forfeits', async (context) => {
      if (!hasRuntimeDb(context)) return;
      const opened = await justPaired();
      await footballGridService.acknowledgeHandoff({ matchId: opened.board.matchId, userId: opened.playerA, expectedStateVersion: opened.board.stateVersion });
      expect(await footballGridService.forfeit({ matchId: opened.board.matchId, userId: opened.playerA, expectedStateVersion: opened.board.stateVersion }))
        .toMatchObject({ winnerUserId: opened.playerB, completionReason: 'forfeit' });
      const running = await secondBoard();
      expect(await footballGridService.forfeit({ matchId: running.board.matchId, userId: running.playerA, expectedStateVersion: running.board.stateVersion }))
        .toMatchObject({ winnerUserId: running.playerB, completionReason: 'forfeit' });
    });

    it('what a cancelled search left behind ends only a match its player never opened', async (context) => {
      if (!hasRuntimeDb(context)) return;
      const io = { to: () => ({ emit: () => undefined }), in: () => ({ fetchSockets: async () => [] }) } as unknown as Parameters<typeof footballGridRealtimeService.handleForfeit>[0];
      const leftover = (matchId: string, userId: string, stateVersion: number) => footballGridRealtimeService.handleForfeit(
        io, { data: { user: { id: userId } }, emit: () => undefined } as never,
        { matchId, commandId: randomUUID(), expectedStateVersion: stateVersion, onlyIfUnopened: true },
      );
      // Opened in one tab, then the other tab's late cancel: the match goes on.
      const opened = await justPaired();
      await footballGridService.acknowledgeHandoff({ matchId: opened.board.matchId, userId: opened.playerA, expectedStateVersion: opened.board.stateVersion });
      await leftover(opened.board.matchId, opened.playerA, opened.board.stateVersion);
      expect(await footballGridRepo.loadState(opened.board.matchId)).toMatchObject({ phase: 'handoff', winnerUserId: null });
      // It names its search: another tab's match, though unopened, is not it.
      const others = await justPaired();
      await footballGridRealtimeService.handleForfeit(io, { data: { user: { id: others.playerA } }, emit: () => undefined } as never, {
        matchId: others.board.matchId, commandId: randomUUID(), expectedStateVersion: others.board.stateVersion, onlyIfUnopened: true, searchId: randomUUID(),
      });
      expect(await footballGridRepo.loadState(others.board.matchId)).toMatchObject({ phase: 'handoff' });
      const unopened = await justPaired();
      await leftover(unopened.board.matchId, unopened.playerA, unopened.board.stateVersion);
      expect(await footballGridRepo.loadState(unopened.board.matchId)).toMatchObject({ phase: 'terminal', winnerUserId: null, completionReason: 'loading_no_show' });
    });

    it('announced again by the recovery loop, a match of a cancelled search is called off instead', async (context) => {
      if (!hasRuntimeDb(context)) return;
      const heard: string[] = [];
      const io = { to: () => ({ emit: (event: string) => { heard.push(event); } }), in: () => ({ fetchSockets: async () => [] }) } as unknown as Parameters<typeof footballGridRealtimeService.redeliverHandoff>[0];
      const cancelled = await import('../../src/realtime/services/cancelled-search.js');
      const { board, playerA } = await justPaired();
      const own = await footballGridRepo.getSearchOfMatch(board.matchId, playerA);
      const marked = vi.spyOn(cancelled, 'isSearchCancelled').mockImplementation(async (searchId) => searchId === own);
      try {
        await footballGridRealtimeService.redeliverHandoff(io, board.matchId);
        expect(await footballGridRepo.loadState(board.matchId)).toMatchObject({ phase: 'terminal', winnerUserId: null, completionReason: 'loading_no_show' });
        expect(heard).not.toContain('grid:match_found');
        const other = await justPaired();
        await footballGridRealtimeService.redeliverHandoff(io, other.board.matchId);
        expect(await footballGridRepo.loadState(other.board.matchId)).toMatchObject({ phase: 'handoff' });
        expect(heard).toContain('grid:match_found');
      } finally {
        marked.mockRestore();
      }
    });

    it('searching again calls off a first board against a bot, never the next board of a running series', async (context) => {
      if (!hasRuntimeDb(context)) return;
      const asBot = (matchId: string, userId: string) => db`UPDATE football_grid_participants SET is_bot = true WHERE match_id = ${matchId} AND user_id = ${userId}`;
      const running = await secondBoard();
      await asBot(running.board.matchId, running.playerA);
      expect(await footballGridService.resolveStaleMatchOnSearchStart({ matchId: running.board.matchId, userId: running.playerB })).toBe('resumable');
      expect(await footballGridRepo.loadState(running.board.matchId)).toMatchObject({ phase: 'handoff' });
      const first = await justPaired();
      await asBot(first.board.matchId, first.playerB);
      expect(await footballGridService.resolveStaleMatchOnSearchStart({ matchId: first.board.matchId, userId: first.playerA })).toBe('cancelled');
    });

    it('the cancel itself calls the match off, only for the search it belongs to', async (context) => {
      if (!hasRuntimeDb(context)) return;
      const { board, playerA, playerB, searchAId, searchBId } = await justPaired();
      expect(await footballGridService.callOffForCancelledSearch({ userId: playerA, searchId: randomUUID() })).toBeNull();
      expect(await footballGridService.callOffForCancelledSearch({ userId: playerA, searchId: searchBId })).toBeNull();
      await footballGridService.acknowledgeHandoff({ matchId: board.matchId, userId: playerB, expectedStateVersion: board.stateVersion });
      expect(await footballGridService.callOffForCancelledSearch({ userId: playerB, searchId: searchBId })).toBeNull();
      // The id it was restored from is that search too.
      const old = randomUUID();
      expect(await footballGridService.callOffForCancelledSearch({ userId: playerA, searchId: old, sameSearch: async (a, b) => a === searchAId && b === old }))
        .toMatchObject({ matchId: board.matchId, phase: 'terminal', winnerUserId: null, completionReason: 'loading_no_show' });
    });
  });

  describe('two players drop one after the other', () => {
    const msLeft = (state: { reconnectDeadlineAt?: string | null }) => Date.parse(String(state.reconnectDeadlineAt)) - Date.now();
    const goneFor = (matchId: string, userId: string, seconds: number) => db`
      UPDATE football_grid_participants SET absent_since = now() - make_interval(secs => ${seconds}) WHERE match_id = ${matchId} AND user_id = ${userId}`;

    it('when the first is back, the second gets their own 30 seconds, not what was left of the first', async (context) => {
      if (!hasRuntimeDb(context)) return;
      const { matchId, playerA, playerB } = await createReadyTurn('random');
      await footballGridService.markDisconnected(matchId, playerA, 0);
      await goneFor(matchId, playerA, 20);
      await db`UPDATE football_grid_matches SET phase_deadline_at = now() + interval '10 seconds', reconnect_deadline_at = now() + interval '10 seconds' WHERE match_id = ${matchId}`;
      await footballGridService.markDisconnected(matchId, playerB, 0);
      const back = await footballGridService.markReconnected(matchId, playerA);
      expect(back.phase).toBe('paused');
      expect(msLeft(back)).toBeGreaterThan(25_000);
      expect(msLeft(back)).toBeLessThanOrEqual(30_500);
      expect(back.phaseDeadlineAt).toBe(back.reconnectDeadlineAt);
      const resumed = await footballGridService.markReconnected(matchId, playerB);
      expect(resumed.phase).toBe('turn');
    });

    it('when the second is back, the first is still judged on their own window', async (context) => {
      if (!hasRuntimeDb(context)) return;
      const { matchId, playerA, playerB } = await createReadyTurn('random');
      await footballGridService.markDisconnected(matchId, playerA, 0);
      await goneFor(matchId, playerA, 20);
      await db`UPDATE football_grid_matches SET phase_deadline_at = now() + interval '10 seconds', reconnect_deadline_at = now() + interval '10 seconds' WHERE match_id = ${matchId}`;
      await footballGridService.markDisconnected(matchId, playerB, 0);
      const back = await footballGridService.markReconnected(matchId, playerB);
      expect(back.phase).toBe('paused');
      expect(msLeft(back)).toBeGreaterThan(7_000);
      expect(msLeft(back)).toBeLessThanOrEqual(10_500);
    });

    it('never gives more than what is left of their allowance', async (context) => {
      if (!hasRuntimeDb(context)) return;
      const { matchId, playerA, playerB } = await createReadyTurn('random');
      await db`UPDATE football_grid_participants SET pause_budget_remaining_ms = 12000 WHERE match_id = ${matchId} AND user_id = ${playerB}`;
      await footballGridService.markDisconnected(matchId, playerA, 0);
      await footballGridService.markDisconnected(matchId, playerB, 0);
      const back = await footballGridService.markReconnected(matchId, playerA);
      expect(msLeft(back)).toBeLessThanOrEqual(12_500);
      expect(msLeft(back)).toBeGreaterThan(8_000);
    });
  });

  it('best of 3: the next game is not redelivered while the finished board is still being shown', async (context) => {
    if (!hasRuntimeDb(context)) return;
    const game1 = await playWinningLine('random', undefined, undefined, undefined, 'bo3');
    const advance = await footballGridRepo.advanceSeriesAfterGame(game1.matchId);
    if (advance.kind !== 'continued') throw new Error('expected the series to continue');
    await footballGridRepo.createPairing({
      pairingToken: advance.pairingToken!,
      searchAId: advance.seriesId,
      searchBId: advance.seriesId,
      userAId: game1.playerA,
      userBId: game1.playerB,
      opponentType: 'human',
    });
    const game2 = (await footballGridService.createMatch({
      pairingToken: advance.pairingToken!,
      lobbyId: null,
      origin: 'random',
      theme: advance.theme,
      players: advance.players.map((player) => ({ userId: player.userId, seat: player.seat })),
      openerUserId: advance.players.find((player) => player.seat === advance.openerSeat)!.userId,
      seriesId: advance.seriesId,
      rematchOfMatchId: game1.matchId,
      rematchIndex: advance.rematchIndex,
    })).state;
    runtimeMatchIds.push(game2.matchId);
    expect(game2.phase).toBe('handoff');

    // Game 1 ended a moment ago: its winning line and score are on screen, so game 2 waits.
    expect(await footballGridRepo.listPendingHandoffMatchIds(1_000)).not.toContain(game2.matchId);
    // Once the announcement is due, an unacknowledged handoff is redelivered as before.
    expect(await footballGridRepo.listPendingHandoffMatchIds(1_000, null, 0)).toContain(game2.matchId);
    await db`UPDATE football_grid_matches SET ended_at = now() - interval '1 minute' WHERE match_id = ${game1.matchId}`;
    expect(await footballGridRepo.listPendingHandoffMatchIds(1_000)).toContain(game2.matchId);
  });


  describe('"Prove it" challenge (FOOTBALL_GRID_CHALLENGE_ENABLED)', () => {
    /** Runs with the trial switched on and footballers the quiz can ask about; restores both afterwards. */
    async function withChallenges(run: () => Promise<void>): Promise<void> {
      runtimeConfig.FOOTBALL_GRID_CHALLENGE_ENABLED = true;
      await db`UPDATE football_players SET nationality = 'Nigeria', position_group = 'MID', date_of_birth = '1973-08-14' WHERE id = ANY(${PLAYER_IDS}::uuid[])`;
      try {
        await run();
      } finally {
        runtimeConfig.FOOTBALL_GRID_CHALLENGE_ENABLED = false;
        await db`UPDATE football_players SET nationality = NULL, position_group = NULL, date_of_birth = NULL WHERE id = ANY(${PLAYER_IDS}::uuid[])`;
      }
    }
    const answer = (matchId: string, userId: string, version: number, cellIndex: number, text: string) =>
      footballGridService.submitAnswer({ matchId, userId, commandId: randomUUID(), expectedStateVersion: version, cellIndex, text, locale: 'en' });
    const challengeRows = (matchId: string) => db<Array<{ outcome: string; answer_key: number[]; picks: Array<number | null> | null; cell_index: number; pending_win: boolean }>>`
      SELECT outcome, answer_key, picks, cell_index, pending_win FROM football_grid_challenges WHERE match_id = ${matchId}`;
    /** Player A takes cells 0 and 1, player B misses twice; A is to move and cell 2 wins the top row. */
    async function beforeWinningAnswer() {
      const runtime = await createReadyTurn('private');
      let version = runtime.stateVersion;
      for (const cell of [0, 1]) {
        version = (await answer(runtime.matchId, runtime.playerA, version, cell, `Grid Player ${cell + 1}`)).state.stateVersion;
        version = (await answer(runtime.matchId, runtime.playerB, version, 8 - cell, `Definitely Missing ${cell}`)).state.stateVersion;
      }
      return { ...runtime, version };
    }

    it('a failed challenge clears the square, frees its footballer and spends the one challenge', async (context) => {
      if (!hasRuntimeDb(context)) return;
      await withChallenges(async () => {
        const runtime = await createReadyTurn('private');
        const claimed = await answer(runtime.matchId, runtime.playerA, runtime.stateVersion, 0, 'Grid Player 1');
        expect(claimed.state.players.map((player) => player.challengeAvailable)).toEqual([true, true]);
        // The claimant cannot challenge their own answer.
        await expect(footballGridService.callChallenge({ matchId: runtime.matchId, userId: runtime.playerA, expectedStateVersion: claimed.state.stateVersion }))
          .rejects.toMatchObject({ details: { gridCode: 'CHALLENGE_UNAVAILABLE' } });

        const quiz = await footballGridService.callChallenge({ matchId: runtime.matchId, userId: runtime.playerB, expectedStateVersion: claimed.state.stateVersion });
        expect(quiz.challenge).toMatchObject({ status: 'quiz', byUserId: runtime.playerB, targetUserId: runtime.playerA, cellIndex: 0, pendingWin: false, playerName: 'Grid Player 1' });
        expect(quiz.challenge?.questions).toHaveLength(2);
        // The answer key is stored, never sent.
        expect(JSON.stringify(quiz)).not.toContain('answer_key');
        expect(quiz.challenge).not.toHaveProperty('correct');
        const [pending] = await challengeRows(runtime.matchId);
        expect(pending).toMatchObject({ outcome: 'pending', cell_index: 0, pending_win: false });
        expect(pending.answer_key).toHaveLength(2);
        // The board is frozen while the quiz runs.
        await expect(answer(runtime.matchId, runtime.playerB, quiz.stateVersion, 5, 'Grid Player 6')).rejects.toMatchObject({ details: { gridCode: 'CHALLENGE_PENDING' } });
        // Only the challenged player answers.
        await expect(footballGridService.answerChallenge({ matchId: runtime.matchId, userId: runtime.playerB, expectedStateVersion: quiz.stateVersion, picks: pending.answer_key }))
          .rejects.toMatchObject({ details: { gridCode: 'NO_CHALLENGE' } });

        const wrongPicks = pending.answer_key.map((right) => (right + 1) % 4);
        const failed = await footballGridService.answerChallenge({ matchId: runtime.matchId, userId: runtime.playerA, expectedStateVersion: quiz.stateVersion, picks: wrongPicks });
        expect(failed.challenge).toMatchObject({ status: 'resolved', outcome: 'failed', picks: wrongPicks, correct: pending.answer_key });
        expect(failed.claims).toHaveLength(0);
        expect(failed.currentPlayerUserId).toBe(runtime.playerB);
        expect(await db`SELECT 1 FROM football_grid_claims WHERE match_id = ${runtime.matchId}`).toHaveLength(0);
        expect((await challengeRows(runtime.matchId))[0]).toMatchObject({ outcome: 'failed', picks: wrongPicks });

        // Reloaded from the database: the challenge is spent for B, still there for A, and the result is kept.
        const reloaded = await footballGridService.getState(runtime.matchId, runtime.playerB);
        expect(reloaded.players.find((player) => player.userId === runtime.playerB)?.challengeAvailable).toBe(false);
        expect(reloaded.players.find((player) => player.userId === runtime.playerA)?.challengeAvailable).toBe(true);
        expect(reloaded.challenge).toMatchObject({ status: 'resolved', outcome: 'failed' });

        // The cleared footballer can be named again, by either player.
        const retaken = await answer(runtime.matchId, runtime.playerB, failed.stateVersion, 0, 'Grid Player 1');
        expect(retaken.outcome).toBe('correct');
        expect(retaken.state.claims).toMatchObject([{ cellIndex: 0, claimantUserId: runtime.playerB }]);
        // A now has B's answer to doubt; B has nothing left.
        const second = await footballGridService.callChallenge({ matchId: runtime.matchId, userId: runtime.playerA, expectedStateVersion: retaken.state.stateVersion });
        expect(second.challenge).toMatchObject({ status: 'quiz', byUserId: runtime.playerA, targetUserId: runtime.playerB });
      });
    });

    it('a board-winning answer waits for the rival; proved, it wins the board', async (context) => {
      if (!hasRuntimeDb(context)) return;
      await withChallenges(async () => {
        const runtime = await beforeWinningAnswer();
        const winning = await answer(runtime.matchId, runtime.playerA, runtime.version, 2, 'Grid Player 3');
        expect(winning.outcome).toBe('correct');
        expect(winning.state.phase).toBe('turn');
        expect(winning.state.challenge).toMatchObject({ status: 'window', byUserId: runtime.playerB, targetUserId: runtime.playerA, cellIndex: 2, pendingWin: true });
        expect(await db`SELECT 1 FROM football_grid_claims WHERE match_id = ${runtime.matchId}`).toHaveLength(3);

        const quiz = await footballGridService.callChallenge({ matchId: runtime.matchId, userId: runtime.playerB, expectedStateVersion: winning.state.stateVersion });
        expect(quiz.challenge).toMatchObject({ status: 'quiz', pendingWin: true, playerName: 'Grid Player 3' });
        const [pending] = await challengeRows(runtime.matchId);
        const proved = await footballGridService.answerChallenge({ matchId: runtime.matchId, userId: runtime.playerA, expectedStateVersion: quiz.stateVersion, picks: pending.answer_key });
        expect(proved.phase).toBe('terminal');
        expect(proved.winnerUserId).toBe(runtime.playerA);
        expect(proved.completionReason).toBe('line');
        expect(proved.challenge).toMatchObject({ status: 'resolved', outcome: 'passed' });
        expect((await challengeRows(runtime.matchId))[0]).toMatchObject({ outcome: 'passed', pending_win: true });
        // The finished game settles like any other win.
        await footballGridRepo.advanceSeriesAfterGame(runtime.matchId);
        expect((await footballGridSettlementService.settleMatch(runtime.matchId)).has(runtime.playerA)).toBe(true);
      });
    });

    it('an unused window, or the rival letting it stand, decides the board', async (context) => {
      if (!hasRuntimeDb(context)) return;
      await withChallenges(async () => {
        const waived = await beforeWinningAnswer();
        const open = await answer(waived.matchId, waived.playerA, waived.version, 2, 'Grid Player 3');
        await expect(footballGridService.waiveChallenge({ matchId: waived.matchId, userId: waived.playerA, expectedStateVersion: open.state.stateVersion }))
          .rejects.toMatchObject({ details: { gridCode: 'NO_CHALLENGE' } });
        const stood = await footballGridService.waiveChallenge({ matchId: waived.matchId, userId: waived.playerB, expectedStateVersion: open.state.stateVersion });
        expect(stood).toMatchObject({ phase: 'terminal', winnerUserId: waived.playerA, completionReason: 'line' });
        expect(stood.challenge ?? null).toBeNull();
        expect(await challengeRows(waived.matchId)).toHaveLength(0);

        const lapsed = await beforeWinningAnswer();
        const window = await answer(lapsed.matchId, lapsed.playerA, lapsed.version, 2, 'Grid Player 3');
        await db`UPDATE football_grid_matches SET phase_deadline_at = now() - interval '1 second', turn_deadline_at = now() - interval '1 second' WHERE match_id = ${lapsed.matchId}`;
        const expired = await footballGridService.handlePhaseDeadline(lapsed.matchId, window.state.stateVersion, true);
        expect(expired.turnResolution).toBeNull();
        expect(expired.state).toMatchObject({ phase: 'terminal', winnerUserId: lapsed.playerA, completionReason: 'line' });
      });
    });

    it('a quiz that runs out of time clears the square and is recorded as a timeout', async (context) => {
      if (!hasRuntimeDb(context)) return;
      await withChallenges(async () => {
        const runtime = await beforeWinningAnswer();
        const window = await answer(runtime.matchId, runtime.playerA, runtime.version, 2, 'Grid Player 3');
        const quiz = await footballGridService.callChallenge({ matchId: runtime.matchId, userId: runtime.playerB, expectedStateVersion: window.state.stateVersion });
        await db`UPDATE football_grid_matches SET phase_deadline_at = now() - interval '1 second', turn_deadline_at = now() - interval '1 second' WHERE match_id = ${runtime.matchId}`;
        const expired = await footballGridService.handlePhaseDeadline(runtime.matchId, quiz.stateVersion, true);
        expect(expired.turnResolution).toBeNull();
        expect(expired.state.phase).toBe('turn');
        expect(expired.state.winnerUserId).toBeNull();
        expect(expired.state.challenge).toMatchObject({ status: 'resolved', outcome: 'timeout', picks: null });
        expect(expired.state.claims.map((claim) => claim.cellIndex)).toEqual([0, 1]);
        expect(expired.state.currentPlayerUserId).toBe(runtime.playerB);
        expect(expired.state.players.every((player) => player.noActionTimeouts === 0)).toBe(true);
        expect((await challengeRows(runtime.matchId))[0]).toMatchObject({ outcome: 'timeout', picks: null });
        // A forfeit after that still ends the match cleanly.
        const done = await footballGridService.forfeit({ matchId: runtime.matchId, userId: runtime.playerB, expectedStateVersion: expired.state.stateVersion });
        expect(done).toMatchObject({ phase: 'terminal', winnerUserId: runtime.playerA });
      });
    });

    it('a match that ends mid-quiz voids the undecided challenge', async (context) => {
      if (!hasRuntimeDb(context)) return;
      await withChallenges(async () => {
        const runtime = await createReadyTurn('private');
        const claimed = await answer(runtime.matchId, runtime.playerA, runtime.stateVersion, 0, 'Grid Player 1');
        const quiz = await footballGridService.callChallenge({ matchId: runtime.matchId, userId: runtime.playerB, expectedStateVersion: claimed.state.stateVersion });
        const done = await footballGridService.forfeit({ matchId: runtime.matchId, userId: runtime.playerA, expectedStateVersion: quiz.stateVersion });
        expect(done.phase).toBe('terminal');
        expect(done.challenge ?? null).toBeNull();
        expect((await challengeRows(runtime.matchId))[0]).toMatchObject({ outcome: 'void' });
        expect(await db`SELECT 1 FROM football_grid_claims WHERE match_id = ${runtime.matchId}`).toHaveLength(1);
      });
    });

    it('one answer at a time: each is judged at once, kept on reload, and the record closes with the picks', async (context) => {
      if (!hasRuntimeDb(context)) return;
      await withChallenges(async () => {
        const runtime = await createReadyTurn('private');
        const claimed = await answer(runtime.matchId, runtime.playerA, runtime.stateVersion, 0, 'Grid Player 1');
        const quiz = await footballGridService.callChallenge({ matchId: runtime.matchId, userId: runtime.playerB, expectedStateVersion: claimed.state.stateVersion });
        const [pending] = await challengeRows(runtime.matchId);
        const key = pending.answer_key;
        await expect(footballGridService.pickChallenge({ matchId: runtime.matchId, userId: runtime.playerB, expectedStateVersion: quiz.stateVersion, question: 0, pick: key[0] }))
          .rejects.toMatchObject({ details: { gridCode: 'NO_CHALLENGE' } });
        await expect(footballGridService.pickChallenge({ matchId: runtime.matchId, userId: runtime.playerA, expectedStateVersion: quiz.stateVersion, question: 1, pick: key[1] }))
          .rejects.toMatchObject({ details: { gridCode: 'NO_CHALLENGE' } });
        const first = await footballGridService.pickChallenge({ matchId: runtime.matchId, userId: runtime.playerA, expectedStateVersion: quiz.stateVersion, question: 0, pick: key[0] });
        expect(first.challenge).toMatchObject({ status: 'quiz', picks: [key[0]], correct: [key[0]] });
        expect(first.turnDeadlineAt).toBe(quiz.turnDeadlineAt);
        expect((await footballGridRepo.loadState(runtime.matchId))?.challenge).toMatchObject({ status: 'quiz', picks: [key[0]], correct: [key[0]] });
        expect((await challengeRows(runtime.matchId))[0]).toMatchObject({ outcome: 'pending', picks: null });
        // The board waits for the quiz: a pass is turned away at the door, so it cannot hold up the next answer.
        await expect(footballGridService.pass({ matchId: runtime.matchId, userId: runtime.playerB, commandId: randomUUID(), expectedStateVersion: first.stateVersion }))
          .rejects.toMatchObject({ details: { gridCode: 'CHALLENGE_PENDING' } });
        expect(await db`SELECT 1 FROM football_grid_matches WHERE match_id = ${runtime.matchId} AND pending_command_id IS NOT NULL`).toHaveLength(0);
        await expect(footballGridService.answerChallenge({ matchId: runtime.matchId, userId: runtime.playerA, expectedStateVersion: first.stateVersion, picks: [key[0] === 0 ? 1 : 0, key[1]] }))
          .rejects.toMatchObject({ details: { gridCode: 'NO_CHALLENGE' } });
        const done = await footballGridService.pickChallenge({ matchId: runtime.matchId, userId: runtime.playerA, expectedStateVersion: first.stateVersion, question: 1, pick: key[1] });
        expect(done.challenge).toMatchObject({ status: 'resolved', outcome: 'passed', picks: key, correct: key });
        expect(done.claims.map((claim) => claim.cellIndex)).toEqual([0]);
        expect((await challengeRows(runtime.matchId))[0]).toMatchObject({ outcome: 'passed', picks: key });
      });
    });

    it('a bot answering one at a time: a wrong answer ends it, and a lost clock after one answer keeps it', async (context) => {
      if (!hasRuntimeDb(context)) return;
      await withChallenges(async () => {
        const wrong = await createReadyTurn('private');
        const claimed = await answer(wrong.matchId, wrong.playerA, wrong.stateVersion, 0, 'Grid Player 1');
        const quiz = await footballGridService.callChallenge({ matchId: wrong.matchId, userId: wrong.playerB, expectedStateVersion: claimed.state.stateVersion });
        const [pending] = await challengeRows(wrong.matchId);
        await expect(footballGridService.pickChallenge({ matchId: wrong.matchId, userId: wrong.playerA, expectedStateVersion: quiz.stateVersion, question: 0, pick: null, botRight: true }))
          .rejects.toMatchObject({ details: { gridCode: 'NO_CHALLENGE' } });
        await db`UPDATE football_grid_participants SET is_bot = true WHERE match_id = ${wrong.matchId} AND user_id = ${wrong.playerA}`;
        const missed = await footballGridService.pickChallenge({ matchId: wrong.matchId, userId: wrong.playerA, expectedStateVersion: quiz.stateVersion, question: 0, pick: null, botRight: false });
        expect(missed.challenge).toMatchObject({ status: 'resolved', outcome: 'failed', correct: pending.answer_key });
        expect(missed.challenge?.picks?.[0]).not.toBe(pending.answer_key[0]);
        expect(missed.challenge?.picks?.[1]).toBeNull();
        expect(missed.claims).toHaveLength(0);

        const late = await beforeWinningAnswer();
        const window = await answer(late.matchId, late.playerA, late.version, 2, 'Grid Player 3');
        const lateQuiz = await footballGridService.callChallenge({ matchId: late.matchId, userId: late.playerB, expectedStateVersion: window.state.stateVersion });
        const [latePending] = await challengeRows(late.matchId);
        await db`UPDATE football_grid_participants SET is_bot = true WHERE match_id = ${late.matchId} AND user_id = ${late.playerA}`;
        const right = await footballGridService.pickChallenge({ matchId: late.matchId, userId: late.playerA, expectedStateVersion: lateQuiz.stateVersion, question: 0, pick: null, botRight: true });
        expect(right.challenge).toMatchObject({ status: 'quiz', picks: [latePending.answer_key[0]] });
        await db`UPDATE football_grid_matches SET phase_deadline_at = now() - interval '1 second', turn_deadline_at = now() - interval '1 second' WHERE match_id = ${late.matchId}`;
        const expired = await footballGridService.handlePhaseDeadline(late.matchId, right.stateVersion, true);
        expect(expired.state.challenge).toMatchObject({ status: 'resolved', outcome: 'timeout', picks: [latePending.answer_key[0], null] });
        expect(expired.state.winnerUserId).toBeNull();
        expect((await challengeRows(late.matchId))[0]).toMatchObject({ outcome: 'timeout', picks: [latePending.answer_key[0], null] });
      });
    });

    it('is refused while the trial is switched off', async (context) => {
      if (!hasRuntimeDb(context)) return;
      const runtime = await createReadyTurn('private');
      const claimed = await answer(runtime.matchId, runtime.playerA, runtime.stateVersion, 0, 'Grid Player 1');
      expect(claimed.state.players.map((player) => player.challengeAvailable)).toEqual([undefined, undefined]);
      expect(claimed.state.challenge ?? null).toBeNull();
      await expect(footballGridService.callChallenge({ matchId: runtime.matchId, userId: runtime.playerB, expectedStateVersion: claimed.state.stateVersion }))
        .rejects.toMatchObject({ details: { gridCode: 'CHALLENGE_UNAVAILABLE' } });
      // Neither of the other two commands reaches the trial's table.
      await expect(footballGridService.answerChallenge({ matchId: runtime.matchId, userId: runtime.playerA, expectedStateVersion: claimed.state.stateVersion, picks: [0, 0] }))
        .rejects.toMatchObject({ details: { gridCode: 'NO_CHALLENGE' } });
      await expect(footballGridService.waiveChallenge({ matchId: runtime.matchId, userId: runtime.playerB, expectedStateVersion: claimed.state.stateVersion }))
        .rejects.toMatchObject({ details: { gridCode: 'NO_CHALLENGE' } });
      await expect(footballGridService.pickChallenge({ matchId: runtime.matchId, userId: runtime.playerA, expectedStateVersion: claimed.state.stateVersion, question: 0, pick: 0 }))
        .rejects.toMatchObject({ details: { gridCode: 'NO_CHALLENGE' } });
    });
  });

  it('rejoins a fresh socket with an explicit handoff and series metadata', async (context) => {
    if (!hasRuntimeDb(context)) return;
    const game = await createReadyTurn('random');
    const emitted: Array<{ event: string; payload: any }> = [];
    const joined: string[] = [];
    const socket = {
      id: `rejoin-${game.playerA}`, data: { user: { id: game.playerA } },
      join: async (room: string) => { joined.push(room); },
      emit: (event: string, payload: unknown) => emitted.push({ event, payload }),
    } as unknown as Parameters<typeof footballGridRealtimeService.handleResync>[1];
    const io = { to: () => ({ emit: () => undefined }) } as unknown as Parameters<typeof footballGridRealtimeService.handleResync>[0];
    const { usersRepo } = await import('../../src/modules/users/users.repo.js');
    const lookup = vi.spyOn(usersRepo, 'getByIds').mockRejectedValueOnce(new Error('temporary user lookup failure'));
    try {
      await expect(footballGridRealtimeService.handleResync(io, socket, game.matchId)).rejects.toThrow('temporary user lookup failure');
      expect(socket.data.gridMatchId).toBeUndefined();
      joined.length = 0;
      await footballGridRealtimeService.handleResync(io, socket, game.matchId);
      expect(joined).toEqual([`grid:${game.matchId}`]);
      expect(emitted.map((entry) => entry.event)).toEqual(['grid:match_found', 'grid:state']);
      expect(emitted[0].payload).toMatchObject({ matchId: game.matchId, opponent: { id: game.playerB }, series: { gameIndex: 1 } });
      expect(emitted[1].payload.series).toEqual(emitted[0].payload.series);
      emitted.length = 0;
      await footballGridRealtimeService.handleResync(io, socket, game.matchId);
      expect(emitted.map((entry) => entry.event)).toEqual(['grid:state']);
    } finally {
      lookup.mockRestore();
      const { cancelRealtimeTimer } = await import('../../src/realtime/realtime-timer-scheduler.js');
      await cancelRealtimeTimer('football_grid_phase', game.matchId);
    }
  });

  it('does not move a newer socket binding back to a terminal game on resync', async (context) => {
    if (!hasRuntimeDb(context)) return;
    const game = await playWinningLine('random');
    const newerMatchId = randomUUID();
    const socket = {
      id: `terminal-rejoin-${game.playerA}`,
      data: { user: { id: game.playerA }, gridMatchId: newerMatchId, matchId: newerMatchId },
      join: async () => { throw new Error('Terminal resync must not join the old room'); },
      emit: () => undefined,
    } as unknown as Parameters<typeof footballGridRealtimeService.handleResync>[1];
    const io = {
      to: () => ({ emit: () => undefined }), in: () => ({ fetchSockets: async () => [] }),
    } as unknown as Parameters<typeof footballGridRealtimeService.handleResync>[0];
    await footballGridRealtimeService.handleResync(io, socket, game.matchId);
    expect(socket.data.gridMatchId).toBe(newerMatchId);
    expect(socket.data.matchId).toBe(newerMatchId);
  });

  it('defers settlement before BO3 closure and pays the winner exactly once on retry', async (context) => {
    if (!hasRuntimeDb(context)) return;
    const game = await createReadyTurn('random', undefined, undefined, undefined, 'bo3');
    const state = await footballGridService.getState(game.matchId, game.playerA);
    await footballGridService.forfeit({ matchId: game.matchId, userId: game.playerB, expectedStateVersion: state.stateVersion });
    // Both independent workers can discover the same terminal game.
    const beforeAdvance = await Promise.all([
      footballGridSettlementService.settleMatch(game.matchId),
      footballGridSettlementService.settleMatch(game.matchId),
    ]);
    expect(beforeAdvance.every((result) => result.size === 0)).toBe(true);
    const rows = await db<Array<{ status: string; completed_at: string | null; settled: boolean | null; eligibility_count: number }>>`
      SELECT o.status, o.completed_at, (m.state_payload->>'footballGridRewardsSettled')::boolean AS settled,
             (SELECT count(*)::int FROM football_grid_reward_eligibility e WHERE e.match_id = m.id) AS eligibility_count
        FROM football_grid_settlement_outbox o JOIN matches m ON m.id = o.match_id
       WHERE o.match_id = ${game.matchId}
    `;
    expect(rows[0]).toMatchObject({ status: 'pending', completed_at: null, eligibility_count: 0 });
    expect(rows[0].settled).not.toBe(true);
    await footballGridRepo.advanceSeriesAfterGame(game.matchId);
    const [first, replay] = await Promise.all([
      footballGridSettlementService.settleMatch(game.matchId),
      footballGridSettlementService.settleMatch(game.matchId),
    ]);
    expect(first.get(game.playerA)?.xp).toBeGreaterThan(0);
    expect(replay.get(game.playerA)).toEqual(first.get(game.playerA));
    const xpRows = await db<Array<{ count: number }>>`
      SELECT count(*)::int AS count FROM user_xp_events
       WHERE user_id = ${game.playerA} AND source_type = 'match_result' AND source_key = ${game.matchId}
    `;
    expect(xpRows[0].count).toBe(1);
  });

  it('keeps settlement retryable while next-game creation can still fail', async (context) => {
    if (!hasRuntimeDb(context)) return;
    const game = await playWinningLine('random', undefined, undefined, undefined, 'bo3');
    const advance = await footballGridRepo.advanceSeriesAfterGame(game.matchId);
    expect(advance.kind).toBe('continued');
    if (advance.kind !== 'continued') throw new Error('Expected continuing series');
    expect((await footballGridSettlementService.settleMatch(game.matchId)).size).toBe(0);
    await footballGridRepo.closeSeriesAfterFailure(advance.seriesId, game.matchId);
    const result = await footballGridSettlementService.settleMatch(game.matchId);
    expect(result.get(game.playerA)?.xp).toBeGreaterThan(0);
    expect(result.get(game.playerA)?.coinEligibilityReason).not.toBe('series_in_progress');
  });

  it('rejects draw mutations after the database cutoff even before timer recovery', async (context) => {
    if (!hasRuntimeDb(context)) return;
    const game = await createReadyTurn('random');
    const state = await footballGridService.getState(game.matchId, game.playerA);
    const offered = await footballGridService.offerDraw({ matchId: game.matchId, userId: game.playerA, expectedStateVersion: state.stateVersion });
    await db`UPDATE football_grid_matches SET turn_deadline_at = now() - interval '1 second', phase_deadline_at = now() - interval '1 second' WHERE match_id = ${game.matchId}`;
    for (const accept of [true, false]) {
      await expect(footballGridService.respondToDraw({ matchId: game.matchId, userId: game.playerB, accept, expectedStateVersion: offered.stateVersion }))
        .rejects.toMatchObject({ details: { gridCode: 'LATE_COMMAND' } });
    }
    const expired = await footballGridService.handlePhaseDeadline(game.matchId, offered.stateVersion, true);
    expect(expired.state).toMatchObject({ phase: 'turn', drawOffer: null, turnNumber: offered.turnNumber + 1 });
    await db`UPDATE football_grid_matches SET turn_deadline_at = now() - interval '1 second', phase_deadline_at = now() - interval '1 second' WHERE match_id = ${game.matchId}`;
    await expect(footballGridService.offerDraw({ matchId: game.matchId, userId: game.playerA, expectedStateVersion: expired.state.stateVersion }))
      .rejects.toMatchObject({ details: { gridCode: 'LATE_COMMAND' } });
  });

  // Plain `it` per case: vitest's it.each does not pass the TestContext needed for the DB-unavailable skip.
  for (const action of ['offer', 'accept'] as const) it(`keeps an admitted answer ahead of a draw ${action}`, async (context) => {
    if (!hasRuntimeDb(context)) return;
    const game = await createReadyTurn('random');
    let state = await footballGridService.getState(game.matchId, game.playerA);
    if (action !== 'offer') {
      state = await footballGridService.offerDraw({ matchId: game.matchId, userId: game.playerA, expectedStateVersion: state.stateVersion });
    }
    const inbox = await footballGridRepo.admitCommand({
      matchId: game.matchId, actorUserId: game.playerA, commandId: randomUUID(),
      expectedStateVersion: state.stateVersion, commandType: 'answer', cellIndex: 0,
      locale: 'en', submittedText: 'Grid Player 1', payloadHash: `draw-${action}-after-answer`,
    });
    const command = { matchId: game.matchId, userId: game.playerB, expectedStateVersion: state.stateVersion };
    await expect(action === 'offer'
      ? footballGridService.offerDraw(command)
      : footballGridService.respondToDraw({ ...command, accept: action === 'accept' }))
      .rejects.toMatchObject({ details: { gridCode: 'COMMAND_IN_PROGRESS' } });
    const committed = await footballGridService.recoverPendingCommand(inbox);
    expect(committed.outcome).toBe('correct');
    expect(committed.state.claims).toHaveLength(1);
    expect(committed.state.drawOffer).toBeNull();
  });

  it('lets an admin correct a published player name in place, and nothing else', async (context) => {
    if (!hasRuntimeDb(context)) return;
    const { footballGridAdminService } = await import('../../src/modules/football-grid/football-grid-admin.service.js');
    const playerId = PLAYER_IDS[8];
    // Unique per run: the seeded content survives between runs, so a fixed
    // name would already be in place (and its alias already inserted).
    const renamed = `გრიდ მოთამაშე ${Date.now()}`;
    const [answerCount] = await db<Array<{ count: number }>>`
      SELECT count(*)::int AS count FROM football_grid_board_answers WHERE football_player_id = ${playerId}
    `;
    const edit = await footballGridAdminService.renamePlayer({
      playerId,
      nameKa: renamed,
      reason: 'integration test rename',
      actor: 'integration-test',
    });
    expect(edit.rowsUpdated).toBe(answerCount.count);
    expect(edit.aliasesAdded).toBe(1);
    const names = await db<Array<{ player_name_ka: string | null }>>`
      SELECT DISTINCT player_name_ka FROM football_grid_board_answers WHERE football_player_id = ${playerId}
    `;
    expect(names.map((row) => row.player_name_ka)).toEqual([renamed]);
    const alias = await db<Array<{ acceptance_policy: string }>>`
      SELECT acceptance_policy FROM football_grid_player_aliases
       WHERE football_player_id = ${playerId} AND normalized_alias = ${renamed} AND locale = 'ka'
    `;
    expect(alias).toHaveLength(1);
    const audit = await db<Array<{ rows_updated: number }>>`
      SELECT rows_updated FROM football_grid_player_name_edits WHERE football_player_id = ${playerId} AND name_ka = ${renamed}
    `;
    expect(audit[0]?.rows_updated).toBe(answerCount.count);
    await expect(db`
      UPDATE football_grid_board_answers SET recognizable_rank = 99 WHERE football_player_id = ${playerId}
    `).rejects.toThrow(/append-only/);
    await expect(db`
      DELETE FROM football_grid_board_answers WHERE football_player_id = ${playerId}
    `).rejects.toThrow(/append-only/);
  });

  it('lets every background poll of open matches use an index instead of reading the whole table', async (context) => {
    if (!hasRuntimeDb(context)) return;
    const polls: Array<[string, string]> = [
      ['football_grid_matches_open_deadline_idx', `SELECT match_id FROM football_grid_matches
        WHERE phase <> 'terminal' AND phase_deadline_at <= clock_timestamp() ORDER BY phase_deadline_at, match_id LIMIT 100`],
      ['football_grid_matches_open_deadline_idx', `SELECT match_id FROM football_grid_matches
        WHERE phase = 'turn' AND bot_user_id = current_player_user_id AND bot_action_deadline_at <= clock_timestamp()
        ORDER BY bot_action_deadline_at, match_id LIMIT 100`],
      ['football_grid_matches_open_deadline_idx', `SELECT match_id FROM football_grid_matches
        WHERE phase = 'service_interruption' AND phase_deadline_at IS NULL AND pending_command_id IS NULL`],
      ['football_grid_matches_pending_command_idx', `SELECT 1 FROM football_grid_matches WHERE pending_command_id = '${randomUUID()}'`],
      ['football_grid_matches_series_idx', `SELECT board_id FROM football_grid_matches WHERE series_id = '${randomUUID()}'`],
      ['football_grid_series_rematch_due_idx', `SELECT id FROM football_grid_series
        WHERE status = 'rematch_pending' AND rematch_expires_at <= clock_timestamp() ORDER BY rematch_expires_at, id LIMIT 100`],
    ];
    await db.begin(async (tx) => {
      // The test tables are tiny, where a full read is always cheapest: this asks only whether the index can answer.
      await tx`SET LOCAL enable_seqscan = off`;
      for (const [index, query] of polls) {
        const plan = await tx.unsafe<Array<{ 'QUERY PLAN': string }>>(`EXPLAIN ${query}`);
        expect(plan.map((row) => row['QUERY PLAN']).join('\n'), query).toContain(index);
      }
    });
  });
});
