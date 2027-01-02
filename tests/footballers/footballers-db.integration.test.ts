import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';

/**
 * Opt-in, real PostgreSQL with the word game release tables: a clone of the local room test DB with the word game
 * migrations applied (its own database: the room suite truncates the room tables between tests).
 *   WORDGAMES_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_room_test_wordgames
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; }, withStatementTimeout: (run: (tx: unknown) => Promise<unknown>) => run(db.sql) }));

const url = process.env.WORDGAMES_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');

const { footballersService } = await import('../../src/modules/footballers/footballers.service.js');
const { MATCHER_VERSION } = await import('../../src/modules/footballers/footballers.universe.js');
const { forgetSameMan, joined, needRecordsOfOneMan } = await import('../../src/modules/footballers/footballers.same-man.js');
const { activeSpellings } = await import('../../src/modules/footballers/footballers.spellings.js');

// Invented footballers only: the repository is public.
const RELEASE = 'it-release-a';
const OTHER = 'it-release-b';

describe.skipIf(!url)('word game releases on real Postgres', () => {
  const seed = async (id: string, matcher: number, declared: number, names: string[]) => {
    await db.sql`INSERT INTO wordgame_releases (id, fingerprint, matcher_version, players) VALUES (${id}, 'fingerprint-0001', ${matcher}, ${declared})`;
    for (const [i, name] of names.entries()) {
      await db.sql`INSERT INTO wordgame_players (release_id, pid, name, game_name, fame, aliases) VALUES (${id}, ${`p${i}`}, ${name}, ${name.split(' ').pop()!}, ${90 - i}, ${[`Alias ${i}`]})`;
    }
  };

  beforeAll(() => { db.sql = postgres(url!, { max: 2, onnotice: () => undefined }); });
  afterAll(async () => {
    await db.sql`DELETE FROM wordgame_releases WHERE id LIKE 'it-release-%'`;
    await db.sql.end({ timeout: 5 });
  });
  beforeEach(async () => {
    footballersService.forget();
    await db.sql`DELETE FROM wordgame_releases WHERE id LIKE 'it-release-%'`;
  });

  it('loads exactly the release asked for, once per process', async () => {
    await seed(RELEASE, MATCHER_VERSION, 2, ['Tarin Orlen', 'Emir Kosel']);
    await seed(OTHER, MATCHER_VERSION, 1, ['Dago Ravin']);
    const universe = await footballersService.universe(RELEASE);
    expect(universe.size).toBe(2);
    expect(universe.resolve('orlen')).toEqual(['p0']);
    expect(universe.resolve('alias 1')).toEqual(['p1']);
    expect(universe.resolve('ravin')).toEqual([]);
    expect(await footballersService.universe(RELEASE)).toBe(universe);
    expect((await footballersService.universe(OTHER)).resolve('ravin')).toEqual(['p0']);
  });

  it('refuses a release that is missing, half written or built for another matcher, and does not remember the failure', async () => {
    await expect(footballersService.universe(RELEASE)).rejects.toMatchObject({ code: 'wordgame_release_missing' });
    await seed(RELEASE, MATCHER_VERSION, 3, ['Tarin Orlen', 'Emir Kosel']);
    await expect(footballersService.universe(RELEASE)).rejects.toMatchObject({ code: 'wordgame_release_incomplete' });
    await db.sql`UPDATE wordgame_releases SET players = 2 WHERE id = ${RELEASE}`;
    expect((await footballersService.universe(RELEASE)).size).toBe(2);
    await seed(OTHER, MATCHER_VERSION + 1, 1, ['Dago Ravin']);
    await expect(footballersService.universe(OTHER)).rejects.toMatchObject({ code: 'wordgame_release_matcher' });
  });

  it('holds up to 24 aliases per footballer, as the release file schema does', async () => {
    await seed(RELEASE, MATCHER_VERSION, 1, ['Tarin Orlen']);
    const aliases = (n: number) => Array.from({ length: n }, (_, i) => `Orlen ${i + 1}`);
    await db.sql`UPDATE wordgame_players SET aliases = ${aliases(24)} WHERE release_id = ${RELEASE} AND pid = 'p0'`;
    expect((await footballersService.universe(RELEASE)).resolve('orlen 24')).toEqual(['p0']);
    await expect(db.sql`UPDATE wordgame_players SET aliases = ${aliases(25)} WHERE release_id = ${RELEASE} AND pid = 'p0'`)
      .rejects.toMatchObject({ constraint_name: 'chk_wordgame_players_aliases' });
  });

  it('freezes who is held twice once per version, whatever becomes active later', async () => {
    const [stub, his, late, apart, younger] = ['a1', 'a2', 'a3', 'a4', 'a5'].map((n) => `00000000-0000-4000-8000-0000000000${n}`);
    const [one, two] = ['b1', 'b2'].map((n) => `00000000-0000-4000-8000-0000000000${n}`);
    const link = (version: string, from: string, to: string) => db.sql`
      INSERT INTO football_grid_judge_player_identities (judge_version_id, stub_player_id, canonical_player_id) VALUES (${version}, ${from}, ${to})`;
    const activate = async (version: string) => {
      await db.sql`UPDATE football_grid_judge_versions SET status = 'ready', ready_at = now() WHERE id = ${version}`;
      await db.sql`UPDATE football_grid_judge_versions SET status = 'active', activated_at = now() WHERE id = ${version}`;
    };
    // A built version refuses to be deleted: the test takes its own away without the triggers.
    const clear = () => db.sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`DELETE FROM footballer_same_man WHERE version >= 900`;
      await tx`DELETE FROM footballer_same_man_maps WHERE version >= 900`;
      await tx`DELETE FROM football_grid_judge_player_identities WHERE judge_version_id IN (${one}, ${two})`;
      await tx`DELETE FROM football_grid_judge_versions WHERE id IN (${one}, ${two})`;
      await tx`DELETE FROM football_players WHERE id IN (${stub}, ${his}, ${late}, ${apart}, ${younger})`;
    });
    await clear();
    try {
      for (const [id, born, wikidata] of [[stub, null, 'Q900000001'], [his, '1980-05-01', null], [late, null, null], [apart, '1950-01-01', null], [younger, '1990-01-01', null]] as const) {
        await db.sql`INSERT INTO football_players (id, name, date_of_birth, wikidata_id, transfermarkt_id) VALUES (${id}, 'Tarin Orlen', ${born}, ${wikidata}, ${`it-${id}`})`;
      }
      await db.sql`INSERT INTO football_grid_judge_versions (id, label) VALUES (${one}, 'it-one')`;
      await link(one, stub, his);
      await link(one, apart, younger);
      await activate(one);
      const mapOf = async (version: number) => {
        await db.sql`SELECT freeze_footballer_same_man(${version})`;
        const rows = await db.sql<Array<{ pid: string; same_as: string }>>`SELECT pid, same_as FROM footballer_same_man WHERE version = ${version} ORDER BY pid, same_as`;
        return joined(rows.map((row) => [row.pid, row.same_as])).map((ids) => ids.sort());
      };
      // His Wikidata number is him too; men born years apart are two men.
      const first = [[stub, his, 'wd:Q900000001']];
      expect(await mapOf(900)).toEqual(first);
      await db.sql`UPDATE football_grid_judge_versions SET status = 'ready' WHERE id = ${one}`;
      await db.sql`INSERT INTO football_grid_judge_versions (id, label) VALUES (${two}, 'it-two')`;
      await link(two, late, his);
      // Two men born forty years apart who both go to a record without a birthday are not joined through it.
      await link(two, apart, stub);
      await link(two, younger, stub);
      await activate(two);
      expect(await mapOf(900)).toEqual(first);
      expect(await mapOf(901)).toEqual([[his, late]]);
    } finally {
      await clear();
    }
  });

  it('a release is loaded also while who stands in it twice cannot be read', async () => {
    await seed(RELEASE, MATCHER_VERSION, 1, ['Tarin Orlen']);
    await db.sql`ALTER TABLE footballer_same_man RENAME TO footballer_same_man_away`;
    try {
      forgetSameMan();
      expect((await footballersService.universe(RELEASE)).size).toBe(1);
      await expect(needRecordsOfOneMan()).rejects.toThrow();
    } finally {
      await db.sql`ALTER TABLE footballer_same_man_away RENAME TO footballer_same_man`;
      forgetSameMan();
    }
    footballersService.forget();
    expect((await footballersService.universe(RELEASE)).size).toBe(1);
    await expect(needRecordsOfOneMan()).resolves.toBeUndefined();
  });

  it('no client role can read the tables', async () => {
    const grants = await db.sql<Array<{ grantee: string }>>`
      SELECT grantee FROM information_schema.role_table_grants
      WHERE table_schema = 'public' AND table_name IN ('wordgame_releases', 'wordgame_players', 'footballer_same_man', 'footballer_same_man_maps') AND grantee IN ('anon', 'authenticated', 'PUBLIC')
    `;
    expect(grants).toEqual([]);
    const rls = await db.sql<Array<{ relrowsecurity: boolean }>>`SELECT relrowsecurity FROM pg_class WHERE relname IN ('wordgame_releases', 'wordgame_players')`;
    expect(rls.every((r) => r.relrowsecurity)).toBe(true);
  });
});

describe.skipIf(!url)('the spelling list on real Postgres', () => {
  const clear = async () => {
    // Sealed versions never change: only a test may take them away.
    await db.sql`ALTER TABLE footballer_spellings DISABLE TRIGGER footballer_spellings_immutable`;
    await db.sql`DELETE FROM footballer_spellings WHERE version LIKE 'sp-it-%'`;
    await db.sql`ALTER TABLE footballer_spellings ENABLE TRIGGER footballer_spellings_immutable`;
    await db.sql`DELETE FROM footballer_spelling_versions WHERE version LIKE 'sp-it-%'`;
  };
  const store = async (version: string, declared: number, rows: Array<[string, string[]]>) => {
    await db.sql`INSERT INTO footballer_spelling_versions (version, fingerprint, players) VALUES (${version}, ${`fp-${version}`}, ${declared})`;
    for (const [pid, spellings] of rows) await db.sql`INSERT INTO footballer_spellings (version, pid, spellings) VALUES (${version}, ${pid}, ${spellings})`;
    await db.sql`UPDATE footballer_spelling_versions SET sealed = true WHERE version = ${version}`;
  };
  const activate = async (version: string | null) => {
    await db.sql`UPDATE footballer_spelling_versions SET active = false WHERE active`;
    if (version) await db.sql`UPDATE footballer_spelling_versions SET active = true WHERE version = ${version}`;
  };

  beforeAll(async () => { db.sql = postgres(url!, { max: 2, onnotice: () => undefined }); await clear(); });
  afterAll(async () => { await clear(); await db.sql.end({ timeout: 5 }); });

  it('is the active one, another once that is active, and none when none is', async () => {
    expect(await activeSpellings()).toBeNull();
    await store('sp-it-a', 2, [['p0', ['orlinho', 'ორლენა']], ['p1', ['kosela', 'orlinho']]]);
    expect(await activeSpellings()).toBeNull();
    await activate('sp-it-a');
    const list = await activeSpellings();
    expect([list!.version, list!.of('Orlinho'), list!.of('ორ ლენა'), list!.of('orlen'), list!.by('p1')]).toEqual(['sp-it-a', ['p0', 'p1'], ['p0'], [], ['kosela', 'orlinho']]);
    expect(await activeSpellings()).toBe(list);
    await store('sp-it-b', 1, [['p0', ['tarinho']]]);
    await activate('sp-it-b');
    expect((await activeSpellings())!.of('tarinho')).toEqual(['p0']);
    await activate(null);
    expect(await activeSpellings()).toBeNull();
  });

  it('keeps what means him only in his own question apart, and a man may have only that', async () => {
    await db.sql`INSERT INTO footballer_spelling_versions (version, fingerprint, players) VALUES ('sp-it-e', 'fp-e', 2)`;
    await db.sql`INSERT INTO footballer_spellings (version, pid, spellings, in_place) VALUES ('sp-it-e', 'p0', ${['orlinho']}, ${['tarin']}), ('sp-it-e', 'p1', '{}', ${['emir']})`;
    await expect(db.sql`INSERT INTO footballer_spellings (version, pid, spellings) VALUES ('sp-it-e', 'p2', '{}')`).rejects.toThrow('footballer_spellings_spellings_check');
    await db.sql`UPDATE footballer_spelling_versions SET sealed = true WHERE version = 'sp-it-e'`;
    await activate('sp-it-e');
    const list = (await activeSpellings())!;
    expect([list.of('tarin'), list.inPlace('Tarin'), list.of('orlinho'), list.inPlace('orlinho'), list.inPlace('emir'), list.by('p1')]).toEqual([[], ['p0'], ['p0'], [], ['p1'], []]);
    // Going back: only with a list without such texts active, and the texts of this one stay.
    const undo = readFileSync(new URL('../../supabase/rollback/20261231250000_footballer_spellings_in_place_rollback.sql', import.meta.url), 'utf8');
    await expect(db.sql.unsafe(undo)).rejects.toThrow('activate an older one first');
    await activate(null);
    await db.sql.unsafe(undo);
    expect((await db.sql`SELECT in_place FROM footballer_spellings WHERE version = 'sp-it-e' ORDER BY pid`).map((row) => row.in_place)).toEqual([['tarin'], ['emir']]);
  });

  it('refuses a half-written list, and a sealed one never changes', async () => {
    await store('sp-it-c', 3, [['p0', ['orlinho']]]);
    await activate('sp-it-c');
    await expect(activeSpellings()).rejects.toThrow('footballer_spellings_incomplete');
    await activate(null);
    await expect(db.sql`INSERT INTO footballer_spellings (version, pid, spellings) VALUES ('sp-it-c', 'p1', ${['kosela']})`).rejects.toThrow('already sealed');
    await expect(db.sql`UPDATE footballer_spellings SET spellings = ${['kosela']} WHERE version = 'sp-it-c'`).rejects.toThrow('never change');
    await expect(db.sql`UPDATE footballer_spelling_versions SET players = 1 WHERE version = 'sp-it-c'`).rejects.toThrow('never change');
    await db.sql`INSERT INTO footballer_spelling_versions (version, fingerprint, players) VALUES ('sp-it-d', 'fp-d', 1)`;
    await expect(activate('sp-it-d')).rejects.toMatchObject({ code: '23514' });
  });

  it('no client role can read it', async () => {
    const grants = await db.sql`
      SELECT grantee FROM information_schema.role_table_grants
      WHERE table_schema = 'public' AND table_name IN ('footballer_spelling_versions', 'footballer_spellings') AND grantee IN ('anon', 'authenticated', 'PUBLIC')`;
    expect(grants).toHaveLength(0);
    const rls = await db.sql<Array<{ relrowsecurity: boolean }>>`SELECT relrowsecurity FROM pg_class WHERE relname IN ('footballer_spelling_versions', 'footballer_spellings') AND relkind = 'r'`;
    expect(rls.map((r) => r.relrowsecurity)).toEqual([true, true]);
  });
});
