import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * Opt-in, real PostgreSQL (a schema clone with the rank layer, a season open):
 *   PROFILE_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_profile_test
 * The CMS's per-game rank edit: what it reads for a page of players and what a set or a grant writes. Invented data only.
 */
const db = await vi.hoisted(async () => {
  const { default: pg } = await import('postgres');
  return { sql: pg(process.env.PROFILE_TEST_DATABASE_URL ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 4, onnotice: () => undefined }) };
});
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));

const url = process.env.PROFILE_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_profile_test[a-z0-9_]*$/.test(url)) throw new Error('Isolated local profile test database required');

const { adminGameRanksOf, adminSetGameRanks, adminSetGameRanksInTx, ADMIN_RANK_MAX } = await import('../../src/modules/users/admin-game-ranks.js');
const { setRankLayerKnownForTests } = await import('../../src/modules/rank/rank.db.js');
const { ELO_FLOOR, PLACEMENT_GAMES } = await import('../../src/modules/rank/rank.formula.js');

type Game = 'kickoff' | 'tic_tac_toe' | 'auction';
const adminSetGameRank = async (userId: string, game: Game, change: { mode: 'set' | 'delta'; value: number }) => {
  const [result] = await adminSetGameRanks(userId, [{ game, ...change }]);
  return { oldRp: result.oldRp, newRp: result.newRp };
};

