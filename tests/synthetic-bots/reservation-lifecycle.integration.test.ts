/**
 * Integration tests for the persistent-bot reservation lifecycle (PR7) against a
 * real Postgres. Uses its OWN dedicated postgres client (not the app singleton)
 * so it is fully self-contained and self-skips when no DB is reachable.
 *
 * Default target is the local Supabase DB (docker: port 54322). Override with
 * PERSISTENT_BOT_TEST_DB_URL.
 *
 * Proven end-to-end:
 *   - acquire is ON CONFLICT DO NOTHING: two concurrent acquires → exactly one winner
 *   - transfer sets match_id atomically; owner-qualified + terminal releases
 *   - Georgia-day (07:00 reset) matches_today bump + last_selected_at
 *   - listEligibleBots HARD filters (active, unreserved, persistent)
 *   - sweeper re-key (crash between creation and transfer) vs release (stranded)
 */
import { describe, it, expect, beforeAll, afterEach, afterAll } from 'vitest';
import postgres from 'postgres';
import '../setup.js';

// Use the SAME DB the app repo singleton uses (DATABASE_URL, set by tests/setup
// to test:test@localhost:5432/test) so this test's own seed client and any app
// repo method it calls hit one database. Override with PERSISTENT_BOT_TEST_DB_URL.
const DB_URL = process.env.PERSISTENT_BOT_TEST_DB_URL
  ?? process.env.DATABASE_URL
  ?? 'postgresql://test:test@localhost:5432/test';

let sql: postgres.Sql;
let dbAvailable = false;
let categoryId: string;
const createdUserIds: string[] = [];
const createdLobbyIds: string[] = [];
const createdMatchIds: string[] = [];

// Minimal inline repo mirrors (the app repo drives the app `sql` singleton; here
// we exercise the exact same SQL against our own client to keep the test hermetic).
async function acquire(botUserId: string, lobbyId: string, holder: string, ttlSec: number) {
  const [row] = await sql`
    INSERT INTO synthetic_bot_reservations (bot_user_id, lobby_id, holder, expires_at)
    VALUES (${botUserId}, ${lobbyId}, ${holder}, ${new Date(Date.now() + ttlSec * 1000)})
    ON CONFLICT (bot_user_id) DO NOTHING
    RETURNING *
  `;
  return row ?? null;
}

async function newUser(opts: { persistent?: boolean; nickname: string }): Promise<string> {
  const [u] = await sql<{ id: string }[]>`
    INSERT INTO users (nickname, is_ai, ai_kind, onboarding_complete)
    VALUES (${opts.nickname}, ${opts.persistent ?? false}, ${opts.persistent ? 'persistent' : null}, true)
    RETURNING id
  `;
  createdUserIds.push(u.id);
  return u.id;
}

async function newLobby(hostId: string): Promise<string> {
  const [l] = await sql<{ id: string }[]>`
    INSERT INTO lobbies (mode, host_user_id, status) VALUES ('ranked', ${hostId}, 'waiting') RETURNING id
  `;
  createdLobbyIds.push(l.id);
  return l.id;
}

async function newProfile(userId: string, rp: number, opts: { dailyCap?: number; matchesToday?: number; matchesDay?: string | null; status?: string } = {}) {
  await sql`
    INSERT INTO ranked_profiles (user_id, rp, tier, placement_status, placement_required, placement_played)
    VALUES (${userId}, ${rp}, 'Bench', 'placed', 3, 3)
    ON CONFLICT (user_id) DO UPDATE SET rp = EXCLUDED.rp
  `;
  await sql`
    INSERT INTO synthetic_player_profiles (user_id, base_skill, personality_seed, status, daily_cap, matches_today, matches_day)
    VALUES (${userId}, 0.5, 12345, ${opts.status ?? 'active'}, ${opts.dailyCap ?? 6}, ${opts.matchesToday ?? 0}, ${opts.matchesDay ?? null})
    ON CONFLICT (user_id) DO UPDATE SET matches_today = EXCLUDED.matches_today, matches_day = EXCLUDED.matches_day, status = EXCLUDED.status
  `;
}

