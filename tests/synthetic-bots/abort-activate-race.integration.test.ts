/**
 * P1-2: the abort-vs-activate TOCTOU is closed by a SHARED per-lobby advisory
 * xact lock that both the draft activation (activateLobbyForDraftLocked) and
 * every reservation abort (abortRankedAiLobbyLocked) take. This test proves the
 * serialization with TWO real DB connections:
 *
 *   (A) activation-first: hold the lock as "activation", flip status→active,
 *       commit; a concurrent abort BLOCKS on the lock, then on acquiring it
 *       re-reads 'active' → no-ops (reservation kept).
 *   (B) abort-first: the abort takes the lock first (lobby waiting), frees the
 *       reservation, commits; activation then proceeds — but the reservation is
 *       already gone (a real match-creation transfer would find nothing and roll
 *       back). Abort correctly freed the bot; no double-book.
 *   (C) already-transferred: abort no-ops on a reservation that carries match_id.
 *
 * Own dedicated postgres client; self-skips when DB unavailable. Local DB only.
 */
import { describe, it, expect, beforeAll, afterEach, afterAll } from 'vitest';
import postgres from 'postgres';
import '../setup.js';

// MUST match the DB the app repo singleton uses (DATABASE_URL from tests/setup.ts
// → test:test@localhost:5432/test), because this test seeds rows with its own
// client but calls the app repo (a separate pool) — both must hit the SAME DB.
const DB_URL = process.env.PERSISTENT_BOT_TEST_DB_URL
  ?? process.env.DATABASE_URL
  ?? 'postgresql://test:test@localhost:5432/test';

let sql: postgres.Sql;
let repo: typeof import('../../src/modules/synthetic-bots/synthetic-bots.repo.js').syntheticBotsRepo;
let matchesService: typeof import('../../src/modules/matches/matches.service.js').matchesService;
let dbAvailable = false;
const userIds: string[] = [];
const lobbyIds: string[] = [];
const matchIds: string[] = [];
let categoryId: string;

async function newBot(nick: string): Promise<string> {
  const [u] = await sql<{ id: string }[]>`
    INSERT INTO users (nickname, is_ai, ai_kind, onboarding_complete)
    VALUES (${nick}, true, 'persistent', true) RETURNING id
  `;
  userIds.push(u.id);
  return u.id;
}
async function newHuman(nick: string): Promise<string> {
  const [u] = await sql<{ id: string }[]>`
    INSERT INTO users (nickname, is_ai, onboarding_complete) VALUES (${nick}, false, true) RETURNING id
  `;
  userIds.push(u.id);
  return u.id;
}
async function rankedProfile(userId: string, rp: number): Promise<void> {
  await sql`INSERT INTO ranked_profiles (user_id, rp, tier, placement_status, placement_required, placement_played)
            VALUES (${userId}, ${rp}, 'Bench', 'placed', 3, 3) ON CONFLICT (user_id) DO NOTHING`;
}
// A fully-wired ranked lobby: host human + persistent bot as members + reservation
// (uncommitted) + ranked profiles — ready for createMatchFromLobby.
async function fullRankedLobby(prefix: string): Promise<{ human: string; bot: string; lobby: string }> {
  const human = await newHuman(`${prefix}-h-${Date.now()}-${Math.random()}`);
  const bot = await newBot(`${prefix}-b-${Date.now()}-${Math.random()}`);
  await rankedProfile(human, 1200);
  await rankedProfile(bot, 1200);
  await sql`INSERT INTO synthetic_player_profiles (user_id, base_skill, personality_seed, status)
            VALUES (${bot}, 0.5, 42, 'active') ON CONFLICT (user_id) DO NOTHING`;
  const [l] = await sql<{ id: string }[]>`
    INSERT INTO lobbies (mode, host_user_id, status) VALUES ('ranked', ${human}, 'waiting') RETURNING id`;
  lobbyIds.push(l.id);
  await sql`INSERT INTO lobby_members (lobby_id, user_id, is_ready) VALUES (${l.id}, ${human}, true), (${l.id}, ${bot}, true)`;
  await sql`INSERT INTO synthetic_bot_reservations (bot_user_id, lobby_id, holder, expires_at)
            VALUES (${bot}, ${l.id}, 'holderA', now() + interval '180 seconds')`;
  return { human, bot, lobby: l.id };
}
async function newWaitingLobby(host: string): Promise<string> {
  const [l] = await sql<{ id: string }[]>`
    INSERT INTO lobbies (mode, host_user_id, status) VALUES ('ranked', ${host}, 'waiting') RETURNING id
  `;
  lobbyIds.push(l.id);
  return l.id;
}
async function acquire(bot: string, lobby: string): Promise<void> {
  await sql`INSERT INTO synthetic_bot_reservations (bot_user_id, lobby_id, holder, expires_at)
            VALUES (${bot}, ${lobby}, 'holderA', now() + interval '180 seconds')`;
}
function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

