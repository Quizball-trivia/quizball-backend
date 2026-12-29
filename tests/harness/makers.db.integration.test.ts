import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

/**
 * The makers outside HQ on real Postgres: switches, "Run now", and what machines report.
 *   MAKERS_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_makers   (a database with the hq and harness schemas)
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
const url = process.env.MAKERS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');
db.sql = postgres(url ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 4, onnotice: () => undefined });
const { hqService } = await import('../../src/modules/hq/hq.service.js');
const { makersService, makerSyncBodySchema } = await import('../../src/modules/harness/harness.makers.js');
const { makerIsOn, readSwitches, setSwitch } = await import('../../src/modules/harness/harness.maker-switches.js');

const now = new Date();
const later = (minutes: number) => new Date(now.getTime() + minutes * 60_000);
const sync = (host: 'facts' | 'server' | 'desk', body: Record<string, unknown>, at = now) => makersService.sync(host, makerSyncBodySchema.parse(body), at);
const one = async (id: string, at = now) => (await makersService.list(at)).makers.find((m) => m.id === id)!;

describe.skipIf(!url)('makers outside HQ on real Postgres', () => {
  let founder = true;
  beforeAll(async () => {
    const migration = readFileSync(new URL('../../supabase/migrations/20261223160000_harness_makers.sql', import.meta.url), 'utf8');
    // Always the migration as it is now, never a table an older one left.
    await db.sql`DROP TABLE IF EXISTS harness.maker_runs, harness.makers`;
    await db.sql.begin((tx) => tx.unsafe(migration));
    vi.spyOn(hqService, 'actingMember').mockImplementation(async () => ({ name: 'Test Person', is_founder: founder, kind: 'human', status: 'active' }) as never);
  });
  beforeEach(async () => {
    founder = true;
    await db.sql`DELETE FROM harness.makers`;
    await readSwitches();
  });
  afterAll(async () => { await db.sql.end(); });

  it('turns a maker off for its machine and for the game server, and on again', async () => {
    expect((await sync('facts', { ask: ['career-store'] })).makers).toEqual([{ id: 'career-store', on: true, run: false }]);
    expect((await one('career-store')).connected).toBe(true);
    await makersService.setOn('career-store', false, randomUUID());
    expect((await sync('facts', { ask: ['career-store', 'squad-reader'] })).makers.map((m) => m.on)).toEqual([false, true]);
    expect(makerIsOn('career-store')).toBe(false);
    // Another server learns it when it reads the switches.
    setSwitch('career-store', true);
    await readSwitches();
    expect(makerIsOn('career-store')).toBe(false);
    expect(await one('career-store')).toMatchObject({ state: 'off', isOn: false, switchedBy: 'Test Person' });
    await makersService.setOn('career-store', true, randomUUID());
    expect((await sync('facts', { ask: ['career-store'] })).makers[0].on).toBe(true);
  });

  it('knows the first run of all, also when only the last ones are listed', async () => {
    for (let i = 0; i < 30; i += 1) await sync('facts', { reports: [{ id: 'career-store', event: 'end', result: 'failed', says: 'no', run: `r${i}`, secondsAgo: (40 + i) * 3_600 }] });
    const seen = await one('career-store');
    expect(seen.runs).toHaveLength(26);
    expect(seen.firstRunAt).toBe(later(-69 * 60).toISOString());
    expect((await one('squad-reader')).firstRunAt).toBeNull();
  });

  it('refuses a switch that would change nothing, until the machine has asked', async () => {
    await expect(makersService.setOn('career-store', false, randomUUID())).rejects.toThrow(/change nothing/);
    // The minute's "anything to start?" does not prove that the job itself asks.
    await sync('facts', { ask: ['career-store'], take: true });
    await expect(makersService.setOn('career-store', false, randomUUID())).rejects.toThrow(/change nothing/);
    await sync('facts', { ask: ['career-store'] });
    await makersService.setOn('career-store', false, randomUUID());
    expect((await one('career-store')).state).toBe('off');
    await makersService.setOn('sky-shot-days', false, randomUUID());
    expect((await one('sky-shot-days')).state).toBe('off');
  });

  it('shows what a maker reports that never asks, and gives it no switch', async () => {
    await sync('facts', { reports: [{ id: 'career-store', event: 'end', result: 'failed', says: 'No pages' }] });
    expect(await one('career-store')).toMatchObject({ state: 'failed', connected: false });
    await expect(makersService.setOn('career-store', false, randomUUID())).rejects.toThrow(/change nothing/);
  });

  it('knows a run by its name: short runs, a late end, the same end twice', async () => {
    const start = (run: string, at: Date) => sync('facts', { reports: [{ id: 'career-store', event: 'start', run }] }, at);
    const end = (run: string, at: Date, more = {}) => sync('facts', { reports: [{ id: 'career-store', event: 'end', result: 'ok', run, ...more }] }, at);
    // Two runs in one second, and a server whose clock is a little behind.
    await start('a', now); await end('a', now); await start('b', now); await end('b', new Date(now.getTime() - 200));
    expect((await one('career-store')).state).toBe('ok');
    await end('b', later(1));
    expect((await one('career-store')).runs).toHaveLength(2);
    // HQ did not hear the end of c. It comes ten minutes late, while d runs.
    await start('c', later(10)); await start('d', later(30));
    await end('c', later(31), { result: 'failed', secondsAgo: 600 });
    expect((await one('career-store', later(31))).state).toBe('running');
    // The same when it does not say how long ago it ended.
    await start('e', later(31)); await end('d', later(31));
    expect((await one('career-store', later(31))).state).toBe('running');
    await start('d', later(31));
    await end('d', later(32));
    const m = await one('career-store', later(32));
    expect(m.state).toBe('ok');
    expect(m.runs.map((r) => r.result)).toEqual(['ok', 'failed', 'ok', 'ok']);
  });

  it('lets only a founder switch or start, and nobody switch what has no switch', async () => {
    founder = false;
    await expect(makersService.setOn('career-store', false, randomUUID())).rejects.toThrow(/founder/);
    await expect(makersService.runNow('career-store', randomUUID())).rejects.toThrow(/founder/);
    await expect(makersService.setAgent('fact-checker', false, randomUUID())).rejects.toThrow(/founder/);
    founder = true;
    await expect(makersService.setOn('hand-days', false, randomUUID())).rejects.toThrow(/nothing to switch/);
    await expect(makersService.setOn('old-question-line', false, randomUUID())).rejects.toThrow(/own switch/);
    await expect(makersService.runNow('live-answer-check', randomUUID())).rejects.toThrow(/cannot be started/);
  });

  it('gives "Run now" to exactly one caller, once, and to nobody after it is switched off', async () => {
    await expect(makersService.runNow('career-store', randomUUID(), now)).rejects.toThrow(/not connected/);
    await sync('facts', { ask: ['career-store'], reports: [{ id: 'career-store', event: 'end', result: 'ok' }] });
    await makersService.runNow('career-store', randomUUID(), later(1));
    expect((await one('career-store', later(1))).state).toBe('asked');
    // Asking without taking does not use it up.
    expect((await sync('facts', { ask: ['career-store'] }, later(2))).makers[0].run).toBe(false);
    const got = await Promise.all([1, 2, 3].map(() => sync('facts', { ask: ['career-store'], take: true }, later(2))));
    expect(got.filter((g) => g.makers[0].run)).toHaveLength(1);
    await makersService.runNow('career-store', randomUUID(), later(3));
    await makersService.setOn('career-store', false, randomUUID());
    expect((await sync('facts', { ask: ['career-store'], take: true }, later(4))).makers[0]).toEqual({ id: 'career-store', on: false, run: false });
    // Turning it on again does not bring the old request back.
    await makersService.setOn('career-store', true, randomUUID());
    expect((await sync('facts', { ask: ['career-store'], take: true }, later(5))).makers[0].run).toBe(false);
    await makersService.runNow('career-store', randomUUID(), later(6));
    expect((await sync('facts', { ask: ['career-store'], take: true }, later(30))).makers[0].run).toBe(false);
  });

  it('follows a run from start to end, and writes the same report down once', async () => {
    await sync('facts', { reports: [{ id: 'career-store', event: 'start', says: 'Reading' }] });
    expect(await one('career-store', later(1))).toMatchObject({ state: 'running', says: 'Reading' });
    await expect(makersService.runNow('career-store', randomUUID(), later(1))).rejects.toThrow(/running already/);
    const end = { id: 'career-store', event: 'end', result: 'failed', says: 'No answer from a site', run: 'one' };
    await sync('facts', { reports: [end] }, later(5));
    await sync('facts', { reports: [{ ...end, secondsAgo: 120 }] }, later(7));
    const m = await one('career-store', later(8));
    expect(m).toMatchObject({ state: 'failed', lastOkAt: null, says: 'No answer from a site' });
    expect(m.runs).toEqual([{ at: later(5).toISOString(), result: 'failed', says: 'No answer from a site' }]);
    await sync('facts', { reports: [{ id: 'career-store', event: 'end', result: 'ok' }] }, later(20));
    // A late, older report changes nothing.
    await sync('facts', { reports: [{ ...end, run: 'other', secondsAgo: 660 }] }, later(21));
    expect(await one('career-store', later(22))).toMatchObject({ state: 'ok', lastOkAt: later(20).toISOString() });
  });

  it('does not let a machine speak for, or ask about, what lives elsewhere', async () => {
    await expect(sync('facts', { reports: [{ id: 'sky-shot-builder', event: 'alive' }] })).rejects.toThrow(/does not live/);
    // A wrong line in its list gets no answer and does not silence the rest.
    expect((await sync('server', { ask: ['career-store', 'no-such-maker', 'quiz-pages'] })).makers.map((m) => m.id)).toEqual(['quiz-pages']);
    expect((await one('career-store')).connected).toBe(false);
    // One bad report in a batch: nothing of it is written.
    await expect(sync('facts', { reports: [{ id: 'career-store', event: 'alive' }, { id: 'quiz-pages', event: 'alive' }] })).rejects.toThrow();
    expect((await one('career-store')).state).toBe('silent');
  });

  it('pauses one of HQ\'s own agents', async () => {
    const [a] = await db.sql<Array<{ slug: string; status: string }>>`SELECT slug, status FROM harness.agents ORDER BY slug LIMIT 1`;
    const status = async () => (await db.sql`SELECT status FROM harness.agents WHERE slug = ${a.slug}`)[0].status;
    await makersService.setAgent(a.slug, false, randomUUID());
    expect(await status()).toBe('paused');
    await makersService.setAgent(a.slug, true, randomUUID());
    expect(await status()).toBe('active');
    await expect(makersService.setAgent('no-such-agent', true, randomUUID())).rejects.toThrow(/not found/);
  });
});
