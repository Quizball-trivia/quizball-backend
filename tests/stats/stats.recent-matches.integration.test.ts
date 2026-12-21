import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * Opt-in, real PostgreSQL (a schema clone with every migration applied):
 *   RECENT_MATCHES_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_badges_test_neon
 * The profile's recent matches across Kick Off (legacy table and rooms), a Tic Tac Toe series and an Auction, and the
 * classic achievements that must not count Tic Tac Toe as a quiz. Invented data only; foreign keys are skipped for the
 * fixtures (session_replication_role), so boards, releases and seasons need not exist.
 */
const db = await vi.hoisted(async () => {
  const { default: pg } = await import('postgres');
  const sql = pg(process.env.RECENT_MATCHES_TEST_DATABASE_URL ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 1, onnotice: () => undefined });
  return { sql };
});
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));

const url = process.env.RECENT_MATCHES_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_[a-z0-9_]*test[a-z0-9_]*$/.test(url)) throw new Error('Isolated local test database required');

const { statsService } = await import('../../src/modules/stats/stats.service.js');
const { achievementsRepo } = await import('../../src/modules/achievements/achievements.repo.js');

const ME = randomUUID();
const RIVAL = randomUUID();
const GRID_ONLY = randomUUID();
const QUIZ_PERFECT = randomUUID();
const BOTS = [randomUUID(), randomUUID(), randomUUID()];
const at = (minute: number) => new Date(Date.UTC(2026, 11, 21, 10, minute));
const ids = {
  quiz: randomUUID(), g1: randomUUID(), g2: randomUUID(), series: randomUUID(), auction: randomUUID(), room: randomUUID(),
  soloGrid: randomUUID(), perfectQuiz: randomUUID(),
};

async function gridGame(tx: typeof db.sql, matchId: string, seriesId: string | null, index: number, winner: string, ended: Date, players: [string, string], origin = 'random') {
  await tx`INSERT INTO matches (id, mode, game_variant, status, winner_user_id, total_questions, state_payload, is_dev, started_at, ended_at)
           VALUES (${matchId}, 'friendly', 'football_grid', 'completed', ${winner}, 0, '{"variant":"football_grid"}'::jsonb, false, ${ended}, ${ended})`;
  await tx`INSERT INTO football_grid_matches (match_id, pairing_token, board_id, content_release_id, alias_release_id, resolver_policy_version,
             board_checksum, status, phase, origin, series_id, rematch_index, opener_user_id)
           VALUES (${matchId}, ${randomUUID()}, ${randomUUID()}, ${randomUUID()}, ${randomUUID()}, 1, 'x', 'completed', 'terminal', ${origin}, ${seriesId}, ${index}, ${players[0]})`;
  for (const [i, userId] of players.entries()) {
    await tx`INSERT INTO match_players (match_id, user_id, seat, correct_answers) VALUES (${matchId}, ${userId}, ${i + 1}, 0)`;
  }
}

const enabled = !!url;

