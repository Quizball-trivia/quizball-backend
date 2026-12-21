import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Opt-in, real PostgreSQL (a schema clone with the rank layer and the profile privacy columns, season 3 open):
 *   PROFILE_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_profile_test
 * GET /rank/users/:id/games: who may see a player's per-game standings (Stats visibility, the Collection's target
 * rules), what an open season and a finished one list, and the places computed in one statement. Invented data only.
 */
const db = await vi.hoisted(async () => {
  const { default: pg } = await import('postgres');
  return { sql: pg(process.env.PROFILE_TEST_DATABASE_URL ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 8, onnotice: () => undefined }) };
});
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));

const url = process.env.PROFILE_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_profile_test[a-z0-9_]*$/.test(url)) throw new Error('Isolated local profile test database required');

const { config } = await import('../../src/core/config.js');
const { userGameStandings } = await import('../../src/modules/rank/rank.profile.js');
const { rankRepo } = await import('../../src/modules/rank/rank.repo.js');
const { rankService } = await import('../../src/modules/rank/rank.service.js');
const { writeProfileSettings } = await import('../../src/modules/profile-items/profile-privacy.js');
const { PLACEMENT_GAMES } = await import('../../src/modules/rank/rank.formula.js');

const ON = ['tenable', 'zone_match', 'football_grid'];

const newUser = async (opts: { ai?: boolean; guest?: boolean; banned?: boolean; deleted?: boolean } = {}) => {
  const id = randomUUID();
  await db.sql`
    INSERT INTO users (id, nickname, is_ai, ai_kind, is_guest, is_banned, is_deleted)
    VALUES (${id}, ${`rk-${id.slice(0, 8)}`}, ${opts.ai ?? false}, ${opts.ai ? 'persistent' : null}, ${opts.guest ?? false}, ${opts.banned ?? false}, ${opts.deleted ?? false})`;
  return id;
};
const befriend = async (a: string, b: string) => {
  const [low, high] = [a, b].sort();
  await db.sql`INSERT INTO friendships (user_low_id, user_high_id) VALUES (${low}, ${high})`;
};
const rate = async (userId: string, game: string, seasonId: number, r: { rp: number; placement?: number; kind?: 'user' | 'bot'; wins?: number; losses?: number; at?: Date }) => {
  const placement = r.placement ?? PLACEMENT_GAMES;
  const wins = r.wins ?? 2;
  const losses = r.losses ?? 1;
  await db.sql`
    INSERT INTO game_ratings (subject_kind, subject_id, game_key, season_id, mmr, rp, placement_played, games, wins, draws, losses, peak_rp, updated_at)
    VALUES (${r.kind ?? 'user'}, ${userId}, ${game}, ${seasonId}, 1000, ${r.rp}, ${placement}, ${wins + losses}, ${wins}, 0, ${losses}, ${placement >= PLACEMENT_GAMES ? r.rp + 10 : 0}, ${r.at ?? new Date()})`;
};