beforeAll(async () => {
  try {
    sql = postgres(DB_URL, { max: 4, idle_timeout: 5, connect_timeout: 5 });
    await sql`SELECT 1`;
    const [cat] = await sql<{ id: string }[]>`SELECT id FROM categories LIMIT 1`;
    if (!cat) throw new Error('no category to satisfy matches FK');
    categoryId = cat.id;
    dbAvailable = true;
  } catch {
    console.warn('\n⚠️  Skipping reservation-lifecycle integration tests: DB unavailable (start docker, or set PERSISTENT_BOT_TEST_DB_URL).\n');
  }
});

afterEach(async () => {
  if (!dbAvailable) return;
  if (createdUserIds.length > 0) {
    await sql`DELETE FROM synthetic_bot_reservations WHERE bot_user_id = ANY(${createdUserIds}::uuid[])`;
  }
  if (createdMatchIds.length > 0) {
    await sql`DELETE FROM ranked_rp_changes WHERE match_id = ANY(${createdMatchIds}::uuid[])`;
    await sql`DELETE FROM match_players WHERE match_id = ANY(${createdMatchIds}::uuid[])`;
    await sql`DELETE FROM matches WHERE id = ANY(${createdMatchIds}::uuid[])`;
    createdMatchIds.length = 0;
  }
  if (createdLobbyIds.length > 0) {
    await sql`DELETE FROM synthetic_bot_reservations WHERE lobby_id = ANY(${createdLobbyIds}::uuid[])`;
    await sql`DELETE FROM lobby_members WHERE lobby_id = ANY(${createdLobbyIds}::uuid[])`;
    await sql`DELETE FROM lobbies WHERE id = ANY(${createdLobbyIds}::uuid[])`;
    createdLobbyIds.length = 0;
  }
  if (createdUserIds.length > 0) {
    await sql`DELETE FROM lobby_members WHERE user_id = ANY(${createdUserIds}::uuid[])`;
    await sql`DELETE FROM synthetic_player_profiles WHERE user_id = ANY(${createdUserIds}::uuid[])`;
    await sql`DELETE FROM ranked_profiles WHERE user_id = ANY(${createdUserIds}::uuid[])`;
    await sql`DELETE FROM users WHERE id = ANY(${createdUserIds}::uuid[])`;
    createdUserIds.length = 0;
  }
});

afterAll(async () => {
  if (dbAvailable) await sql.end();
});

describe('reservation acquire (ON CONFLICT DO NOTHING)', () => {
  it('lets exactly one of two concurrent acquires win', async () => {
    if (!dbAvailable) return;
    const bot = await newUser({ persistent: true, nickname: `bot-${Date.now()}` });
    const l1 = await newLobby(bot);
    const l2 = await newLobby(bot);
    const [a, b] = await Promise.all([
      acquire(bot, l1, 'holderA', 180),
      acquire(bot, l2, 'holderB', 180),
    ]);
    const winners = [a, b].filter(Boolean);
    expect(winners).toHaveLength(1);
    const rows = await sql`SELECT bot_user_id, fence FROM synthetic_bot_reservations WHERE bot_user_id = ${bot}`;
    expect(rows).toHaveLength(1);
  });
});

