import { beforeEach, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ price: 400, version: 'a', asked: [] as string[], duringRead: null as (() => void) | null }));
vi.mock('../../src/db/index.js', () => ({
  sql: async (parts: TemplateStringsArray) => {
    const text = parts.join('?');
    if (text.includes('md5(')) { db.asked.push('version'); return [{ version: db.version }]; }
    db.asked.push('rows');
    db.duringRead?.();
    return [{ id: '1', slug: 'zorblax', price_cents: db.price }];
  },
}));
const { storeRepo } = await import('../../src/modules/store/store.repo.js');
const price = async () => (await storeRepo.listActiveProducts())[0].price_cents;

beforeEach(() => { db.asked = []; db.duringRead = null; });

it('shows a changed price to the very next visitor, and reads the rows only then', async () => {
  expect(await price()).toBe(400);
  expect(await price()).toBe(400);
  expect(db.asked).toEqual(['version', 'rows', 'version']);
  Object.assign(db, { price: 600, version: 'b' });
  expect(await price()).toBe(600);
});

it('reads once more when a product changed between the version and the rows', async () => {
  db.version = 'c';
  db.duringRead = () => { db.duringRead = null; Object.assign(db, { price: 700, version: 'd' }); };
  await price();
  expect(await price()).toBe(700);
  expect(db.asked).toEqual(['version', 'rows', 'version', 'rows']);
});

it('gives each caller a list of his own, of rows nobody can change', async () => {
  const mine = await storeRepo.listActiveProducts();
  expect(() => { mine[0].price_cents = 1; }).toThrow();
  mine.length = 0;
  expect(await storeRepo.listActiveProducts()).toHaveLength(1);
});