describe.skipIf(!url)('GET /rank/users/:id/games (real Postgres)', () => {
  let open: { id: number; number: number };
  const savedGames = [...config.SEASON3_RANKED_GAMES];
  const closedSeasons: number[] = [];

  beforeAll(async () => {
    const season = await rankRepo.openSeason();
    if (!season) throw new Error('The test database needs an open season');
    open = season;
  });
  beforeEach(() => {
    config.SEASON3_PROFILE_ENABLED = true;
    config.SEASON3_RANKED_GAMES = [...ON];
  });
  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => {
    config.SEASON3_PROFILE_ENABLED = false;
    config.SEASON3_RANKED_GAMES = savedGames;
    if (closedSeasons.length > 0) {
      await db.sql`DELETE FROM game_ratings WHERE season_id = ANY(${closedSeasons}::int[])`;
      await db.sql`DELETE FROM seasons WHERE id = ANY(${closedSeasons}::int[])`;
    }
    await db.sql.end();
  });

  const closedSeason = async () => {
    const [{ max }] = await db.sql<Array<{ max: number }>>`SELECT COALESCE(max(number), 0)::int + 1000 AS max FROM seasons`;
    const [row] = await db.sql<Array<{ id: number; number: number }>>`
      INSERT INTO seasons (number, status, starts_at, ends_at) VALUES (${max}, 'closed', now() - interval '90 days', now() - interval '1 day') RETURNING id, number`;
    closedSeasons.push(row!.id);
    return row!;
  };

  it('self: every open game, the unplayed ones as zero, the places those of the world table', async () => {
    const me = await newUser();
    await writeProfileSettings(me, { statsVisibility: 'only_me' });
    await rate(me, 'tenable', open.id, { rp: 640 });
    await rate(me, 'zone_match', open.id, { rp: 0, placement: 2, wins: 1, losses: 1 });
    const positionsSpy = vi.spyOn(rankRepo, 'positions');
    const positionSpy = vi.spyOn(rankRepo, 'position');
    const res = await userGameStandings(me, me);
    // Places: one statement for every placed game, never one per game.
    expect(positionsSpy).toHaveBeenCalledTimes(1);
    expect(positionsSpy).toHaveBeenCalledWith(['tenable'], open.id, me);
    expect(positionSpy).not.toHaveBeenCalled();
    expect(res).toMatchObject({ viewerId: me, visibility: 'only_me', visible: true, season: open.number });
    expect(res.games.map((g) => g.game)).toEqual(ON);
    const [tenable, zone, grid] = res.games;
    const place = await rankRepo.position('tenable', open.id, me);
    const { userId: standingOf, ...mine } = (await rankService.me(me, 'tenable'))!;
    expect(standingOf).toBe(me);
    expect(tenable).toEqual({ ...mine, rank: place!.rank, total: place!.total });
    expect(tenable).toMatchObject({ placed: true, rp: 640, tier: expect.any(String), peakRp: 650, games: 3, wins: 2, losses: 1 });
    expect(zone).toMatchObject({ game: 'zone_match', placed: false, placement: { played: 2, needed: PLACEMENT_GAMES }, games: 2 });
    expect(zone).not.toHaveProperty('rp');
    expect(grid).toEqual({ game: 'football_grid', season: open.number, placed: false, placement: { played: 0, needed: PLACEMENT_GAMES }, games: 0, wins: 0, draws: 0, losses: 0, bands: expect.any(Array) });
  });

  it('a user with no ratings: every open game listed, none placed', async () => {
    const owner = await newUser();
    const viewer = await newUser();
    const res = await userGameStandings(viewer, owner);
    expect(res.visible).toBe(true);
    expect(res.games).toHaveLength(ON.length);
    expect(res.games.every((g) => !g.placed && g.games === 0 && g.placement.played === 0)).toBe(true);
  });

  it('Stats visibility: everyone sees "everyone"; friends see "friends"; nobody else sees "only_me"', async () => {
    const owner = await newUser();
    const friend = await newUser();
    const stranger = await newUser();
    await befriend(owner, friend);
    await rate(owner, 'tenable', open.id, { rp: 700 });

    let res = await userGameStandings(stranger, owner);
    expect(res).toMatchObject({ viewerId: stranger, visibility: 'everyone', visible: true });
    expect(res.games.find((g) => g.game === 'tenable')).toMatchObject({ placed: true, rp: 700 });

    await writeProfileSettings(owner, { statsVisibility: 'friends' });
    expect(await userGameStandings(stranger, owner)).toEqual({ viewerId: stranger, visibility: 'friends', visible: false, season: null, games: [] });
    res = await userGameStandings(friend, owner);
    expect(res).toMatchObject({ visibility: 'friends', visible: true });
    expect(res.games.find((g) => g.game === 'tenable')).toMatchObject({ rp: 700 });

    await writeProfileSettings(owner, { statsVisibility: 'only_me' });
    expect(await userGameStandings(friend, owner)).toEqual({ viewerId: friend, visibility: 'only_me', visible: false, season: null, games: [] });
    expect((await userGameStandings(owner, owner)).visible).toBe(true);
    // The Collection's own visibility plays no part.
    await writeProfileSettings(owner, { statsVisibility: 'everyone', collectionVisibility: 'only_me' });
    expect((await userGameStandings(stranger, owner)).visible).toBe(true);
  });

  it('a banned player shows nothing to others, still everything to themself', async () => {
    const owner = await newUser({ banned: true });
    const viewer = await newUser();
    await rate(owner, 'tenable', open.id, { rp: 500 });
    expect(await userGameStandings(viewer, owner)).toEqual({ viewerId: viewer, visibility: 'everyone', visible: false, season: null, games: [] });
    expect((await userGameStandings(owner, owner)).games.find((g) => g.game === 'tenable')).toMatchObject({ rp: 500 });
  });

  it('a roster bot is a visible player with its own ratings; guests and deleted accounts are not found', async () => {
    const bot = await newUser({ ai: true });
    const viewer = await newUser();
    await rate(bot, 'zone_match', open.id, { rp: 420, kind: 'bot' });
    const res = await userGameStandings(viewer, bot);
    expect(res.visible).toBe(true);
    expect(res.games.find((g) => g.game === 'zone_match')).toMatchObject({ placed: true, rp: 420 });
    await expect(userGameStandings(viewer, await newUser({ guest: true }))).rejects.toMatchObject({ statusCode: 404 });
    await expect(userGameStandings(viewer, await newUser({ deleted: true }))).rejects.toMatchObject({ statusCode: 404 });
    await expect(userGameStandings(viewer, randomUUID())).rejects.toMatchObject({ statusCode: 404 });
  });

  it('nothing switched on, or no open season: an empty list, not an error', async () => {
    const owner = await newUser();
    const viewer = await newUser();
    await rate(owner, 'tenable', open.id, { rp: 300 });
    config.SEASON3_RANKED_GAMES = [];
    expect(await userGameStandings(viewer, owner)).toEqual({ viewerId: viewer, visibility: 'everyone', visible: true, season: null, games: [] });
    config.SEASON3_RANKED_GAMES = [...ON];
    vi.spyOn(rankRepo, 'openSeason').mockResolvedValue(null);
    expect(await userGameStandings(viewer, owner)).toEqual({ viewerId: viewer, visibility: 'everyone', visible: true, season: null, games: [] });
  });

  it('the Season 3 profile switched off: refused like the Collection read', async () => {
    const owner = await newUser();
    config.SEASON3_PROFILE_ENABLED = false;
    await expect(userGameStandings(owner, owner)).rejects.toMatchObject({ statusCode: 403, code: 'feature_disabled' });
  });

  it('a finished season: only the games played in it, with that season\'s places; unknown season: empty', async () => {
    const past = await closedSeason();
    const owner = await newUser();
    const viewer = await newUser();
    const rival = await newUser();
    await rate(owner, 'zone_match', past.id, { rp: 900 });
    await rate(rival, 'zone_match', past.id, { rp: 1200 });
    await rate(owner, 'darts501', past.id, { rp: 0, placement: 1, wins: 0, losses: 1 });
    await rate(owner, 'tenable', open.id, { rp: 300 });
    const res = await userGameStandings(viewer, owner, past.number);
    expect(res.season).toBe(past.number);
    // Listed whatever is switched on now (darts501 is not), only what was played then.
    expect(res.games.map((g) => g.game).sort()).toEqual(['darts501', 'zone_match']);
    expect(res.games.find((g) => g.game === 'zone_match')).toMatchObject({ placed: true, rp: 900, rank: 2, total: 2, season: past.number });
    expect(res.games.find((g) => g.game === 'darts501')).toMatchObject({ placed: false, placement: { played: 1 } });
    // The open season's number is the open season.
    expect((await userGameStandings(viewer, owner, open.number)).games.map((g) => g.game)).toEqual(ON);
    expect(await userGameStandings(viewer, owner, past.number + 500)).toEqual({ viewerId: viewer, visibility: 'everyone', visible: true, season: null, games: [] });
    // Privacy covers past seasons too.
    await writeProfileSettings(owner, { statsVisibility: 'only_me' });
    expect((await userGameStandings(viewer, owner, past.number)).visible).toBe(false);
  });

  it('positions() agrees with position() for every game at once (bots below the tenth person only)', async () => {
    const season = await closedSeason();
    const people: string[] = [];
    const t0 = Date.now() - 60_000;
    for (let i = 0; i < 11; i++) {
      const id = await newUser();
      people.push(id);
      await rate(id, 'zone_match', season.id, { rp: 1000 + i * 50, at: new Date(t0 + i) });
      if (i < 4) await rate(id, 'tenable', season.id, { rp: 500 + i * 10, at: new Date(t0 + i) });
    }
    // Same RP as somebody: ties go by who got there first.
    const tie = await newUser();
    await rate(tie, 'zone_match', season.id, { rp: 1100, at: new Date(t0 + 100) });
    const lowBot = await newUser({ ai: true });
    const highBot = await newUser({ ai: true });
    await rate(lowBot, 'zone_match', season.id, { rp: 1020, kind: 'bot' });
    await rate(highBot, 'zone_match', season.id, { rp: 5000, kind: 'bot' });
    for (const id of [...people, tie, lowBot, highBot]) {
      const all = await rankRepo.positions(['zone_match', 'tenable', 'football_grid'], season.id, id);
      for (const game of ['zone_match', 'tenable', 'football_grid']) {
        expect(all.get(game) ?? null, `${game} ${id}`).toEqual(await rankRepo.position(game, season.id, id));
      }
    }
    expect((await rankRepo.positions(['zone_match'], season.id, highBot)).size).toBe(0);
    expect((await rankRepo.positions(['zone_match'], season.id, lowBot)).get('zone_match')).toMatchObject({ total: 13 });
    expect(await rankRepo.positions([], season.id, people[0]!)).toEqual(new Map());
  });
});
