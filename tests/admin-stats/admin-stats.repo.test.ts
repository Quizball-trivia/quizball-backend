import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

// Renders the repo's real SQL through a recording fake of the postgres.js tag,
// so the tests assert what is sent to the database (not a re-implementation).
const db = vi.hoisted(() => {
  const queries: string[] = [];
  const params: unknown[] = [];
  // hq.games_days rollup state the fake returns; null = no state row (as before the first refresh).
  const rollup: { state: Record<string, unknown> | null; lock: boolean; failOn: string | null } = { state: null, lock: false, failOn: null };
  class Frag {
    constructor(public text: string) {}
    then(resolve: (rows: unknown[]) => unknown, reject?: (e: unknown) => unknown) {
      const text = this.text.replace(/\s+/g, ' ').trim();
      queries.push(text);
      if (rollup.failOn && text.startsWith(rollup.failOn)) return Promise.reject(new Error('boom')).then(resolve, reject);
      if (text.includes('FROM hq.games_rollup_state')) return Promise.resolve(rollup.state ? [rollup.state] : []).then(resolve);
      if (text.includes('pg_try_advisory_xact_lock')) return Promise.resolve([{ ok: rollup.lock }]).then(resolve);
      return Promise.resolve([{ n: 0, dau: 0, wau: 0, mau: 0 }]).then(resolve);
    }
  }
  const render = (v: unknown): string => {
    if (v instanceof Frag) return v.text;
    if (v && typeof v === 'object' && '__ident' in v) {
      return String((v as { __ident: string }).__ident).split('.').map((p) => `"${p}"`).join('.');
    }
    params.push(v);
    return `$${params.length}`;
  };
  const sql = (first: unknown, ...rest: unknown[]) => {
    if (Array.isArray(first) && 'raw' in first) {
      let text = (first as string[])[0];
      rest.forEach((v, i) => { text += render(v) + (first as string[])[i + 1]; });
      return new Frag(text);
    }
    return { __ident: first };
  };
  return { sql, queries, params, rollup };
});

vi.mock('../../src/db/index.js', () => ({
  sql: db.sql,
  withStatementTimeout: (fn: (tx: unknown) => unknown) => fn(db.sql),
}));

// gamesPerDay counts games while refreshing the hq.games_days rollup, then reads the rollup: find the counting query.
const countingQuery = () => [...db.queries].reverse().find((q) => q.includes('UNION ALL') && q.includes("'friendly'"))!;

const { adminStatsRepo, adminPersonsRepo, dailyRunType } = await import('../../src/modules/admin-stats/admin-stats.repo.js');

const DAILY_RUN_TABLES = [
  'ultimo_runs', 'name_chain_runs', 'buscaminas_runs', 'minuto_runs', 'pistas_runs', 'conexiones_runs',
  'dato_falso_runs', 'codenames_runs', 'tenable_runs', 'football_race_runs', 'darts501_runs',
  'grid_daily_runs', 'shared_player_runs',
];

beforeEach(() => {
  db.queries.length = 0;
  db.params.length = 0;
});

describe('Weekend League games', () => {
  it.each([
    ['gamesPerDay', () => adminStatsRepo.gamesPerDay(30)],
    ['gamesBetween', () => adminStatsRepo.gamesBetween('2026-10-01', '2026-10-31')],
  ])('%s counts one row per WL game (tournament_id, game_index) and skips test tournaments', async (_name, run) => {
    await run();
    const q = countingQuery();
    const wl = q.slice(q.indexOf('FROM wl_answers a'));
    // ორშაბათობა show nights are test tournaments but real play, counted as their own mode.
    expect(q).toContain("SELECT wg.at, wg.mode FROM ( SELECT min(a.created_at) AS at, CASE WHEN bool_or(wt.is_test) THEN 'orshabatoba' ELSE 'weekend_league' END AS mode FROM wl_answers a");
    expect(wl).toContain('JOIN wl_tournaments wt ON wt.id = a.tournament_id AND (NOT wt.is_test OR wt.config->>\'event_slug\' = \'orshabatoba\')');
    expect(wl).toContain('GROUP BY a.tournament_id, a.game_index');
    // never one row per answer any more
    expect(q).not.toMatch(/SELECT a\.created_at, 'weekend_league' FROM wl_answers/);
  });
});

describe('WL test tournaments are not player activity', () => {
  it.each([
    ['actives', () => adminStatsRepo.actives()],
    ['dauSeries', () => adminStatsRepo.dauSeries(30)],
  ])('%s joins non-test tournaments for WL identities', async (_name, run) => {
    await run();
    const q = db.queries.at(-1)!;
    const wl = q.slice(q.indexOf('FROM wl_answers a'));
    expect(wl.slice(0, 200)).toContain('JOIN wl_tournaments wt ON wt.id = a.tournament_id AND (NOT wt.is_test OR wt.config->>\'event_slug\' = \'orshabatoba\')');
  });
});