beforeAll(async () => {
  try {
    sql = postgres(DB_URL, { max: 6, idle_timeout: 5, connect_timeout: 5 });
    await sql`SELECT 1`;
    const [cat] = await sql<{ id: string }[]>`SELECT id FROM categories LIMIT 1`;
    categoryId = cat!.id;
    // Point the app repo (which uses its own singleton) at the same DB so the SQL
    // is identical. The repo's sql singleton reads DATABASE_URL (localhost in
    // tests/setup.ts) — here we just call the repo methods; they operate on the
    // rows we seed via our own client against the SAME database.
    repo = (await import('../../src/modules/synthetic-bots/synthetic-bots.repo.js')).syntheticBotsRepo;
    matchesService = (await import('../../src/modules/matches/matches.service.js')).matchesService;
    dbAvailable = true;
  } catch {
    console.warn('\n⚠️  Skipping abort/activate race test: DB unavailable.\n');
  }
});

afterEach(async () => {
  if (!dbAvailable) return;
  // Collect any matches created by createMatchFromLobby for the test lobbies too.
  if (lobbyIds.length) {
    const extraMatches = await sql<{ id: string }[]>`SELECT id FROM matches WHERE lobby_id = ANY(${lobbyIds}::uuid[])`;
    for (const m of extraMatches) matchIds.push(m.id);
  }
  if (matchIds.length) {
    await sql`DELETE FROM synthetic_bot_reservations WHERE match_id = ANY(${matchIds}::uuid[])`;
    await sql`DELETE FROM match_players WHERE match_id = ANY(${matchIds}::uuid[])`;
    await sql`DELETE FROM matches WHERE id = ANY(${matchIds}::uuid[])`;
    matchIds.length = 0;
  }
  if (lobbyIds.length) {
    await sql`DELETE FROM synthetic_bot_reservations WHERE lobby_id = ANY(${lobbyIds}::uuid[])`;
    await sql`DELETE FROM lobby_members WHERE lobby_id = ANY(${lobbyIds}::uuid[])`;
    await sql`DELETE FROM lobbies WHERE id = ANY(${lobbyIds}::uuid[])`;
    lobbyIds.length = 0;
  }
  if (userIds.length) {
    await sql`DELETE FROM synthetic_bot_reservations WHERE bot_user_id = ANY(${userIds}::uuid[])`;
    await sql`DELETE FROM lobby_members WHERE user_id = ANY(${userIds}::uuid[])`;
    await sql`DELETE FROM synthetic_player_profiles WHERE user_id = ANY(${userIds}::uuid[])`;
    await sql`DELETE FROM ranked_profiles WHERE user_id = ANY(${userIds}::uuid[])`;
    await sql`DELETE FROM users WHERE id = ANY(${userIds}::uuid[])`;
    userIds.length = 0;
  }
});

afterAll(async () => {
  if (dbAvailable) await sql.end();
});

