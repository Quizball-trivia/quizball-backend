import { beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

// Invented footballers; every release holds the same two.
const db = vi.hoisted(() => ({ reads: [] as string[], here: new Set<string>(), slow: null as Promise<void> | null, size: 2, growsDuringRead: 0 }));
vi.mock('../../src/db/index.js', () => {
  const sql = async (strings: TemplateStringsArray) => (strings.join('?').includes('footballer_same_man') ? [{ pid: null, same_as: null }] : []);
  return { sql, withStatementTimeout: (run: (tx: unknown) => Promise<unknown>) => run(sql) };
});
vi.mock('../../src/modules/footballers/footballers.repo.js', () => ({ footballersRepo: {
  release: async (id: string) => (db.here.has(id) ? { id, fingerprint: `of-${db.size}`, matcher_version: 1, players: db.size } : null),
  playable: async (ids: string[]) => new Set(ids.filter((id) => db.here.has(id))),
  players: async (id: string) => {
    db.reads.push(id);
    await db.slow;
    const men = [{ pid: 'voro', name: 'Voro Tamsel', game: 'Tamsel', fame: 60, aliases: [] }, { pid: 'tarnt', name: 'Lio Tarnt', game: 'Tarnt', fame: 30, aliases: [] }, { pid: 'zelm', name: 'Zelm Orvik', game: 'Orvik', fame: 20, aliases: [] }].slice(0, db.size);
    if (db.growsDuringRead > 0) { db.growsDuringRead -= 1; db.size = db.size === 2 ? 3 : 2; }
    return men;
  },
} }));

const { footballersService } = await import('../../src/modules/footballers/footballers.service.js');
const { MATCHER_VERSION } = await import('../../src/modules/footballers/footballers.universe.js');
const { frozenUniverse, withReleases } = await import('../../src/modules/wordgame-daily/wordgame-daily.shared.js');
const { LoadFirst } = await import('../../src/modules/daily/daily.service.js');
const { createNameChainDailyService } = await import('../../src/modules/name-chain-daily/name-chain-daily.service.js');

const NOW = new Date('2026-12-28T12:00:00Z');
const day = (id: string, release: string) => [id, { day: id, number: 1, contentVersion: 1, release, seed: 7 }] as const;
const DAYS = new Map([day('2026-10-06', 'oldest'), day('2026-12-01', 'old'), day('2026-12-28', 'new'), day('2026-12-29', 'new'), day('2027-01-20', 'newer')]);

beforeEach(() => { footballersService.forget(); Object.assign(db, { reads: [], here: new Set(['oldest', 'old', 'new', 'newer']), slow: null, size: 2, growsDuringRead: 0 }); });

describe('the footballers of the stored days', () => {
  it('are loaded for today and tomorrow only, and once for both games', async () => {
    expect(MATCHER_VERSION).toBe(1);
    const [a, b] = [withReleases(async () => DAYS, () => NOW), withReleases(async () => new Map(DAYS), () => NOW)];
    const [listed] = await Promise.all([a.warm(), b.warm()]);
    await b.days();
    expect([...listed.keys()]).toEqual([...DAYS.keys()]);
    expect(db.reads).toEqual(['new']);
  });

  it('of an old day are loaded when it is played: first asked for outside the run’s transaction', async () => {
    const listed = await withReleases(async () => DAYS, () => NOW).warm();
    const { release } = listed.get('2026-10-06')!;
    const refused = await frozenUniverse(release, {}, 'latin', false).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(LoadFirst);
    expect(db.reads).toEqual(['new']);
    await (refused as InstanceType<typeof LoadFirst>).load();
    expect((await frozenUniverse(release, {}, 'latin', false)).releaseId).toBe('oldest');
    expect(db.reads).toEqual(['new', 'oldest']);
  });

  it('a day whose release is not here is left out, and looked for again', async () => {
    db.here.delete('old');
    const { days } = withReleases(async () => DAYS, () => NOW);
    expect((await days()).has('2026-12-01')).toBe(false);
    db.here.add('old');
    expect((await days()).has('2026-12-01')).toBe(true);
  });

  it('a release grown in place while it is read is read again, whole', async () => {
    db.growsDuringRead = 1;
    const universe = await footballersService.universe('new');
    expect([universe.size, universe.player('zelm')?.name]).toEqual([3, 'Zelm Orvik']);
    expect(db.reads).toEqual(['new', 'new']);
  });

  it('one that never stops changing is refused, and asked for again the next time', async () => {
    db.growsDuringRead = 3;
    await expect(footballersService.universe('new')).rejects.toThrow('wordgame_release_changing');
    expect((await footballersService.universe('new')).size).toBe(3);
  });
});

describe('three releases at once', () => {
  it('two games taking turns never hold a release twice', async () => {
    const first = new Map<string, unknown>();
    for (const release of ['oldest', 'old', 'new']) first.set(release, await footballersService.universe(release));
    for (const release of ['oldest', 'old', 'new', 'oldest']) {
      expect(footballersService.held(release)).toBe(first.get(release));
      expect(await footballersService.universe(release)).toBe(first.get(release));
    }
    expect(db.reads).toEqual(['oldest', 'old', 'new']);
  });

  it('a release let go while it is still loading is not loaded beside itself', async () => {
    let go!: () => void;
    db.slow = new Promise((resolve) => { go = resolve; });
    const loads = ['oldest', 'old', 'new', 'oldest'].map((release) => footballersService.universe(release));
    go();
    const [a, , , again] = await Promise.all(loads);
    expect(again).toBe(a);
    expect(db.reads.filter((r) => r === 'oldest')).toHaveLength(1);
  });
});

describe('a game on days without their footballers', () => {
  const run = { id: 'r1', day: '2026-12-01', state_version: 1, content_version: 1, user_id: null, guest_id: 'g', ranked: false, done: false, closed: true, state: null as unknown };
  const service = createNameChainDailyService({
    repo: { clock: async () => NOW.getTime(), isClosed: async () => true, getRun: async () => run } as never,
    content: async () => DAYS, contentStale: () => undefined, now: () => NOW, reports: { file: vi.fn() } as never, random: () => 0,
  });

  it('practises on today’s, reviews an old day on its own', async () => {
    expect((await service.practice({ op: 'start', used: [], locale: 'en' } as never)).links[0]!.name).toBe('Voro Tamsel');
    expect(db.reads).toEqual(['new']);
    expect((await service.review('2026-12-01', 'en')).starts).toHaveLength(1);
    expect(db.reads).toEqual(['new', 'old']);
  });

  it('shows a run of an old day with its names, though nothing was in memory', async () => {
    const { newState } = await import('../../src/modules/name-chain-daily/name-chain-daily.rules.js');
    run.state = { ...newState(), ch: [{ p: 'voro', g: true }] };
    const shown = await service.current({ kind: 'guest', guestId: 'g' }, '2026-12-01');
    expect(JSON.stringify(shown)).toContain('Voro Tamsel');
    expect(db.reads).toEqual(['old']);
  });
});
