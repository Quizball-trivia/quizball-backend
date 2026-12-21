import { describe, expect, it } from 'vitest';
import '../setup.js';
import { parseCsv, readSnapshot, verify, type PoolRow } from '../../scripts/release/kickoff-pool-verify.js';

/** Invented inventory only: Moon League clubs and made-up counts. */
const LANGS = ['en', 'ka', 'es'];
const L = (en: string) => Object.fromEntries(LANGS.map((l) => [l, `${en} (${l})`]));
const DIFFS = ['easy', 'medium', 'hard'];
const cat = (n: number) => ({ id: `cat-${n}`, name: L(`Moon League ${n}`), imageUrl: null, icon: null });

function mcqs(categories: number, perCategory: number, opts: { difficulty?: string; source?: boolean } = {}): PoolRow[] {
  const rows: PoolRow[] = [];
  for (let c = 0; c < categories; c++) {
    for (let q = 0; q < perCategory; q++) {
      const id = `zq-${c}-${q}`;
      rows.push({
        item_id: id, difficulty: opts.difficulty ?? DIFFS[q % 3]!, tags: ['mcq'], enabled: true,
        payload: { id, category: cat(c), prompt: L(`Which crater club won moon cup ${c}-${q}?`), options: ['A', 'B', 'C', 'D'].map((o) => L(`Crater ${o}`)), correctIndex: q % 4, ...(opts.source ? { source: 'invented' } : {}) },
      });
    }
  }
  return rows;
}
const numerics = (n: number, idOf = (i: number) => `num-${i}`): PoolRow[] => Array.from({ length: n }, (_, i) => ({
  item_id: idOf(i), difficulty: DIFFS[i % 3]!, tags: ['numeric'], enabled: true,
  payload: { id: idOf(i), prompt: L(`How many moon goals in invented year ${i}?`), unit: L('goals'), value: 10 + i, precision: 0 },
}));
const stats = (categories: number, per: number, extra: Record<string, unknown> = {}): PoolRow[] => {
  const rows: PoolRow[] = [];
  for (let c = 0; c < categories; c++) {
    for (let s = 0; s < per; s++) {
      const id = `zs-${c}-${s}`;
      rows.push({
        item_id: id, difficulty: DIFFS[s % 3]!, tags: ['stat'], enabled: true,
        payload: { id, category: { id: `cat-${c}` }, prompt: L(`How many dust goals for club ${c}-${s}?`), unit: L('goals'), value: s + 3, precision: 0, kind: 'goals', source: 'invented', ...extra },
      });
    }
  }
  return rows;
};

describe('Kick Off snapshot verification against the dealers', () => {
  it('passes a legacy pool the old backend deals from', () => {
    expect(verify('before-release', [...mcqs(14, 30), ...numerics(36)], 50)).toMatchObject({ dealt: 50, sameWording: 0 });
  });

  it('refuses legacy numbers whose item ids are longer than the dealer takes', () => {
    expect(verify('before-release', [...mcqs(14, 30), ...numerics(36, (i) => `num-${'x'.repeat(64)}-${i}`)], 20).dealt).toBe(0);
  });

  it('refuses a legacy pool whose four-option questions carry a source (the old schema was strict)', () => {
    expect(verify('before-release', [...mcqs(14, 30, { source: true }), ...numerics(36)], 20).dealt).toBe(0);
  });

  it('refuses a legacy pool of many small categories all of one difficulty: the global sample cannot fill twelve', () => {
    expect(verify('before-release', [...mcqs(73, 10, { difficulty: 'easy' }), ...numerics(36)], 50).dealt).toBeLessThan(50);
  });

  it('passes a current pool and refuses it for the old backend', () => {
    const pool = [...mcqs(14, 12, { source: true }), ...stats(14, 4)];
    expect(verify('at-rollback', pool, 50).dealt).toBe(50);
    expect(verify('before-release', pool, 10).dealt).toBe(0);
  });

  it('refuses current stats whose kind is not text', () => {
    expect(verify('at-rollback', [...mcqs(14, 12), ...stats(14, 4, { kind: 7 })], 20).dealt).toBe(0);
  });

  it('refuses a translation over the dealer limit of 400 characters', () => {
    const pool = mcqs(12, 10).map((r) => ({ ...r, payload: { ...(r.payload as object), prompt: { ...L('Long one'), es: 'x'.repeat(401) } } }));
    expect(verify('at-rollback', [...pool, ...stats(12, 4)], 20).dealt).toBe(0);
  });

  it('counts categories as the catalog does (a number in place of English text still counts) and refuses rows the dealer throws away', () => {
    const pool = [...mcqs(24, 10, { source: true }), ...stats(24, 10)];
    for (const r of pool) {
      const p = r.payload as { category: { id: string }; prompt: Record<string, unknown> };
      if (r.tags.includes('stat') && Number(p.category.id.slice(4)) >= 12) p.prompt.en = 5;
    }
    const result = verify('at-rollback', pool, 100);
    expect(result.broken).toBe(120);
    expect(result.dealt).toBeLessThan(100);
  });

  it('counts live rows that share a wording', () => {
    const pool = [...mcqs(14, 12), ...stats(14, 4)];
    (pool[1]!.payload as { prompt: Record<string, string> }).prompt.en = `  ${(pool[0]!.payload as { prompt: Record<string, string> }).prompt.en.toUpperCase()} `;
    expect(verify('at-rollback', pool, 5).sameWording).toBe(1);
  });

  it('reads psql CSV with quoted JSON and refuses other columns', () => {
    const csv = 'item_id,difficulty,fingerprint,payload,tags,enabled\nzq-1,easy,fp,"{""a"": ""x,\\ny""}",{mcq},t\n';
    expect(parseCsv(csv)).toHaveLength(2);
    expect(readSnapshot(csv)).toEqual([{ item_id: 'zq-1', difficulty: 'easy', payload: { a: 'x,\ny' }, tags: ['mcq'], enabled: true }]);
    expect(() => readSnapshot('item_id,payload\n')).toThrow(/Unexpected columns/);
  });
});