describe('person timelines include every daily game', () => {
  it('maps run tables to event types', () => {
    expect(dailyRunType('minuto_runs')).toBe('minuto');
    expect(dailyRunType('shared_player_runs')).toBe('shared_player');
  });

  it('registered timeline reads all 13 daily run tables by user_id', async () => {
    await adminPersonsRepo.registeredActivity('11111111-1111-4111-8111-111111111111', 50);
    const q = db.queries.at(-1)!;
    for (const table of DAILY_RUN_TABLES) {
      expect(q).toContain(`FROM "${table}" r WHERE "r"."user_id" = `);
    }
    expect(db.params).toEqual(expect.arrayContaining(DAILY_RUN_TABLES.map((t) => t.replace(/_runs$/, ''))));
  });

  it('guest timeline reads all 13 daily run tables by guest_id', async () => {
    await adminPersonsRepo.guestActivity('22222222-2222-4222-8222-222222222222', 50);
    const q = db.queries.at(-1)!;
    for (const table of DAILY_RUN_TABLES) {
      expect(q).toContain(`FROM "${table}" r WHERE "r"."guest_id" = `);
    }
    expect(q).not.toContain('"r"."user_id"');
  });
});

describe('duels count as play', () => {
  it.each([
    ['actives', () => adminStatsRepo.actives()],
    ['dauSeries', () => adminStatsRepo.dauSeries(30)],
  ])('%s includes real registered duel seats', async (_name, run) => {
    await run();
    const q = db.queries.at(-1)!;
    expect(q).toContain(
      "SELECT 'u:' || dp.user_id, dm.started_at FROM duel_matches dm JOIN duel_participants dp ON dp.match_id = dm.id JOIN real_users ru ON ru.id = dp.user_id"
    );
  });

  it.each([
    ['gamesPerDay', () => adminStatsRepo.gamesPerDay(30)],
    ['gamesBetween', () => adminStatsRepo.gamesBetween('2026-10-01', '2026-10-31')],
  ])('%s counts each started duel once (with a real human)', async (_name, run) => {
    await run();
    const q = countingQuery();
    expect(q).toContain("SELECT dm.started_at, 'duel' FROM duel_matches dm WHERE");
    expect(q).toContain('EXISTS (SELECT 1 FROM duel_participants dp JOIN real_users ru ON ru.id = dp.user_id WHERE dp.match_id = dm.id)');
  });
});

describe('registered timeline: Weekend League per game, duels', () => {
  it('groups WL answers into one entry per (tournament_id, game_index), non-test only', async () => {
    await adminPersonsRepo.registeredActivity('11111111-1111-4111-8111-111111111111', 50);
    const q = db.queries.at(-1)!;
    const wl = q.slice(q.indexOf('SELECT min(a.created_at), CASE'), q.indexOf('GROUP BY a.tournament_id, a.game_index') + 40);
    expect(wl).toContain("SELECT min(a.created_at), CASE WHEN bool_or(wt.is_test) THEN 'orshabatoba' ELSE 'weekend_league' END");
    expect(wl).toContain('JOIN wl_tournaments wt ON wt.id = a.tournament_id AND (NOT wt.is_test OR wt.config->>\'event_slug\' = \'orshabatoba\')');
    expect(wl).toContain('WHERE a.user_id = $');
    expect(wl).toContain('GROUP BY a.tournament_id, a.game_index');
    expect(q).toContain("SELECT dm.started_at, 'duel'");
  });

  it('guest timeline has no WL or duel rows (WL needs an account; duel guests are guest-flag users, not guest sessions)', async () => {
    await adminPersonsRepo.guestActivity('22222222-2222-4222-8222-222222222222', 50);
    const q = db.queries.at(-1)!;
    expect(q).not.toContain('wl_answers');
    expect(q).not.toContain('duel_');
    // Lobby matches under the guest's account, also after guest cleanup removed the identity.
    expect(q).toContain('FROM audience.guest_accounts ga WHERE ga.guest_id = $');
  });
});

describe('friend-room play counts', () => {
  it.each([
    ['actives', () => adminStatsRepo.actives()],
    ['dauSeries', () => adminStatsRepo.dauSeries(30)],
  ])('%s includes admitted real registered room seats', async (_name, run) => {
    await run();
    expect(db.queries.at(-1)!).toContain(
      "SELECT 'u:' || rs.user_id, rm.started_at FROM room_matches rm JOIN room_seats rs ON rs.match_id = rm.id AND rs.admitted JOIN real_users ru ON ru.id = rs.user_id"
    );
  });

  it.each([
    ['gamesPerDay', () => adminStatsRepo.gamesPerDay(30)],
    ['gamesBetween', () => adminStatsRepo.gamesBetween('2026-10-01', '2026-10-31')],
  ])('%s counts each started room match once, per room game, with an admitted real human', async (_name, run) => {
    await run();
    const q = countingQuery();
    expect(q).toContain("SELECT rm.started_at, 'room_' || rm.game FROM room_matches rm WHERE");
    expect(q).toContain(
      'EXISTS (SELECT 1 FROM room_seats rs JOIN real_users ru ON ru.id = rs.user_id WHERE rs.match_id = rm.id AND rs.admitted)'
    );
  });

  it('registered timeline lists room games the person was admitted to', async () => {
    await adminPersonsRepo.registeredActivity('11111111-1111-4111-8111-111111111111', 50);
    expect(db.queries.at(-1)!).toContain("SELECT rm.started_at, 'room', jsonb_build_object( 'game', rm.game, 'place', rs.place, 'points', rs.points)");
    expect(db.queries.at(-1)!).toContain('rs.admitted AND rm.started_at IS NOT NULL');
  });
});

