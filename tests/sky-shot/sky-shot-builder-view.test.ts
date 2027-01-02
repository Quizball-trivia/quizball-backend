import { expect, it, vi } from 'vitest';
import '../setup.js';

const checked = vi.hoisted(() => [] as string[]);
vi.mock('../../src/modules/sky-shot/sky-shot.library.js', async (original) => ({ ...(await original<object>()),
  *problemSteps(id: string, content: { ok: boolean }) { checked.push(id); yield; return content.ok ? [] : ['not right']; } }));
const { namePassed } = await import('../../src/modules/questions/broken-words.kept.js');
const { builderView, unusedPlayable } = await import('../../src/modules/sky-shot/sky-shot.builder.js');

let library = new Map<string, { ok: boolean; v: number }>();
const hashOf = (id: string) => `${id}-${library.get(id)!.v}`;
let largest = 0;
const db = (async (text: TemplateStringsArray, ...values: unknown[]) => {
  const query = text.join('?');
  if (query.includes('md5(q.content::text)')) return [...library.keys()].map((id) => ({ id, hash: hashOf(id) }));
  if (query.includes('WHERE id = ANY')) { const ids = values[0] as string[]; largest = Math.max(largest, ids.length); return ids.filter((id) => library.has(id)).map((id) => ({ id, content: library.get(id), hash: hashOf(id) })); }
  if (query.includes('AS drafts')) return [{ drafts: 3 }];
  if (query.includes('to_regclass')) return [{ ok: false }];
  return [];
}) as never;

it('counts the unused questions, and checks only new and changed ones, a few at a time and never in one go', async () => {
  library = new Map(Array.from({ length: 23 }, (_, i) => [`q${i}`, { ok: i % 4 !== 0, v: 1 }]));
  let turns = 0;
  const others = setInterval(() => { turns += 1; }, 0);
  expect(await builderView(db)).toMatchObject({ unused: 17, daysInLibrary: 2, drafts: 3 });
  clearInterval(others);
  expect([checked.length, largest]).toEqual([23, 5]);
  expect(turns).toBeGreaterThan(0);
  checked.length = 0;
  expect((await builderView(db)).unused).toBe(17);
  expect(checked).toEqual([]);
  library.set('q0', { ok: true, v: 2 });
  library.set('new', { ok: true, v: 1 });
  library.delete('q1');
  expect((await builderView(db)).unused).toBe(18);
  expect(checked.sort()).toEqual(['new', 'q0']);
});

it('two counts at the same time share what they checked', async () => {
  checked.length = 0;
  library = new Map(Array.from({ length: 12 }, (_, i) => [`t${i}`, { ok: true, v: 1 }]));
  const views = await Promise.all([builderView(db), builderView(db)]);
  expect(views.map((v) => v.unused)).toEqual([12, 12]);
  expect(checked).toHaveLength(12);
});

it('another connection gets its own count, and a count that hangs is not waited for by the next page', async () => {
  library = new Map([['h', { ok: true, v: 1 }]]);
  vi.useFakeTimers({ toFake: ['Date'] });
  let hang = true;
  const stuck = ((...args: unknown[]) => (hang ? new Promise(() => undefined) : (db as (...a: unknown[]) => unknown)(...args))) as never;
  void unusedPlayable(stuck);
  expect(await unusedPlayable(db)).toBe(1);
  hang = false;
  vi.advanceTimersByTime(31_000);
  expect(await unusedPlayable(stuck)).toBe(1);
  vi.useRealTimers();
});

it('reads a question again once a person passed a word', async () => {
  library = new Map([['w', { ok: false, v: 1 }]]);
  expect((await builderView(db)).unused).toBe(0);
  checked.length = 0;
  expect((await builderView(db)).unused).toBe(0);
  expect(checked).toEqual([]);
  library.get('w')!.ok = true;
  namePassed(['Lunara']);
  expect((await builderView(db)).unused).toBe(1);
  namePassed([]);
});
