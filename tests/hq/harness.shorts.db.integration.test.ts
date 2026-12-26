import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import '../setup.js';

/** SHORTS_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_shorts */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
const url = process.env.SHORTS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local test database required');
db.sql = postgres(url ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 4, onnotice: () => undefined });
const { config } = await import('../../src/core/config.js');
const { shortsService: shorts, shortsSyncSchema } = await import('../../src/modules/harness/harness.shorts.js');

const ana = { id: null, name: 'Ana' };
const view = { maker: { on: true, auto: false, perDay: 2 }, videos: [], shorts: [{ id: 's1', title: 'A made-up title', versions: [{ n: 1 }, { n: 2 }] }] };
const sync = (body: object = {}, now?: Date) => shorts.sync(shortsSyncSchema.parse(body), now);

describe.skipIf(!url)('Shorts on real Postgres', () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    await db.sql`TRUNCATE harness.shorts_asks`;
    await db.sql`UPDATE harness.shorts_board SET view = NULL, seen_at = NULL, looked_at = NULL`;
  });
  afterAll(() => db.sql.end());

  it('shows an empty page before the maker was ever here, then what it sent, and when it is gone', async () => {
    expect(await shorts.view()).toMatchObject({ maker: { on: false }, videos: [], shorts: [], asks: [] });
    await sync({ view });
    expect(await shorts.view()).toMatchObject({ maker: { on: true }, shorts: view.shorts });
    expect((await shorts.view(new Date(Date.now() + 180_000))).maker.on).toBe(false);
    await sync({}, new Date(Date.now() + 60_000));
    expect(await shorts.view()).toMatchObject({ shorts: view.shorts });
  });
  it('asks the maker to come often only while the page is open', async () => {
    expect((await sync()).every).toBe(10);
    await shorts.view();
    expect((await sync()).every).toBe(2);
    expect((await sync({}, new Date(Date.now() + 180_000))).every).toBe(10);
  });
  it('gives asks in order until they are answered, and tells the person what the maker said', async () => {
    await sync({ view });
    const first = shorts.ask(['s1', 'comment'], { version: 2, text: 'shorter' }, ana, 5_000);
    const second = shorts.ask(['s1', 'decide'], { version: 1, state: 'approved' }, ana, 5_000).catch((e: Error) => e.message);
    await vi.waitFor(async () => expect((await sync()).asks).toHaveLength(2));
    const { asks } = await sync();
    const [comment, decide] = [asks.find((a) => a.path[1] === 'comment')!, asks.find((a) => a.path[1] === 'decide')!];
    expect(comment).toEqual({ id: comment.id, path: ['s1', 'comment'], body: { version: 2, text: 'shorter' }, by: 'Ana' });
    const answers = [{ id: comment.id, ok: true }, { id: decide.id, ok: false, message: 'There is a newer version' }];
    expect((await sync({ answers })).asks).toEqual([]);
    expect(await first).toEqual({ waiting: false });
    expect(await second).toBe('There is a newer version');
    // Told on the spot, so the page does not say it again.
    expect((await shorts.view()).asks).toEqual([]);
    // The same answer again, or another one later, changes nothing.
    await sync({ answers: [{ id: comment.id, ok: false, message: 'x' }] });
    expect((await db.sql`SELECT state FROM harness.shorts_asks WHERE id = ${comment.id}`)[0]!.state).toBe('done');
  });
  it('shows a refusal later when the person had closed the page', async () => {
    await sync({ view });
    const click = shorts.ask(['s1', 'decide'], { version: 1, state: 'approved' }, ana, 5_000, () => true);
    await vi.waitFor(async () => expect((await sync()).asks).toHaveLength(1));
    const { asks } = await sync();
    await sync({ answers: [{ id: asks[0]!.id, ok: false, message: 'There is a newer version' }] });
    expect(await click).toEqual({ waiting: true });
    expect((await shorts.view()).asks).toMatchObject([{ refused: 'There is a newer version' }]);
  });
  it('does not hold a click for a maker that is off or slow; it is done later', async () => {
    expect(await shorts.ask(['settings'], { auto: true }, ana)).toEqual({ waiting: true });
    await sync({ view });
    expect(await shorts.ask(['settings'], { auto: false }, ana, 500)).toEqual({ waiting: true });
    const { asks } = await sync();
    expect(asks.map((a) => a.body)).toEqual([{ auto: true }, { auto: false }]);
    expect((await shorts.view()).asks).toMatchObject([{ what: 'settings', by: 'Ana', refused: null }, { what: 'settings', refused: null }]);
    expect(await shorts.ask(['s1', 'decide'], { version: 2, state: 'unused' }, ana, 0)).toEqual({ waiting: true });
    const [about] = (await shorts.view()).asks;
    expect(about).toMatchObject({ what: 'decide', text: 'unused', about: view.shorts[0]!.title });
    await sync({ answers: [{ id: about!.id, ok: true }] });
    // Refused when nobody was waiting any more: the page says so, for a day.
    await sync({ answers: [{ id: asks[0]!.id, ok: true }, { id: asks[1]!.id, ok: false, message: 'Not now' }] });
    expect((await shorts.view()).asks).toMatchObject([{ id: asks[1]!.id, refused: 'Not now' }]);
    expect((await shorts.view(new Date(Date.now() + 25 * 3_600_000))).asks).toEqual([]);
  });
  it('gives links only to versions that exist', async () => {
    Object.assign(config, { SUPABASE_URL: 'https://files.test/', SUPABASE_SERVICE_ROLE_KEY: 'k' });
    const calls = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({ signedURL: '/object/sign/x?token=t' }), { status: 200 }));
    await sync({ view });
    expect(await shorts.file('s1', 2, true)).toEqual({ url: 'https://files.test/storage/v1/object/sign/x?token=t&download=a-made-up-title.mp4' });
    expect(calls.mock.calls[0]![0]).toBe('https://files.test/storage/v1/object/sign/hq-shorts/shorts/s1/v2.mp4');
    await expect(shorts.file('s1', 3, false)).rejects.toThrow('does not exist');
    await expect(shorts.file('s2', 1, false)).rejects.toThrow('does not exist');
    expect(calls).toHaveBeenCalledTimes(1);
    calls.mockImplementation(async () => new Response('{}', { status: 400 }));
    await expect(shorts.file('s1', 1, false)).rejects.toThrow('not there yet');
  });
});