describe('30-day windows are Tbilisi calendar days', () => {
  it('MAU counts today and the 29 days before it', async () => {
    await adminStatsRepo.actives();
    const q = db.queries.at(-1)!;
    expect(q).toContain('::date > (now() AT TIME ZONE $');
    expect(q).toMatch(/::date - 30\)::int AS mau/);
  });

  it('the DAU chart and signups cover the last N Tbilisi days, today included', async () => {
    await adminStatsRepo.dauSeries(30);
    expect(db.queries.at(-1)).toMatch(/WHERE \(at AT TIME ZONE \$\d+\)::date > \(now\(\) AT TIME ZONE \$\d+\)::date - \$\d+::int/);
    await adminStatsRepo.signupsPerDay(30);
    expect(db.queries.at(-1)).toMatch(/created_at >= \(\(\(now\(\) AT TIME ZONE \$\d+\)::date - \$\d+::int \+ 1\)::timestamp AT TIME ZONE/);
  });
});

describe('hq.games_days rollup', () => {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tbilisi', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const isRollupRead = (q: string) => /^SELECT to_char\(day, 'YYYY-MM-DD'\) AS day, mode, games FROM hq\.games_days WHERE day BETWEEN/.test(q);
  beforeEach(() => { db.rollup.state = null; db.rollup.lock = false; db.rollup.failOn = null; });

  it('reads a covered, fresh rollup without locking or counting', async () => {
    db.rollup.state = { computed_from: '2000-01-01', complete_through: '2999-01-01', fresh: true, version: 2 };
    await adminStatsRepo.gamesPerDay(30);
    expect(db.queries.some((q) => q.includes('advisory'))).toBe(false);
    expect(db.queries.some((q) => q.startsWith('INSERT INTO hq.games_days'))).toBe(false);
    expect(isRollupRead(db.queries.at(-1)!)).toBe(true);
  });

  it('fills a cold rollup with the gamesInRange count under a try-lock, newest days first', async () => {
    db.rollup.lock = true;
    await adminStatsRepo.gamesPerDay(30);
    const insert = db.queries.find((q) => q.startsWith('INSERT INTO hq.games_days'))!;
    expect(insert).toContain('SELECT wg.at, wg.mode');
    expect(db.queries.some((q) => q.startsWith('SELECT pg_advisory_xact_lock'))).toBe(false); // never waits
    expect(db.queries.some((q) => q.startsWith('UPDATE hq.games_rollup_state'))).toBe(true);
    // The fake never reports coverage, so after its bounded steps the reader gets the raw count, not a partial rollup.
    expect(isRollupRead(db.queries.at(-1)!)).toBe(false);
    expect(db.queries.at(-1)).toContain("'weekend_league'");
  });

  it('serves the raw count when another replica holds the lock on an uncovered window', async () => {
    db.rollup.lock = false;
    await adminStatsRepo.gamesPerDay(30);
    expect(db.queries.some((q) => q.startsWith('INSERT INTO hq.games_days'))).toBe(false);
    expect(db.queries.at(-1)).toContain("'weekend_league'");
  });

  it('serves a covered but stale rollup when another replica is refreshing it', async () => {
    db.rollup.state = { computed_from: '2000-01-01', complete_through: '2999-01-01', fresh: false, recent: true, version: 2 };
    db.rollup.lock = false;
    await adminStatsRepo.gamesPerDay(30);
    expect(isRollupRead(db.queries.at(-1)!)).toBe(true);
  });

  describe('during the switch to rollup version 2 (show games)', () => {
    beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-12-01T10:00:00Z')); });
    afterEach(() => { vi.useRealTimers(); });

    it('recounts a rollup written by an older query version from the first show night, then marks the new version', async () => {
      db.rollup.state = { computed_from: '2026-11-25', complete_through: '2999-01-01', fresh: true, version: 1 };
      db.rollup.lock = true;
      await adminStatsRepo.gamesPerDay(7);
      expect(db.queries.some((q) => q.startsWith('DELETE FROM hq.games_days'))).toBe(true);
      expect(db.params).toContain('2026-11-23');
      const update = db.queries.find((q) => q.startsWith('UPDATE hq.games_rollup_state'))!;
      expect(update).toContain('version = $');
    });

    it('a first fill for a short window still starts at the first show night, so an old replica only writes days before it', async () => {
      db.rollup.lock = true;
      await adminStatsRepo.gamesPerDay(7);
      expect(db.params).toContain('2026-11-23');
    });
  });

  it('a failing refresh never fails the reader', async () => {
    db.rollup.lock = true;
    db.rollup.failOn = 'INSERT INTO hq.games_days';
    await expect(adminStatsRepo.gamesPerDay(30)).resolves.toBeDefined();
    expect(db.queries.at(-1)).toContain("'weekend_league'");
    expect(today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});