describe('abort vs activate advisory-lock serialization (P1-2)', () => {
  it('(A2) activation holds the lock: a concurrent abort BLOCKS then no-ops on committed_at', async () => {
    if (!dbAvailable) return;
    const bot = await newBot(`race-a2-${Date.now()}`);
    const lobby = await newWaitingLobby(bot);
    await acquire(bot, lobby);

    // Hold the lock as activation (status + committed_at), start a concurrent
    // abort that must BLOCK, then commit → the abort proceeds and no-ops.
    const holder = await sql.reserve();
    let abortResult: { aborted: boolean; botReleased: string | null } | null = null;
    try {
      await holder.unsafe('BEGIN');
      await holder.unsafe(`SELECT pg_advisory_xact_lock(hashtext('ranked_ai_lobby:' || $1))`, [lobby]);
      await holder.unsafe(`UPDATE lobbies SET status = 'active' WHERE id = $1`, [lobby]);
      await holder.unsafe(`UPDATE synthetic_bot_reservations SET committed_at = now() WHERE lobby_id = $1 AND match_id IS NULL`, [lobby]);

      const abortP = repo.abortRankedAiLobbyLocked(lobby).then((r) => { abortResult = r; });
      await delay(200);
      expect(abortResult).toBeNull(); // blocked behind the held lock

      await holder.unsafe('COMMIT');
      await abortP;
    } finally {
      await holder.release();
    }

    expect(abortResult).not.toBeNull();
    expect(abortResult!.aborted).toBe(false);
    expect(abortResult!.botReleased).toBeNull();
    const still = await sql`SELECT 1 FROM synthetic_bot_reservations WHERE bot_user_id = ${bot}`;
    expect(still).toHaveLength(1);
  }, 20000); // holds a lock + waits; needs headroom over the 5s default under parallel load

  it('(A3) draft-teardown after activation reclaims the bot (uncommitFirst)', async () => {
    if (!dbAvailable) return;
    // A genuine draft-teardown (draft abort / ticket failure / pre-match abandon)
    // runs after activation and must reclaim the bot via uncommitFirst.
    const bot = await newBot(`race-a3-${Date.now()}`);
    const lobby = await newWaitingLobby(bot);
    await acquire(bot, lobby);
    await repo.activateLobbyForDraftLocked(lobby); // committed_at set
    const result = await repo.abortRankedAiLobbyLocked(lobby, { uncommitFirst: true });
    expect(result.aborted).toBe(true);
    expect(result.botReleased).toBe(bot);
    const gone = await sql`SELECT 1 FROM synthetic_bot_reservations WHERE bot_user_id = ${bot}`;
    expect(gone).toHaveLength(0);
  });
});

