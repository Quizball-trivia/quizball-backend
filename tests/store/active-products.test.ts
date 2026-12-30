import { beforeEach, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ price: 400, version: 'a', asked: [] as string[], beforeRows: null as (() => void) | null }));
vi.mock('../../src/db/index.js', () => ({
  sql: async (parts: TemplateStringsArray) => {
    if (!parts.join('?').includes('list_version')) { db.asked.push('version'); return [{ version: db.version }]; }
    db.asked.push('rows');
    db.beforeRows?.();
    // One statement: the rows and the version of the same moment.
    return [{ id: '1', slug: 'zorblax', price_cents: db.price, list_version: db.version }];
  },
}));
const { storeRepo } = await import('../../src/modules/store/store.repo.js');
const price = async () => (await storeRepo.listActiveProducts())[0].price_cents;

beforeEach(() => { db.asked = []; db.beforeRows = null; });

it('shows a changed price to the very next visitor, and reads the rows only then', async () => {
  expect(await price()).toBe(400);
  expect(await price()).toBe(400);
  expect(db.asked).toEqual(['version', 'rows', 'version']);
  Object.assign(db, { price: 600, version: 'b' });
  expect(await price()).toBe(600);
});

it('keeps nothing of a product that came and went while the list was read', async () => {
  db.version = 'c';
  db.beforeRows = () => { db.beforeRows = null; Object.assign(db, { price: 999, version: 'c+new' }); };
  expect(await price()).toBe(999);
  Object.assign(db, { price: 700, version: 'c' });
  expect(await price()).toBe(700);
  expect(await price()).toBe(700);
  expect(db.asked).toEqual(['version', 'rows', 'version', 'rows', 'version']);
});

it('adds nothing of its own to a product', async () => {
  expect(Object.keys((await storeRepo.listActiveProducts())[0])).toEqual(['id', 'slug', 'price_cents']);
});

it('gives each caller a list of his own, of rows nobody can change', async () => {
  const mine = await storeRepo.listActiveProducts();
  expect(() => { mine[0].price_cents = 1; }).toThrow();
  mine.length = 0;
  expect(await storeRepo.listActiveProducts()).toHaveLength(1);
});
