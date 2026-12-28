import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';

/**
 * Opt-in, real PostgreSQL: which change of a list's names the database lets through. Every write is rolled back.
 *   TENABLE_ROOM_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_room_test_tenable
 */
const url = process.env.TENABLE_ROOM_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');

class Undo extends Error {}

describe.skipIf(!url).each(['ru', 'el', 'ar'])('the %s names a footballer list is read with (real Postgres)', (lang) => {
  let sql: ReturnType<typeof postgres>;
  beforeAll(() => { sql = postgres(url!, { max: 1, onnotice: () => undefined }); });
  afterAll(async () => { await sql.end({ timeout: 5 }); });

  /** A list of two footballers read with version 1. Version 2 names both, version 3 names one of them and somebody else. */
  const after = async (active: number, statement: string): Promise<unknown> => {
    let result: unknown;
    await sql.begin(async (tx) => {
      await tx.unsafe("INSERT INTO wordgame_releases (id, fingerprint, matcher_version, players) VALUES ('2026-01-01-0000aaaa', '0123456789abcdef0123456789abcdef', 1, 2)");
      for (const pid of ['it-a', 'it-b']) await tx.unsafe(`INSERT INTO wordgame_players (release_id, pid, name, game_name, fame, aliases) VALUES ('2026-01-01-0000aaaa', '${pid}', 'Varnik', 'Varnik', 1, '{}')`);
      await tx.unsafe(`UPDATE wordgame_${lang}_versions SET active = false WHERE active`);
      for (const [n, pids] of [[1, ['it-a', 'it-b']], [2, ['it-a', 'it-b']], [3, ['it-a', 'it-c']]] as const) {
        await tx.unsafe(`INSERT INTO wordgame_${lang}_versions (version, fingerprint, players) VALUES ('it-${lang}-${n}', 'fp-it-${n}', 2)`);
        for (const pid of pids) await tx.unsafe(`INSERT INTO wordgame_${lang}_names (version, pid, name_${lang}, game_name_${lang}, fame) VALUES ('it-${lang}-${n}', '${pid}', 'x', 'x', 1)`);
      }
      if (lang === 'ar') await tx.unsafe("UPDATE wordgame_ar_versions SET sealed = true WHERE version LIKE 'it-ar-%'");
      await tx.unsafe(`UPDATE wordgame_${lang}_versions SET active = true WHERE version = 'it-${lang}-${active}'`);
      await tx.unsafe(`INSERT INTO tenable_${lang}_releases (kind, release_id, players_version) VALUES ('player', '2026-01-01-0000aaaa', 'it-${lang}-1')`);
      await tx.unsafe(`INSERT INTO tenable_${lang}_releases (kind, release_id, players_version) VALUES ('player', 'it-empty', 'it-${lang}-1')`);
      await tx.unsafe(`INSERT INTO tenable_${lang}_name_sets (version, fingerprint, entities) VALUES ('it-${lang}-set', 'fp-it-set', 1)`);
      await tx.unsafe(`INSERT INTO tenable_${lang}_releases (kind, release_id, names_version) VALUES ('club', 'it-clubs', 'it-${lang}-set')`);
      await tx.unsafe(statement.replaceAll('{t}', `tenable_${lang}_releases`).replaceAll('{v}', `it-${lang}`));
      result = (await tx.unsafe(`SELECT players_version FROM tenable_${lang}_releases WHERE release_id = '2026-01-01-0000aaaa'`))[0]?.players_version;
      throw new Undo();
    }).catch((error: unknown) => { if (!(error instanceof Undo)) throw error; });
    return result;
  };

  it('move to the active version when it names everybody on the list', async () => {
    expect(await after(2, "UPDATE {t} SET players_version = '{v}-2' WHERE release_id = '2026-01-01-0000aaaa'")).toBe(`it-${lang}-2`);
  });

  it.each([
    ['a version that is not active', 1, "UPDATE {t} SET players_version = '{v}-2' WHERE release_id = '2026-01-01-0000aaaa'"],
    ['a version that misses a footballer of the list', 3, "UPDATE {t} SET players_version = '{v}-3' WHERE release_id = '2026-01-01-0000aaaa'"],
    ['another list', 2, "UPDATE {t} SET players_version = '{v}-2', release_id = 'it-other' WHERE release_id = '2026-01-01-0000aaaa'"],
    ['names for a list without footballers', 2, "UPDATE {t} SET players_version = '{v}-2' WHERE release_id = 'it-empty'"],
    ['the version it has', 1, "UPDATE {t} SET players_version = players_version WHERE release_id = '2026-01-01-0000aaaa'"],
    ['another date', 2, "UPDATE {t} SET players_version = '{v}-2', created_at = created_at - interval '1 day' WHERE release_id = '2026-01-01-0000aaaa'"],
    ['a list of clubs', 2, "UPDATE {t} SET players_version = '{v}-2', names_version = NULL WHERE release_id = 'it-clubs'"],
    ['no names', 2, "UPDATE {t} SET players_version = NULL WHERE release_id = '2026-01-01-0000aaaa'"],
    ['a delete', 2, "DELETE FROM {t} WHERE release_id = '2026-01-01-0000aaaa'"],
  ])('never change to %s', async (_what, active, statement) => {
    await expect(after(active, statement)).rejects.toThrow('written once');
  });
});
