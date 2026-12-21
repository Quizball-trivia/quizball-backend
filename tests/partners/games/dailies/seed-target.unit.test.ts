import { describe, expect, it } from 'vitest';
import { parseSeedDatabaseUrl } from '../../../../src/modules/partners/games/dailies/seed-target.js';

describe('content-pool seeder connection guard', () => {
  it('refuses a host list that a URL parser would read as local (review finding)', () => {
    const sneaky = 'postgresql://test:pw@remote.invalid,unused@localhost:5432/quizball_local';
    expect(() => parseSeedDatabaseUrl(sneaky)).toThrow(/exactly one host/);
  });

  it.each([
    ['two @', 'postgresql://a@b@localhost:5432/db'],
    ['query parameter', 'postgresql://u:p@localhost:5432/db?host=remote.invalid'],
  ])('refuses %s', (_name, url) => {
    expect(() => parseSeedDatabaseUrl(url)).toThrow();
  });

  it('builds the connection from validated fields', () => {
    expect(parseSeedDatabaseUrl('postgresql://postgres:p%40ss@localhost:5432/quizball_fc_g2')).toEqual({
      host: '127.0.0.1', port: 5432, user: 'postgres', password: 'p@ss', database: 'quizball_fc_g2', local: true,
    });
    const remote = parseSeedDatabaseUrl('postgresql://postgres.abc:pw@aws-1-eu-central-1.pooler.supabase.com:6543/postgres');
    expect(remote).toMatchObject({ host: 'aws-1-eu-central-1.pooler.supabase.com', port: 6543, local: false });
  });
});