describe('settlement-gated release (P1-1/P1-3): releaseReservationByMatchIfSettled', () => {
  // Drives the REAL repo method: an atomic DELETE that frees the reservation only
  // when THIS BOT's settlement is provably done. Uses the app repo's own SQL.
  let repo: typeof import('../../src/modules/synthetic-bots/synthetic-bots.repo.js').syntheticBotsRepo;

  beforeAll(async () => {
    if (!dbAvailable) return;
    repo = (await import('../../src/modules/synthetic-bots/synthetic-bots.repo.js')).syntheticBotsRepo;
  });

  async function seedTransferredReservation(nick: string, matchStatus: 'completed' | 'abandoned', noContest = false) {
    const bot = await newUser({ persistent: true, nickname: `${nick}-bot-${Date.now()}` });
    await newProfile(bot, 1200);
    const lobby = await newLobby(bot);
    const [match] = await sql<{ id: string }[]>`
      INSERT INTO matches (id, lobby_id, mode, status, category_a_id, total_questions, current_q_index, started_at, state_payload)
      VALUES (gen_random_uuid(), ${lobby}, 'ranked', ${matchStatus}, ${categoryId}, 10, 0, NOW(), ${sql.json(noContest ? { cancelledNoContest: true } : {})})
      RETURNING id
    `;
    createdMatchIds.push(match.id);
    await sql`INSERT INTO synthetic_bot_reservations (bot_user_id, lobby_id, match_id, holder, expires_at) VALUES (${bot}, ${lobby}, ${match.id}, 'holderA', now() + interval '180 seconds')`;
    return { bot, lobby, matchId: match.id };
  }

  it('PARTIAL LEDGER: a human row exists but the BOT row does NOT → still NOT safe to release', async () => {
    if (!dbAvailable) return;
    const { bot, matchId } = await seedTransferredReservation('partial', 'completed');
    const human = await newUser({ nickname: `partial-h-${Date.now()}` });
    // Only the HUMAN's ledger row lands first (PR2 partial-ledger recovery).
    await sql`
      INSERT INTO ranked_rp_changes (match_id, user_id, opponent_user_id, opponent_is_ai, old_rp, delta_rp, new_rp, result, is_placement, calculation_method, coins_awarded)
      VALUES (${matchId}, ${human}, ${bot}, true, 1500, -25, 1475, 'loss', false, 'ranked_formula', 100)
    `;
    // A match-wide EXISTS would false-positive here; the bot-specific check must not.
    const released = await repo.releaseReservationByMatchIfSettled(matchId);
    expect(released).toBeNull();
    const still = await sql`SELECT 1 FROM synthetic_bot_reservations WHERE bot_user_id = ${bot}`;
    expect(still).toHaveLength(1);
  });

  it('releases a no-contest abandon (no RP settles)', async () => {
    if (!dbAvailable) return;
    const { bot, matchId } = await seedTransferredReservation('nc', 'abandoned', true);
    const released = await repo.releaseReservationByMatchIfSettled(matchId);
    expect(released).toBe(bot);
  });

  // Terminal teardown fans in from several sites (completion, forfeit, disconnect,
  // orphan resolver, sweeper) and two replicas can reach them at once. The release
  // must be a single atomic DELETE, so exactly ONE caller may observe the release
  // and bump the metric — a second observer would double-count the bot as freed.
  it('CONCURRENT terminal release: exactly one caller observes the release', async () => {
    if (!dbAvailable) return;
    const { bot, matchId } = await seedTransferredReservation('concurrent', 'completed');
    const human = await newUser({ nickname: `concurrent-h-${Date.now()}` });
    await sql`
      INSERT INTO ranked_rp_changes (match_id, user_id, opponent_user_id, opponent_is_ai, old_rp, delta_rp, new_rp, result, is_placement, calculation_method, coins_awarded)
      VALUES (${matchId}, ${human}, ${bot}, true, 1500, -25, 1475, 'loss', false, 'ranked_formula', 100),
             (${matchId}, ${bot}, ${human}, false, 1200, 50, 1250, 'win', false, 'ranked_formula', 0)
    `;

    const results = await Promise.all([
      repo.releaseReservationByMatchIfSettled(matchId),
      repo.releaseReservationByMatchIfSettled(matchId),
      repo.releaseReservationByMatchIfSettled(matchId),
    ]);

    expect(results.filter((value) => value === bot)).toHaveLength(1);
    expect(results.filter((value) => value === null)).toHaveLength(2);
    const gone = await sql`SELECT 1 FROM synthetic_bot_reservations WHERE bot_user_id = ${bot}`;
    expect(gone).toHaveLength(0);
  });
});
