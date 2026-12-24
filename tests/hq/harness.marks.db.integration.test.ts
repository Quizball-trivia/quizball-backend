import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import '../setup.js';

/** Opt-in, real PostgreSQL with the content_marks migration applied: CONTENT_MARKS_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_mix */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres>, down: false }));
const member = vi.hoisted(() => vi.fn());
vi.mock('../../src/db/index.js', () => ({ get sql() { if (db.down) throw new Error('down'); return db.sql; } }));
vi.mock('../../src/modules/hq/hq.service.js', () => ({ hqService: { actingMember: member } }));
vi.mock('../../src/modules/harness/harness.game-lines.js', () => ({ SAME_AS: { friendly: 'ranked' } }));

const url = process.env.CONTENT_MARKS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local test database required');
const { contentMarks, makersOf, setMarkBodySchema } = await import('../../src/modules/harness/harness.marks.js');

const body = (over: object = {}) => setMarkBodySchema.parse({ itemId: 'q1', mark: 'bad', reasons: ['easy'], title: 'Which moon is the green one?', lines: [{ text: 'The green one', mark: 'right' }], madeBy: 'A script', ...over });
const page = (...ids: string[]) => ({ total: ids.length, items: ids.map((id) => ({ id, title: 'Which moon is the green one?', lines: [], tags: [], missing: [], madeBy: '', madeAt: null, live: true, sources: [], note: '' })) });

describe('what may be said', () => {
  it('takes the reasons of that mark only', () => {
    expect(setMarkBodySchema.safeParse({ itemId: 'q', mark: 'good', reasons: ['interesting'] }).success).toBe(true);
    expect(setMarkBodySchema.safeParse({ itemId: 'q', mark: 'good', reasons: ['boring'] }).success).toBe(false);
    expect(setMarkBodySchema.safeParse({ itemId: 'q', mark: 'bad', reasons: ['toString'] }).success).toBe(false);
  });

  it('adds up each maker, the worst first, with why', () => {
    expect(makersOf([
      { game: 'moon', made_by: 'A script', mark: 'bad', reasons: ['easy'], n: 2 }, { game: 'moon', made_by: 'A script', mark: 'bad', reasons: ['easy', 'boring'], n: 1 },
      { game: 'moon', made_by: 'A script', mark: 'good', reasons: ['fresh'], n: 4 }, { game: 'star', made_by: 'An agent', mark: 'good', reasons: [], n: 9 },
    ])).toEqual([
      { game: 'moon', madeBy: 'A script', good: 4, bad: 3, why: [{ reason: 'easy', n: 3 }, { reason: 'boring', n: 1 }] },
      { game: 'star', madeBy: 'An agent', good: 9, bad: 0, why: [] },
    ]);
  });
});