beforeAll(async () => {
  if (!enabled) return;
  await db.sql.begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;
    for (const [id, nick, ai] of [[ME, 'Yo Inventado', false], [RIVAL, 'Rival Inventado', false], [GRID_ONLY, 'Solo Rejilla', false], [QUIZ_PERFECT, 'Perfecto', false],
      ...BOTS.map((b, i) => [b, `Bot ${i}`, true] as const)] as const) {
      await tx`INSERT INTO users (id, nickname, is_ai, ai_kind) VALUES (${id}, ${`${nick} ${id.slice(0, 4)}`}, ${ai}, ${ai ? 'auction' : null})`;
    }
    // Kick Off before Season 3: a won friendly quiz match, 7 of 10 right.
    await tx`INSERT INTO matches (id, mode, game_variant, status, winner_user_id, total_questions, state_payload, is_dev, started_at, ended_at)
             VALUES (${ids.quiz}, 'friendly', 'friendly_possession', 'completed', ${ME}, 10, '{"winnerDecisionMethod":"goals"}'::jsonb, false, ${at(0)}, ${at(0)})`;
    await tx`INSERT INTO match_players (match_id, user_id, seat, goals, correct_answers) VALUES (${ids.quiz}, ${ME}, 1, 3, 7), (${ids.quiz}, ${RIVAL}, 2, 1, 5)`;
    // A ranked best-of-three of Tic Tac Toe, lost 0–2: two games, one series.
    await tx`INSERT INTO football_grid_series (id, origin, next_opener_seat, status, format, game_index, seat1_wins, seat2_wins, winner_user_id, closed_reason, closed_at)
             VALUES (${ids.series}, 'random', 1, 'closed', 'bo3', 2, 0, 2, ${RIVAL}, 'decided', ${at(10)})`;
    await gridGame(tx, ids.g1, ids.series, 0, RIVAL, at(5), [ME, RIVAL]);
    await gridGame(tx, ids.g2, ids.series, 1, RIVAL, at(10), [ME, RIVAL]);
    await tx`INSERT INTO rating_changes (source, match_id, seat_user_id, rated_user_id, subject_kind, game_key, season_id, result, old_mmr, new_mmr,
               old_rp, new_rp, delta_rp, placement_game_no, opponent_kind, opponent_mmr, formula_version, event_at)
             VALUES ('grid', ${ids.series}, ${ME}, ${ME}, 'user', 'football_grid', 1, 'loss', 1000, 990, 250, 238, -12, 1, 'user', 1000, 1, ${at(10)})`;
    // Auction 2.0 in the queue: third of four, +15 AP.
    await tx`INSERT INTO matches (id, mode, game_variant, status, winner_user_id, state_payload, is_dev, started_at, ended_at)
             VALUES (${ids.auction}, 'auction', 'auction', 'completed', ${BOTS[0]},
                     ${tx.json({ auctionVersion: 2, origin: 'queue', rankings: [{ userId: BOTS[0], rank: 1 }, { userId: BOTS[1], rank: 2 }, { userId: ME, rank: 3, forfeited: false }, { userId: BOTS[2], rank: 4 }] })},
                     false, ${at(20)}, ${at(20)})`;
    for (const [i, [userId, place]] of ([[BOTS[0], 1], [BOTS[1], 2], [ME, 3], [BOTS[2], 4]] as const).entries()) {
      await tx`INSERT INTO match_players (match_id, user_id, seat, placement) VALUES (${ids.auction}, ${userId}, ${i + 1}, ${place})`;
    }
    // Kick Off in Season 3: a rated zone_match room, won on penalties.
    await tx`INSERT INTO room_matches (id, game, engine_version, status, state, result, origin, started_at, ended_at)
             VALUES (${ids.room}, 'zone_match', 5, 'completed', '{}'::jsonb,
                     ${tx.json({ standings: [{ userId: ME, place: 1, points: 2, roundWins: 3 }, { userId: RIVAL, place: 2, points: 2, roundWins: 1 }] })},
                     'queue', ${at(30)}, ${at(30)})`;
    await tx`INSERT INTO room_seats (match_id, user_id, slot, seat, admitted, place, points) VALUES (${ids.room}, ${ME}, 0, 0, true, 1, 2), (${ids.room}, ${RIVAL}, 1, 1, true, 2, 2)`;
    await tx`INSERT INTO rated_outcomes (source, match_id, game_key, seat_user_ids, outcome, finished_at, settled_at)
             VALUES ('room', ${ids.room}, 'zone_match', ${[ME, RIVAL]}::uuid[],
                     ${tx.json({ kind: 'result', cause: 'score', sides: [{ userId: ME, result: 'win', points: 2 }, { userId: RIVAL, result: 'loss', points: 2 }] })}, ${at(30)}, ${at(30)})`;
    await tx`INSERT INTO rating_changes (source, match_id, seat_user_id, rated_user_id, subject_kind, game_key, season_id, result, old_mmr, new_mmr,
               old_rp, new_rp, delta_rp, opponent_kind, opponent_mmr, formula_version, event_at)
             VALUES ('room', ${ids.room}, ${ME}, ${ME}, 'user', 'zone_match', 1, 'win', 1000, 1010, 238, 259, 21, 'user', 1000, 1, ${at(30)})`;
    // A player whose only match is a won single Tic Tac Toe game, and one with a perfect quiz match.
    await gridGame(tx, ids.soloGrid, null, 0, GRID_ONLY, at(40), [GRID_ONLY, RIVAL], 'code');
    await tx`INSERT INTO matches (id, mode, game_variant, status, winner_user_id, total_questions, state_payload, is_dev, started_at, ended_at)
             VALUES (${ids.perfectQuiz}, 'friendly', 'friendly_possession', 'completed', ${QUIZ_PERFECT}, 10, '{}'::jsonb, false, ${at(50)}, ${at(50)})`;
    await tx`INSERT INTO match_players (match_id, user_id, seat, goals, correct_answers) VALUES (${ids.perfectQuiz}, ${QUIZ_PERFECT}, 1, 2, 10), (${ids.perfectQuiz}, ${RIVAL}, 2, 0, 4)`;
  });
});