describe('match-creation vs abort TOTAL ORDER on the lobby advisory lock (Sol final)', () => {
  // Match CREATION now takes the same per-lobby advisory lock as its FIRST
  // statement, so it and a concurrent abort are totally ordered. The forbidden
  // SPLIT STATE (match created + lobby torn down / matches.lobby_id nulled) can
  // never occur: either creation wins (match intact, lobby kept, reservation
  // transferred) or abort wins (creation rolls back per P1-D, no orphaned match).

  it('creation-wins (DETERMINISTIC: creation completes first): match intact, lobby kept, transferred; a subsequent abort NO-OPs', async () => {
    if (!dbAvailable) return;
    const { human, bot, lobby } = await fullRankedLobby('order-cw');
    await repo.activateLobbyForDraftLocked(lobby); // draft activated (committed_at)

    // Force creation-first deterministically: run creation to COMPLETION, THEN the
    // abort. Because the reservation is now transferred + an active match exists,
    // the abort's in-lock live-match check no-ops. This proves the creation-wins
    // arm of the total order exactly.
    const created = await matchesService.createMatchFromLobby({
      lobbyId: lobby, mode: 'ranked', variant: 'ranked_sim', hostUserId: human,
      categoryAId: categoryId, categoryBId: null,
    });
    matchIds.push(created.match.id);

    const abortResult = await repo.abortRankedAiLobbyLocked(lobby, { uncommitFirst: true });
    expect(abortResult.aborted).toBe(false); // live match → NO-OP

    const [m] = await sql<{ lobby_id: string | null }[]>`SELECT lobby_id FROM matches WHERE id = ${created.match.id}`;
    expect(m.lobby_id).toBe(lobby); // NOT nulled by a teardown
    const lobbyRows = await sql`SELECT 1 FROM lobbies WHERE id = ${lobby}`;
    expect(lobbyRows).toHaveLength(1); // lobby NOT torn down
    const [res] = await sql<{ match_id: string | null }[]>`SELECT match_id FROM synthetic_bot_reservations WHERE bot_user_id = ${bot}`;
    expect(res.match_id).toBe(created.match.id); // transferred
    // Both players are still members of the live match's lobby.
    const [{ n }] = await sql<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM lobby_members WHERE lobby_id = ${lobby}`;
    expect(n).toBe(2);
  }, 20000);

  it('abort-wins (abort holds the lock first): creation ROLLS BACK, no orphaned match, bot freed', async () => {
    if (!dbAvailable) return;
    const { human, bot, lobby } = await fullRankedLobby('order-aw');
    // NOTE: reservation is UNCOMMITTED here (no activation) so the abort will free it.

    // Hold the lobby advisory lock on a dedicated connection as "the abort", so the
    // real creation tx BLOCKS on its first statement. Run the abort's effect
    // (free reservation + delete lobby) inside the held tx, commit, then let
    // creation proceed → its transfer finds no reservation → rollback (P1-D).
    const holder = await sql.reserve();
    let createOutcome: 'fulfilled' | 'rejected' = 'fulfilled';
    try {
      await holder.unsafe('BEGIN');
      await holder.unsafe(`SELECT pg_advisory_xact_lock(hashtext('ranked_ai_lobby:' || $1))`, [lobby]);
      // Abort effect under the held lock: free the uncommitted reservation + end lobby.
      await holder.unsafe(`DELETE FROM synthetic_bot_reservations WHERE lobby_id = $1 AND match_id IS NULL AND committed_at IS NULL`, [lobby]);
      await holder.unsafe(`DELETE FROM lobby_members WHERE lobby_id = $1`, [lobby]);
      await holder.unsafe(`DELETE FROM lobbies WHERE id = $1`, [lobby]);

      // Creation starts and BLOCKS on the lobby lock (its first statement).
      const createP = matchesService.createMatchFromLobby({
        lobbyId: lobby, mode: 'ranked', variant: 'ranked_sim', hostUserId: human,
        categoryAId: categoryId, categoryBId: null,
      }).then(() => { createOutcome = 'fulfilled'; }, () => { createOutcome = 'rejected'; });
      await delay(200); // creation is blocked behind the held lock

      await holder.unsafe('COMMIT'); // abort commits → releases lock
      await createP;
    } finally {
      await holder.release();
    }

    // Creation ran after the abort committed. The lobby/members are gone (deleted
    // by the abort) so createMatchFromLobby fails its "exactly 2 members" guard OR
    // its transfer finds no reservation → rollback. Either way: NO match committed.
    expect(createOutcome).toBe('rejected');
    const matches = await sql`SELECT 1 FROM matches WHERE lobby_id = ${lobby}`;
    expect(matches).toHaveLength(0);
    const res = await sql`SELECT 1 FROM synthetic_bot_reservations WHERE bot_user_id = ${bot}`;
    expect(res).toHaveLength(0); // bot freed by the abort
  }, 20000); // holds a lock + 200ms delay + blocked creation; headroom under parallel load
});

describe('ranked leave/disconnect: human-member removal is INSIDE the lock (Sol P1)', () => {
  // The 3 ranked leave/disconnect paths route the HUMAN member removal through the
  // locked abort (abortRankedAiLobbyLocked), which removes ALL members only when it
  // proceeds. So a stale disconnect after activation NO-OPs → the human is NOT
  // removed from a live draft; a pre-activation leave removes both + frees the bot.

  it('stale disconnect AFTER activation: abort NO-OPs → BOTH members kept (no bot-vs-nobody)', async () => {
    if (!dbAvailable) return;
    const { human, bot, lobby } = await fullRankedLobby('leave-active');
    await repo.activateLobbyForDraftLocked(lobby); // committed_at set (draft started)

    // A plain leave (no teardown-intent, as the disconnect/leave paths use) must
    // no-op on the committed reservation and NOT remove the human.
    const result = await repo.abortRankedAiLobbyLocked(lobby);
    expect(result.aborted).toBe(false);
    expect(result.removedMemberIds).toHaveLength(0);
    // Both the human and the bot are still lobby members → the draft can proceed
    // as a real bot-vs-human match; the in-match machinery handles any drop.
    const members = await sql<{ user_id: string }[]>`SELECT user_id FROM lobby_members WHERE lobby_id = ${lobby}`;
    expect(new Set(members.map((m) => m.user_id))).toEqual(new Set([human, bot]));
    const reservation = await sql`SELECT 1 FROM synthetic_bot_reservations WHERE bot_user_id = ${bot}`;
    expect(reservation).toHaveLength(1); // reservation kept for the live draft
  });

  it('pre-activation leave (still waiting): human + bot removed, bot reclaimed, lobby ended', async () => {
    if (!dbAvailable) return;
    const { human, bot, lobby } = await fullRankedLobby('leave-waiting');
    // No activation → uncommitted, still 'waiting'.
    const result = await repo.abortRankedAiLobbyLocked(lobby);
    expect(result.aborted).toBe(true);
    expect(result.botReleased).toBe(bot);
    expect(new Set(result.removedMemberIds)).toEqual(new Set([human, bot]));
    // Lobby + both members gone; bot reclaimed.
    const members = await sql`SELECT 1 FROM lobby_members WHERE lobby_id = ${lobby}`;
    expect(members).toHaveLength(0);
    const lobbyRows = await sql`SELECT 1 FROM lobbies WHERE id = ${lobby}`;
    expect(lobbyRows).toHaveLength(0);
    const reservation = await sql`SELECT 1 FROM synthetic_bot_reservations WHERE bot_user_id = ${bot}`;
    expect(reservation).toHaveLength(0);
  });
});
