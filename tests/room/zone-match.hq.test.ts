import { beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

const h = vi.hoisted(() => ({ rows: [] as unknown[], checks: [] as unknown[], changes: [] as unknown[], twins: [] as unknown[], held: new Set<string>(), forget: vi.fn() }));
vi.mock('../../src/db/index.js', () => {
  const sql = Object.assign(async (text: TemplateStringsArray, ...values: unknown[]) => (text.join('').includes('RETURNING enabled') ? [{ enabled: values[0] }] : text.join('').includes('FROM room_pool r') ? h.rows : text.join('').includes('FROM room_pool o') ? h.twins : text.join('').includes('FROM content_checks') ? h.checks : text.join('').includes('FROM content_changes') ? h.changes : h.rows), { begin: async (run: (tx: unknown) => unknown) => run(sql) });
  return { sql };
});
// What a show or the league holds is read on real Postgres (content-care.db.integration.test.ts); here it is h.held.
vi.mock('../../src/modules/room/content-checks.js', async (original) => ({
  ...(await original<object>()),
  heldElsewhere: async (_db: unknown, items: ReadonlyArray<{ item_id: string }>) => new Set(items.map((i) => i.item_id).filter((id) => h.held.has(id))),
}));
vi.mock('../../src/modules/room/games/zone-match/zone-match.categories.js', () => ({ ZONE_DRAFT_MIN: 14, ZONE_DRAFT_POOL: 14, ZONE_PICKABLE_MIN: 30, ZONE_PICKABLE_STATS_MIN: 12, zoneCategoryCatalog: { forget: h.forget } }));
const { contentHash } = await import('../../src/modules/room/content-checks.js');
const { kickOffHq } = await import('../../src/modules/room/games/zone-match/zone-match.hq.js');

const LANGS = ['en', 'ka', 'es', 'tr', 'ru', 'pt', 'de', 'fr', 'el', 'it', 'id', 'ar'];
// The same invented text everywhere, with a letter of the language's own script where it has one.
const OWN: Record<string, string> = { ka: 'ა', ru: 'я', el: 'α', ar: 'ب' };
const L = (s: string) => Object.fromEntries(LANGS.map((l) => [l, s && OWN[l] ? `${s} ${OWN[l]}` : s]));
const at = new Date('2026-12-19T12:00:00Z');
const question = (cat: string, n: number, over: Record<string, unknown> = {}, enabled = true) => ({
  item_id: `q-${cat}-${n}`, difficulty: ['easy', 'medium', 'hard'][n % 3], enabled, tags: ['mcq'], updated_at: at, rev: '1766145600000000',
  payload: { category: { id: cat, name: L(`Invented ${cat}`) }, prompt: L(`Invented question ${cat} ${n}`), options: [L('a'), L('b'), L('c'), L('d')], correctIndex: 1, ...over },
});
const stat = (cat: string, n: number) => ({
  item_id: `s-${cat}-${n}`, difficulty: 'easy', enabled: true, tags: ['stat'], updated_at: at, rev: '1766145600000000',
  payload: { category: { id: cat }, kind: n % 2 ? 'moons' : 'craters', source: 'Invented data', prompt: L(`Invented number ${cat} ${n}`), unit: L('u'), value: n, precision: 0 },
});
const many = <T,>(n: number, make: (i: number) => T) => Array.from({ length: n }, (_, i) => make(i));

beforeEach(() => { h.rows = []; h.checks = []; h.changes = []; h.twins = []; h.held = new Set(); h.forget.mockClear(); });
const seen = () => contentHash((h.rows[0] as { payload: Record<string, unknown> }).payload);
const rev = () => (h.rows[0] as { rev: string }).rev;

describe('Kick Off in HQ', () => {
  it('says which categories players can draft and what the others lack', async () => {
    h.rows = [...many(31, (n) => question('full', n)), ...many(12, (n) => stat('full', n)), ...many(29, (n) => question('thin', n)), question('thin', 29, {}, false), ...many(5, (n) => stat('thin', n))];
    const { categories } = await kickOffHq.overview();
    expect(categories.map((c) => [c.id, c.offered, c.blocked, c.off])).toEqual([
      ['thin', false, ['1 more question needed', '7 more number questions needed'], 1],
      ['full', true, [], 0],
    ]);
    expect(categories[1].kinds).toEqual([{ kind: 'craters', count: 6 }, { kind: 'moons', count: 6 }]);
  });

  it('finds live questions nobody can answer, and leaves switched-off ones alone', async () => {
    h.rows = [
      question('a', 1, { prompt: { ...L('Look at the badge in the picture'), ka: '' } }),
      question('a', 2, { correctIndex: 7 }),
      question('a', 3, { prompt: L('The same?') }), question('b', 4, { prompt: L('the same') }),
      question('a', 5, { correctIndex: 9 }, false),
    ];
    const { problems } = await kickOffHq.overview();
    expect(Object.fromEntries(problems.map((p) => [p.id, p.problems]))).toEqual({
      'q-a-1': ['Talks about a picture, and Kick Off shows none', 'Missing in: ka'],
      'q-a-2': ['Has no valid right answer'],
      'q-a-3': ['Asked twice'],
      'q-b-4': ['Asked twice'],
    });
  });

  it('does not count a question the game would throw away towards a full category', async () => {
    h.rows = [...many(29, (n) => question('a', n)), question('a', 29, { correctIndex: 9 }), ...many(12, (n) => stat('a', n))];
    const o = await kickOffHq.overview();
    // One fault; nothing here was checked, so every live question is also still to check.
    expect([o.categories[0].offered, o.problems.length, o.categories[0].problems]).toEqual([false, 1, 42]);
  });

  it('finds a unit missing in a language, and accepts a number with no unit', async () => {
    const withUnit = (n: number, unit: object) => ({ ...stat('a', n), payload: { ...stat('a', n).payload, unit } });
    h.rows = [withUnit(1, { ...L('u'), ru: '' }), withUnit(2, L(''))];
    expect((await kickOffHq.overview()).problems.map((p) => [p.id, p.problems])).toEqual([['s-a-1', ['Missing in: ru']]]);
  });

  it('does not match a live question with an old one the game never deals', async () => {
    h.rows = [{ ...stat('x', 1), item_id: 'old', tags: ['numeric'], payload: { prompt: L('Invented number a 1'), unit: L('u'), value: 1 } }, stat('a', 1)];
    expect((await kickOffHq.overview()).problems).toEqual([]);
  });

  it('finds a question still in English, and one Latin option among translated ones, but accepts four brand names', async () => {
    const ka = (n: number, prompt: string, options: string[]) => question('a', n, {
      prompt: { ...L('Invented wording'), ka: prompt, ru: 'Вопрос', el: 'Ερώτηση', ar: 'سؤال' }, options: options.map((o, i) => ({ ...L(`Brand ${i}`), ka: o })),
    });
    h.rows = [ka(1, 'Invented wording', ['Brand', 'Brand', 'Brand', 'Brand']), ka(2, 'კითხვა', ['ერთი', 'ორი', 'სამი', 'Brand']), ka(3, 'კითხვა სამი', ['Brand', 'Brand', 'Brand', 'Brand'])];
    expect((await kickOffHq.overview()).problems.filter((p) => p.problems.some((x) => x.startsWith('Not translated'))).map((p) => [p.id, p.problems[0]])).toEqual([
      ['q-a-1', 'Not translated in: ka'], ['q-a-2', 'Not translated in: ka'],
    ]);
  });

  it('refuses to switch on a question that is not in every language', async () => {
    h.rows = [question('a', 1, { prompt: { ...L('1'), it: '' } }, false)];
    h.changes = [{ was: 'live' }];
    await expect(kickOffHq.setEnabled('q-a-1', true, 'HQ', seen(), rev())).rejects.toThrow('Missing in: it');
    h.rows = [question('a', 1, { prompt: L('1') }, false)];
    await expect(kickOffHq.setEnabled('q-a-1', true, 'HQ', seen(), rev())).resolves.toEqual({ id: 'q-a-1', enabled: true });
  });

  it('never publishes by hand a question that two AI models did not agree with and that was never live', async () => {
    h.rows = [question('a', 1, { prompt: L('1') }, false)];
    await expect(kickOffHq.setEnabled('q-a-1', true, 'HQ', seen(), rev())).rejects.toThrow('never live');
    // Two AI models of different families agree with it as it reads now: a person may switch it on.
    h.checks = [{ checker: 'fable', content_hash: seen(), verdict: 'ok' }, { checker: 'neon', content_hash: seen(), verdict: 'ok' }];
    await expect(kickOffHq.setEnabled('q-a-1', true, 'HQ', seen(), rev())).resolves.toEqual({ id: 'q-a-1', enabled: true });
  });

  it('refuses to switch on a second live copy of a wording, even without the database trigger', async () => {
    h.rows = [question('a', 1, { prompt: L('1') }, false)];
    h.checks = [{ checker: 'fable', content_hash: seen(), verdict: 'ok' }, { checker: 'neon', content_hash: seen(), verdict: 'ok' }];
    h.twins = [{ '?column?': 1 }];
    await expect(kickOffHq.setEnabled('q-a-1', true, 'HQ', seen(), rev())).rejects.toThrow('already asks the same');
  });

  it('changes nothing when it is already so (a second click)', async () => {
    h.rows = [question('a', 1)];
    await expect(kickOffHq.setEnabled('q-a-1', true, 'HQ', seen(), rev())).resolves.toEqual({ id: 'q-a-1', enabled: true });
    expect(h.forget).not.toHaveBeenCalled();
  });

  it('refuses to switch on a version the editor did not see', async () => {
    h.rows = [question('a', 1, { prompt: L('1') }, false)];
    await expect(kickOffHq.setEnabled('q-a-1', true, 'HQ', '0'.repeat(32), rev())).rejects.toThrow('changed since you opened it');
    await expect(kickOffHq.setEnabled('q-a-1', true, 'HQ')).rejects.toThrow('changed since you opened it');
  });

  it('refuses a switch sent from a page older than the last change, but takes a repeated click', async () => {
    // Someone switched it off and on again since this page was loaded: the same state, a newer change.
    h.rows = [question('a', 1)];
    const stale = String(BigInt(rev()) - 1n);
    await expect(kickOffHq.setEnabled('q-a-1', false, 'HQ', seen(), stale)).rejects.toThrow('Someone changed this question');
    expect(h.forget).not.toHaveBeenCalled();
    await expect(kickOffHq.setEnabled('q-a-1', true, 'HQ', seen(), stale)).resolves.toEqual({ id: 'q-a-1', enabled: true });
  });

  it('does not offer to switch on a question whose wording another live question has', async () => {
    h.rows = [{ ...question('a', 1, {}, false), twin_live: true }, question('a', 2, {}, false)];
    h.checks = h.rows.flatMap((r) => ['fable', 'neon'].map((checker) => ({ item_id: (r as { item_id: string }).item_id, checker, model: null, content_hash: contentHash((r as { payload: Record<string, unknown> }).payload), verdict: 'ok', how: 'known', note: null, source_url: null, checked_at: at })));
    const items = (await kickOffHq.category('a')).items;
    expect(items.find((i) => i.id === 'q-a-1')?.canSwitchOn).toBe(false);
    expect(items.find((i) => i.id === 'q-a-2')?.canSwitchOn).toBe(true);
  });

  it('does not offer to switch on a question a show or the Weekend League holds, says why, and refuses the click', async () => {
    h.rows = [question('a', 1, {}, false), question('a', 2, {}, false)];
    h.checks = h.rows.flatMap((r) => ['fable', 'neon'].map((checker) => ({ item_id: (r as { item_id: string }).item_id, checker, model: null, content_hash: contentHash((r as { payload: Record<string, unknown> }).payload), verdict: 'ok', how: 'known', note: null, source_url: null, checked_at: at })));
    h.held = new Set(['q-a-1']);
    const items = (await kickOffHq.category('a')).items;
    expect(items.find((i) => i.id === 'q-a-1')).toMatchObject({ canSwitchOn: false, problems: ['A show or a Weekend League uses it'] });
    expect(items.find((i) => i.id === 'q-a-2')).toMatchObject({ canSwitchOn: true, problems: [] });
    h.rows = [question('a', 1, {}, false)];
    await expect(kickOffHq.setEnabled('q-a-1', true, 'HQ', seen(), rev())).rejects.toThrow('A show or a Weekend League uses this question');
  });

  it('counts number questions that belong to no category', async () => {
    h.rows = [{ ...stat('x', 1), tags: ['numeric'], payload: { prompt: L('Old number'), unit: L('u'), value: 1 } }, question('a', 1)];
    expect((await kickOffHq.overview()).uncategorised).toBe(1);
  });

  it('switches a question off and has the draft read again; an unknown one is refused', async () => {
    h.rows = [question('a', 1)];
    await expect(kickOffHq.setEnabled('q-a-1', false, 'HQ', '0'.repeat(32), rev())).rejects.toThrow('changed since you opened it');
    await expect(kickOffHq.setEnabled('q-a-1', false, 'HQ', seen(), rev())).resolves.toEqual({ id: 'q-a-1', enabled: false });
    expect(h.forget).toHaveBeenCalledOnce();
    h.rows = [];
    await expect(kickOffHq.setEnabled('nope', false, 'HQ', '0'.repeat(32))).rejects.toThrow('No such Kick Off question');
    await expect(kickOffHq.category('nope')).rejects.toThrow('No such Kick Off category');
  });

  it('counts a question as approved only when two checkers agree with it as it reads now (or a person kept it), each one once', async () => {
    const q = question('a', 1);
    const check = (item: { item_id: string; payload: Record<string, unknown> }, checker: string, verdict = 'ok', content_hash = contentHash(item.payload)) => ({ item_id: item.item_id, checker, model: 'm', content_hash, verdict, how: 'web', note: null, source_url: 'https://example.org', checked_at: at });
    h.rows = [q, question('a', 2), question('a', 3), question('a', 4)];
    const [, two, three, four] = h.rows as Array<typeof q>;
    h.checks = [check(q, 'fable'), check(q, 'neon'), check(two, 'fable'), check(two, 'neon', 'stale'), check(three, 'fable'), check(three, 'neon', 'ok', 'older wording'), check(four, 'fable'), check(four, 'neon', 'wrong'), check(four, 'person')];
    const { checked } = await kickOffHq.overview();
    // Kept by a person despite an objection: counted as kept, not also as doubted.
    expect(checked).toEqual({ total: 4, approved: 2, byTwo: 1, byPerson: 1, doubted: 1, waiting: 1, last: at.toISOString() });
    const { items } = await kickOffHq.category('a');
    expect(items.map((i) => [i.id, i.approved, i.checks.length])).toEqual([['q-a-1', true, 2], ['q-a-2', false, 2], ['q-a-3', false, 1], ['q-a-4', true, 3]]);
  });
});
