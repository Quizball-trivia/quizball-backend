import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * Opt-in, real PostgreSQL (a schema clone with the rank layer, a season open):
 *   PROFILE_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_profile_test
 * The admin progression edit as one save: XP, the old ladder, the game ranks and the audit record are all written or
 * none is. Invented data only.
 */
const db = await vi.hoisted(async () => {
  const { default: pg } = await import('postgres');
  return { sql: pg(process.env.PROFILE_TEST_DATABASE_URL ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 4, onnotice: () => undefined }) };
});
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));

const url = process.env.PROFILE_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_profile_test[a-z0-9_]*$/.test(url)) throw new Error('Isolated local profile test database required');

const { usersService } = await import('../../src/modules/users/users.service.js');
const { setRankLayerKnownForTests } = await import('../../src/modules/rank/rank.db.js');
const { PLACEMENT_GAMES } = await import('../../src/modules/rank/rank.formula.js');

describe.skipIf(!url)('admin progression edit (real Postgres)', () => {
  let seasonId: number;
  const users: string[] = [];
  const actor = randomUUID();
  const newUser = async (opts: { xp?: number; ladderRp?: number; auction?: number } = {}) => {
    const id = randomUUID();
    await db.sql`INSERT INTO users (id, nickname, total_xp) VALUES (${id}, ${`ap-${id.slice(0, 8)}`}, ${opts.xp ?? 0})`;
    if (opts.ladderRp !== undefined) await db.sql`INSERT INTO ranked_profiles (user_id, rp, tier) VALUES (${id}, ${opts.ladderRp}, 'Bench')`;
    if (opts.auction !== undefined) {
      await db.sql`INSERT INTO game_ratings (subject_kind, subject_id, game_key, season_id, mmr, rp, placement_played) VALUES ('user', ${id}, 'auction', ${seasonId}, ${opts.auction}, ${opts.auction}, ${PLACEMENT_GAMES})`;
    }
    users.push(id);
    return id;
  };
  const state = async (id: string) => {
    const [u] = await db.sql<Array<{ total_xp: string }>>`SELECT total_xp FROM users WHERE id = ${id}`;
    const [ladder] = await db.sql<Array<{ rp: number }>>`SELECT rp FROM ranked_profiles WHERE user_id = ${id}`;
    const [auction] = await db.sql<Array<{ rp: number }>>`SELECT rp FROM game_ratings WHERE subject_id = ${id} AND game_key = 'auction' AND season_id = ${seasonId}`;
    const logs = await db.sql<Array<{ metadata: Record<string, unknown>; actor_user_id: string }>>`SELECT metadata, actor_user_id FROM store_transaction_logs WHERE user_id = ${id} AND event_type = 'admin_progression_adjustment'`;
    return { xp: Number(u.total_xp), ladder: ladder?.rp ?? null, auction: auction?.rp ?? null, logs };
  };

  beforeAll(async () => {
    setRankLayerKnownForTests(true);
    const [season] = await db.sql<Array<{ id: number }>>`SELECT id FROM seasons WHERE status = 'open'`;
    if (!season) throw new Error('The test database needs an open season');
    seasonId = season.id;
    // The admin who makes the edits: the audit record points at a real account.
    await db.sql`INSERT INTO users (id, nickname) VALUES (${actor}, ${`ap-admin-${actor.slice(0, 8)}`})`;
  });
  afterAll(async () => {
    if (url && users.length > 0) {
      await db.sql`DELETE FROM store_transaction_logs WHERE user_id = ANY(${users}::uuid[])`;
      await db.sql`DELETE FROM game_ratings WHERE subject_id = ANY(${users}::uuid[])`;
      await db.sql`DELETE FROM ranked_profiles WHERE user_id = ANY(${users}::uuid[])`;
      await db.sql`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
    }
    if (url) {
      await db.sql`DELETE FROM store_transaction_logs WHERE actor_user_id = ${actor}`;
      await db.sql`DELETE FROM users WHERE id = ${actor}`;
    }
    await db.sql.end();
  });

  it('saves XP, the old ladder and a game rank together, with one audit record of old and new values', async () => {
    const id = await newUser({ xp: 500, ladderRp: 900, auction: 1200 });
    const result = await usersService.adminSetProgression(id, {
      xp: { mode: 'delta', value: 250 },
      rp: { mode: 'set', value: 1000 },
      gameRanks: { auction: { mode: 'set', value: 1400 } },
      reason: 'support grant',
      notify: false,
    }, { actorId: actor });
    expect(result).toMatchObject({ total_xp: 750, rp: 1000, game_ranks: { auction: { rp: 1400, placed: true } } });
    const after = await state(id);
    expect(after).toMatchObject({ xp: 750, ladder: 1000, auction: 1400 });
    expect(after.logs).toHaveLength(1);
    expect(after.logs[0].actor_user_id).toBe(actor);
    expect(after.logs[0].metadata).toMatchObject({
      xp: { oldXp: 500, newXp: 750 },
      rp: { oldRp: 900, newRp: 1000 },
      gameRanks: [{ game: 'auction', oldRp: 1200, newRp: 1400 }],
    });
  });

  it('saves nothing when a later part is refused: the game rank and the XP are undone, no audit record is left', async () => {
    // No profile on the old ladder: its edit is refused after the game rank and the XP were written.
    const id = await newUser({ xp: 500, auction: 1200 });
    await expect(usersService.adminSetProgression(id, {
      xp: { mode: 'set', value: 9000 },
      rp: { mode: 'set', value: 1000 },
      gameRanks: { auction: { mode: 'delta', value: 100 } },
      reason: 'support grant',
      notify: false,
    }, { actorId: actor })).rejects.toThrow(/no ranked profile/);
    expect(await state(id)).toEqual({ xp: 500, ladder: null, auction: 1200, logs: [] });
  });

  it('changes only the game rank when that is all that was asked', async () => {
    const id = await newUser({ xp: 500, ladderRp: 900, auction: 1200 });
    await usersService.adminSetProgression(id, { gameRanks: { auction: { mode: 'delta', value: 50 } }, reason: 'support grant', notify: false }, { actorId: actor });
    expect(await state(id)).toMatchObject({ xp: 500, ladder: 900, auction: 1250 });
  });
});
