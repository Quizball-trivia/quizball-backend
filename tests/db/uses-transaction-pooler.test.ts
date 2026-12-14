import { describe, expect, it } from 'vitest';
import { usesTransactionPooler } from '../../src/db/index.js';

describe('usesTransactionPooler (prepared statements only off the :6543 pooler)', () => {
  it('reads the effective port, whatever its spelling', () => {
    expect(usesTransactionPooler('postgresql://u:p@pooler.example.com:6543/postgres', {})).toBe(true);
    expect(usesTransactionPooler('postgresql://u:p@pooler.example.com:06543/postgres', {})).toBe(true);
    expect(usesTransactionPooler('postgresql://u:p@pooler.example.com:5432/postgres', {})).toBe(false);
  });

  it('falls back to PGPORT when the URL has no port, and fails closed on a bad URL', () => {
    expect(usesTransactionPooler('postgresql://u:p@pooler.example.com/postgres', { PGPORT: '6543' })).toBe(true);
    expect(usesTransactionPooler('postgresql://u:p@pooler.example.com/postgres', { PGPORT: '6543abc' })).toBe(true);
    expect(usesTransactionPooler('postgresql://u:p@pooler.example.com/postgres', {})).toBe(false);
    expect(usesTransactionPooler('not a url', {})).toBe(true);
  });
});