describe.skipIf(!url)('marks, stored', () => {
  beforeAll(() => { db.sql = postgres(url!, { max: 2 }); });
  afterAll(async () => { db.down = false; await db.sql`DELETE FROM harness.content_marks`; await db.sql.end(); });
  beforeEach(async () => {
    db.down = false;
    await db.sql`DELETE FROM harness.content_marks`;
    member.mockReset().mockResolvedValue({ kind: 'human', status: 'active', id: 'm1', name: 'Tester' });
  });

  it('keeps one mark per person, shows it on the item, and takes it back', async () => {
    await contentMarks.set('ranked', 'bank', body(), 'u');
    const changed = await contentMarks.set('ranked', 'bank', body({ mark: 'good', reasons: ['fresh'], note: 'Nice' }), 'u');
    expect(changed.marks).toMatchObject([{ mark: 'good', reasons: ['fresh'], note: 'Nice', by: 'Tester' }]);
    member.mockResolvedValue({ kind: 'human', status: 'active', id: 'm2', name: 'Second' });
    await contentMarks.set('ranked', 'bank', body(), 'u');
    const shown = await contentMarks.onPage('ranked', 'bank', page('q1', 'q2'), 'u');
    expect(shown.items.map((i) => i.marks?.map((m) => `${m.by} ${m.mark} ${m.mine}`))).toEqual([['Tester good false', 'Second bad true'], []]);
    expect((await contentMarks.set('ranked', 'bank', body({ mark: null }), 'u')).marks).toHaveLength(1);
  });

  it('shares marks between games that ask the same questions', async () => {
    await contentMarks.set('friendly', 'bank', body(), 'u');
    expect((await contentMarks.onPage('ranked', 'bank', page('q1'))).items[0]!.marks).toHaveLength(1);
    expect((await contentMarks.view({ game: 'friendly', open: true })).marks).toHaveLength(1);
  });

  it('lists the bad ones until somebody deals with them, and again when marked again', async () => {
    await contentMarks.set('ranked', 'bank', body(), 'u');
    await contentMarks.set('ranked', 'bank', body({ itemId: 'q2', mark: 'good', reasons: [] }), 'u');
    const view = await contentMarks.view({ open: true });
    expect(view.marks).toMatchObject([{ itemId: 'q1', title: 'Which moon is the green one?', lines: [{ text: 'The green one', mark: 'right' }], madeBy: 'A script' }]);
    expect(view.open).toEqual({ ranked: 1 });
    expect(await contentMarks.settle(view.marks[0]!.id, true, 'u')).toMatchObject({ settledBy: 'Tester' });
    expect((await contentMarks.view({ open: true })).marks).toEqual([]);
    expect((await contentMarks.view({ open: false })).marks).toHaveLength(2);
    await contentMarks.set('ranked', 'bank', body(), 'u');
    expect((await contentMarks.view({ open: true })).marks).toHaveLength(1);
  });

  it('cuts long answers instead of refusing the mark', async () => {
    await contentMarks.set('sky-shot', 'sky', body({ lines: [{ text: 'Name, '.repeat(200), mark: 'right' }] }), 'u');
    expect((await contentMarks.view({ open: true })).marks[0]!.lines[0]!.text).toHaveLength(600);
  });

  it('is about what was read: another puzzle in the same place starts without a mark', async () => {
    await contentMarks.set('orshabatoba', 'show', body({ itemId: 'day:1:0' }), 'u');
    const again = page('day:1:0');
    again.items[0]!.title = 'Another question';
    expect((await contentMarks.onPage('orshabatoba', 'show', again)).items[0]!.marks).toEqual([]);
    expect((await contentMarks.onPage('orshabatoba', 'show', page('day:1:0'))).items[0]!.marks).toHaveLength(1);
    member.mockResolvedValue({ kind: 'human', status: 'active', id: 'm2', name: 'Second' });
    const said = await contentMarks.set('orshabatoba', 'show', body({ itemId: 'day:1:0', title: 'Another question' }), 'u');
    expect(said.marks.map((m) => m.by)).toEqual(['Second']);
  });

  it('keeps a mark on a duel round with the game it belongs to, and with the person after a new name', async () => {
    await contentMarks.set('duels', 'duel', body({ itemId: 'pistas:7' }), 'u');
    member.mockResolvedValue({ kind: 'human', status: 'active', id: 'm1', name: 'New name' });
    expect((await contentMarks.onPage('pistas', 'duel', page('pistas:7'), 'u')).items[0]!.marks).toMatchObject([{ by: 'Tester', mine: true }]);
    expect((await contentMarks.set('pistas', 'duel', body({ itemId: 'pistas:7', mark: null }), 'u')).marks).toEqual([]);
  });

  it('is for the people of the team', async () => {
    member.mockResolvedValue({ kind: 'agent', status: 'active', name: 'Bot' });
    await expect(contentMarks.set('ranked', 'bank', body(), 'u')).rejects.toThrow('Only active team members');
  });

  it('opens a page without marks when they cannot be read', async () => {
    db.down = true;
    expect((await contentMarks.onPage('ranked', 'bank', page('q1'))).items[0]!.marks).toBeUndefined();
  });
});