describe.skipIf(!url)('admin game ranks (real Postgres)', () => {
  let seasonId: number;
  const users: string[] = [];
  const newUser = async () => {
    const id = randomUUID();
    await db.sql`INSERT INTO users (id, nickname) VALUES (${id}, ${`ar-${id.slice(0, 8)}`})`;
    users.push(id);
    return id;
  };
  const row = async (userId: string, gameKey: string) => {
    const [r] = await db.sql<Array<{ subject_kind: string; mmr: number; rp: number; peak_rp: number; placement_played: number; games: number }>>`
      SELECT subject_kind, mmr, rp, peak_rp, placement_played, games FROM game_ratings WHERE subject_id = ${userId} AND game_key = ${gameKey} AND season_id = ${seasonId}`;
    return r ? { ...r, mmr: Number(r.mmr) } : null;
  };

  beforeAll(async () => {
    setRankLayerKnownForTests(true);
    const [season] = await db.sql<Array<{ id: number }>>`SELECT id FROM seasons WHERE status = 'open'`;
    if (!season) throw new Error('The test database needs an open season');
    seasonId = season.id;
  });
  afterAll(async () => {
    if (url && users.length > 0) {
      await db.sql`DELETE FROM game_ratings WHERE subject_id = ANY(${users}::uuid[])`;
      await db.sql`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
    }
    await db.sql.end();
  });

  it('lists the three games separately, and a game never played as no rank', async () => {
    const [a, b] = [await newUser(), await newUser()];
    await db.sql`
      INSERT INTO game_ratings (subject_kind, subject_id, game_key, season_id, mmr, rp, placement_played, peak_rp) VALUES
        ('user', ${a}, 'zone_match', ${seasonId}, 1210, 1210, ${PLACEMENT_GAMES}, 1250),
        ('user', ${a}, 'auction', ${seasonId}, 990, 990, 1, 0),
        ('user', ${a}, 'tenable', ${seasonId}, 1500, 1500, ${PLACEMENT_GAMES}, 1500)`;
    const ranks = await adminGameRanksOf([a, b]);
    expect(ranks?.get(a)).toEqual({
      kickoff: { rp: 1210, placement_played: PLACEMENT_GAMES, placed: true },
      tic_tac_toe: { rp: null, placement_played: 0, placed: false },
      auction: { rp: 990, placement_played: 1, placed: false },
    });
    expect(ranks?.get(b)?.auction).toEqual({ rp: null, placement_played: 0, placed: false });
  });

  it('sets one game only: the Elo and the shown rank together, the best raised for a placed player', async () => {
    const id = await newUser();
    await db.sql`
      INSERT INTO game_ratings (subject_kind, subject_id, game_key, season_id, mmr, rp, placement_played, games, peak_rp) VALUES
        ('user', ${id}, 'auction', ${seasonId}, 1100, 1100, ${PLACEMENT_GAMES}, 7, 1150),
        ('user', ${id}, 'zone_match', ${seasonId}, 1300, 1300, ${PLACEMENT_GAMES}, 4, 1300)`;
    expect(await adminSetGameRank(id, 'auction', { mode: 'set', value: 1400 })).toEqual({ oldRp: 1100, newRp: 1400 });
    expect(await row(id, 'auction')).toMatchObject({ mmr: 1400, rp: 1400, peak_rp: 1400, placement_played: PLACEMENT_GAMES, games: 7 });
    expect(await row(id, 'zone_match')).toMatchObject({ mmr: 1300, rp: 1300 });

    // Lowered: the season's best stays where it was reached.
    expect(await adminSetGameRank(id, 'auction', { mode: 'delta', value: -300 })).toEqual({ oldRp: 1400, newRp: 1100 });
    expect(await row(id, 'auction')).toMatchObject({ mmr: 1100, rp: 1100, peak_rp: 1400 });
  });

  it('holds the result between the Elo floor and the ceiling', async () => {
    const id = await newUser();
    await db.sql`INSERT INTO game_ratings (subject_kind, subject_id, game_key, season_id, mmr, rp, placement_played) VALUES ('user', ${id}, 'football_grid', ${seasonId}, 900, 900, ${PLACEMENT_GAMES})`;
    expect((await adminSetGameRank(id, 'tic_tac_toe', { mode: 'set', value: 0 })).newRp).toBe(ELO_FLOOR);
    expect((await adminSetGameRank(id, 'tic_tac_toe', { mode: 'delta', value: 10_000 })).newRp).toBe(ADMIN_RANK_MAX);
  });

  it('opens a rank for a player who has not played the game: placement still to play, no best yet', async () => {
    const id = await newUser();
    expect(await adminSetGameRank(id, 'kickoff', { mode: 'set', value: 1500 })).toEqual({ oldRp: null, newRp: 1500 });
    expect(await row(id, 'zone_match')).toMatchObject({ subject_kind: 'user', mmr: 1500, rp: 1500, peak_rp: 0, placement_played: 0, games: 0 });
    await expect(adminSetGameRank(id, 'auction', { mode: 'delta', value: 50 })).rejects.toThrow(/no rank in this game yet/);
    expect(await row(id, 'auction')).toBeNull();
  });

  it('changes nothing when one of several games is refused', async () => {
    const id = await newUser();
    // Auction is written first (the games go in key order); the refusal of Kickoff must undo it.
    await db.sql`INSERT INTO game_ratings (subject_kind, subject_id, game_key, season_id, mmr, rp, placement_played) VALUES ('user', ${id}, 'auction', ${seasonId}, 1200, 1200, ${PLACEMENT_GAMES})`;
    await expect(adminSetGameRanks(id, [
      { game: 'auction', mode: 'delta', value: 100 },
      { game: 'kickoff', mode: 'delta', value: 100 },
    ])).rejects.toThrow(/no rank in this game yet/);
    expect(await row(id, 'auction')).toMatchObject({ mmr: 1200, rp: 1200 });
    expect(await row(id, 'zone_match')).toBeNull();
  });

  it('is undone with the rest of the request when a later write of the same transaction fails', async () => {
    const id = await newUser();
    await db.sql`INSERT INTO game_ratings (subject_kind, subject_id, game_key, season_id, mmr, rp, placement_played) VALUES ('user', ${id}, 'auction', ${seasonId}, 1200, 1200, ${PLACEMENT_GAMES})`;
    await expect(db.sql.begin(async (tx) => {
      await adminSetGameRanksInTx(tx as never, id, [{ game: 'auction', mode: 'delta', value: 100 }]);
      throw new Error('the XP write failed');
    })).rejects.toThrow('the XP write failed');
    expect(await row(id, 'auction')).toMatchObject({ mmr: 1200, rp: 1200 });
  });

  it('sets several games in one go and reports each', async () => {
    const id = await newUser();
    const results = await adminSetGameRanks(id, [
      { game: 'kickoff', mode: 'set', value: 1300 },
      { game: 'auction', mode: 'set', value: 1250 },
    ]);
    expect(results.map((r) => [r.game, r.oldRp, r.newRp]).sort()).toEqual([['auction', null, 1250], ['kickoff', null, 1300]]);
    expect(await row(id, 'football_grid')).toBeNull();
  });

  it('refuses a deleted account, a guest and a computer player, and opens no rank for them', async () => {
    const [gone, guest, bot] = [await newUser(), await newUser(), await newUser()];
    await db.sql`UPDATE users SET is_deleted = true WHERE id = ${gone}`;
    await db.sql`UPDATE users SET is_guest = true WHERE id = ${guest}`;
    await db.sql`UPDATE users SET is_ai = true WHERE id = ${bot}`;
    await expect(adminSetGameRank(gone, 'auction', { mode: 'set', value: 1400 })).rejects.toThrow(/deleted/);
    await expect(adminSetGameRank(guest, 'auction', { mode: 'set', value: 1400 })).rejects.toThrow(/registered player/);
    await expect(adminSetGameRank(bot, 'auction', { mode: 'set', value: 1400 })).rejects.toThrow(/registered player/);
    for (const id of [gone, guest, bot]) expect(await row(id, 'auction')).toBeNull();
  });

  it('reads a player whose id was given in upper case', async () => {
    const id = await newUser();
    await adminSetGameRank(id.toUpperCase(), 'auction', { mode: 'set', value: 1111 });
    expect((await adminGameRanksOf([id.toUpperCase()]))?.get(id)?.auction.rp).toBe(1111);
  });
});
