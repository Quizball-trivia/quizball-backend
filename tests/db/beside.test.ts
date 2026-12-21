import { describe, expect, it } from 'vitest';
import { besideTx, endsTransaction } from '../../src/db/beside.js';

const failing = (error: unknown) => besideTx({ savepoint: async (fn: (sp: unknown) => unknown) => fn({}) } as never, async () => { throw error; }, () => 'fallback');
const coded = (code: string, cause?: unknown) => Object.assign(new Error(code), { code, ...(cause ? { cause } : {}) });

describe('optional work beside a transaction', () => {
  it.each(['40001', '40P01', '08006', '25P02', '25006', '53300', '57P01', 'CONNECTION_CLOSED', 'CONNECTION_ENDED', 'ECONNRESET'])('rethrows %s: the caller has to retry the whole transaction', async (code) => {
    await expect(failing(coded(code))).rejects.toMatchObject({ code });
    expect(endsTransaction(new Error('wrapped', { cause: coded(code) }))).toBe(true);
  });

  it.each(['22012', '23505', '42703', '57014', 'P0001'])('answers the fallback for %s', async (code) => {
    await expect(failing(coded(code))).resolves.toBe('fallback');
  });

  it('answers the fallback for an ordinary error', async () => {
    await expect(failing(new TypeError('x'))).resolves.toBe('fallback');
  });
});
