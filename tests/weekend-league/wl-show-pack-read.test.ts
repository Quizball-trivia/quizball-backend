import { beforeEach, expect, it, vi } from 'vitest';
import '../setup.js';

const parse = vi.hoisted(() => vi.fn());
vi.mock('../../src/modules/weekend-league/show-packs/show-pack.js', async (original) => {
  const real = await original<typeof import('../../src/modules/weekend-league/show-packs/show-pack.js')>();
  return { ...real, showPackSchema: { safeParse: parse } };
});
const { showPackReadiness } = await import('../../src/modules/weekend-league/show-packs/index.js');
const { showPackHash } = await import('../../src/modules/weekend-league/show-packs/show-pack.js');

/** One stored pack: it answers as Postgres does, with the pack itself only when its hash is not the one asked with. */
let stored: { hash: string; pack: Record<string, unknown> } | null;
let sent = 0;
const db = (async (_text: TemplateStringsArray, known: string | null) => {
  if (!stored) return [];
  const same = stored.hash === known;
  if (!same) sent += 1;
  return [{ hash: stored.hash, pack: same ? null : stored.pack }];
}) as never;

const night = (n: number) => `2027-01-${String(n).padStart(2, '0')}`;
beforeEach(() => { sent = 0; parse.mockReset().mockImplementation((pack: { ok?: boolean }) => (pack.ok === false ? { success: false, error: { issues: [] } } : { success: true, data: pack })); });

it('reads and checks a stored pack once, and again when it changed', async () => {
  const first = { slug: 'show', eventDate: night(1), rounds: [], v: 1 };
  stored = { hash: 'h1', pack: first };
  const hash = showPackHash(first as never);
  for (let i = 0; i < 5; i += 1) expect(await showPackReadiness(db, 'show', night(1), hash)).toBe('ok');
  expect([sent, parse.mock.calls.length]).toEqual([1, 1]);
  stored = { hash: 'h2', pack: { ...first, v: 2 } };
  expect(await showPackReadiness(db, 'show', night(1), hash)).toBe('updating');
  expect([sent, parse.mock.calls.length]).toEqual([2, 2]);
});

it('keeps saying a broken pack is broken until it is mended, and forgets one that is gone', async () => {
  stored = { hash: 'bad', pack: { ok: false } };
  expect(await showPackReadiness(db, 'show', night(2), null)).toBe('invalid');
  expect(await showPackReadiness(db, 'show', night(2), null)).toBe('invalid');
  expect(parse).toHaveBeenCalledTimes(1);
  stored = null;
  expect(await showPackReadiness(db, 'show', night(2), null)).toBe('ok');
  const mended = { slug: 'show', eventDate: night(2), rounds: [] };
  stored = { hash: 'good', pack: mended };
  expect(await showPackReadiness(db, 'show', night(2), showPackHash(mended as never))).toBe('ok');
});

it('never takes one night for another', async () => {
  stored = { hash: 'same', pack: { slug: 'show', eventDate: night(3), rounds: [] } };
  expect(await showPackReadiness(db, 'show', night(3), 'x')).toBe('updating');
  expect(await showPackReadiness(db, 'show', night(4), 'x')).toBe('invalid');
});