afterAll(async () => {
  if (enabled) {
    await db.sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      const matchIds = [ids.quiz, ids.g1, ids.g2, ids.auction, ids.soloGrid, ids.perfectQuiz];
      await tx`DELETE FROM rating_changes WHERE match_id = ANY(${[ids.series, ids.room]}::uuid[])`;
      await tx`DELETE FROM rated_outcomes WHERE match_id = ${ids.room}`;
      await tx`DELETE FROM room_seats WHERE match_id = ${ids.room}`;
      await tx`DELETE FROM room_matches WHERE id = ${ids.room}`;
      await tx`DELETE FROM football_grid_matches WHERE match_id = ANY(${matchIds}::uuid[])`;
      await tx`DELETE FROM football_grid_series WHERE id = ${ids.series}`;
      await tx`DELETE FROM match_players WHERE match_id = ANY(${matchIds}::uuid[])`;
      await tx`DELETE FROM matches WHERE id = ANY(${matchIds}::uuid[])`;
      await tx`DELETE FROM users WHERE id = ANY(${[ME, RIVAL, GRID_ONLY, QUIZ_PERFECT, ...BOTS]}::uuid[])`;
    });
  }
  await db.sql.end({ timeout: 1 });
});

describe.skipIf(!enabled)('recent matches across games (real PostgreSQL)', () => {
  it('lists Kick Off, Auction, one row per Tic Tac Toe series and the old quiz match, newest first', async () => {
    const rows = await statsService.getRecentMatchesForUser(ME, 10);
    expect(rows.map((r) => [r.game, r.matchId])).toEqual([
      ['match', ids.room],
      ['auction', ids.auction],
      ['mini-football-grid', ids.g2],
      ['match', ids.quiz],
    ]);
    const [room, auction, grid, quiz] = rows;
    expect(room).toEqual(expect.objectContaining({ competition: 'ranked', result: 'win', playerGoals: 2, opponentGoals: 2, playerPenaltyGoals: 3, opponentPenaltyGoals: 1, winnerDecisionMethod: 'penalty_goals', rpDelta: 21 }));
    expect(room.opponent.id).toBe(RIVAL);
    expect(auction).toEqual(expect.objectContaining({ competition: 'auction', result: 'loss', placement: 3, playerCount: 4, apDelta: 15 }));
    expect(grid).toEqual(expect.objectContaining({ mode: 'ranked', competition: 'placement', result: 'loss', playerGoals: 0, opponentGoals: 2, rpDelta: -12 }));
    expect(grid.opponent.id).toBe(RIVAL);
    expect(quiz).toEqual(expect.objectContaining({ competition: 'friendly', result: 'win', playerGoals: 3, opponentGoals: 1, rpDelta: null }));
  });

  it('respects the limit after the series is folded into one row', async () => {
    const rows = await statsService.getRecentMatchesForUser(ME, 3);
    expect(rows.map((r) => r.matchId)).toEqual([ids.room, ids.auction, ids.g2]);
  });

  it('never calls a Tic Tac Toe game a perfect quiz match or a clean sheet', async () => {
    const grid = await achievementsRepo.getMetricsForUser(GRID_ONLY);
    expect(grid).toEqual(expect.objectContaining({ completedMatches: 1, totalWins: 1, hasPerfectMatch: false, hasCleanSheet: false }));
    const perfect = await achievementsRepo.getMetricsForUser(QUIZ_PERFECT);
    expect(perfect).toEqual(expect.objectContaining({ hasPerfectMatch: true, hasCleanSheet: true }));
    const me = await achievementsRepo.getMetricsForUser(ME);
    expect(me.hasPerfectMatch).toBe(false);
  });
});
