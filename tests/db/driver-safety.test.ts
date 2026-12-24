import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DRIVER_SAFETY, statementLimitMs } from '../../src/db/driver-safety.js';

const POOLER_QUEUE_MS = 60_000;
const ROLE_LIMIT_MS = 30_000;

describe('how long an answer may take before it counts as lost', () => {
  const { reply_watch: watch } = DRIVER_SAFETY as { reply_watch: { ms: number; limit(text: string): number | undefined } };

  // A write dropped while the pooler still queues it is done anyway, and its caller may send it again.
  it('is longer than a wait in the pooler plus the slowest statement', () => {
    expect(watch.ms).toBeGreaterThan(POOLER_QUEUE_MS + ROLE_LIMIT_MS);
    expect(watch.limit("SET LOCAL statement_timeout = '5min'")).toBeGreaterThan(POOLER_QUEUE_MS + 300_000);
  });
});

describe('the statement limit a transaction sets for itself', () => {
  it.each([
    ["SET LOCAL statement_timeout = '300s'", 300_000],
    ["SET LOCAL statement_timeout='15min'", 900_000],
    ['SET LOCAL statement_timeout = 8000', 8_000],
    ["set local statement_timeout to '250ms'", 250],
    ["SET LOCAL STATEMENT_TIMEOUT = '5min'", 300_000],
    ["SELECT set_config('statement_timeout', '60000', true)", 60_000],
    ['SET LOCAL lock_timeout = 1000; SET LOCAL statement_timeout = 5000; SELECT 1', 5_000],
    ['SET LOCAL statement_timeout = 0', 0],
    ['SELECT 1', undefined],
    ["SELECT set_config('statement_timeout', $1, true)", undefined],
  ])('%s', (text, ms) => expect(statementLimitMs(text)).toBe(ms));

  // A limit it cannot read would leave a slow job to be cut off as a lost reply.
  it('reads every limit written in the source', () => {
    const files = readdirSync('src', { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts') && !f.endsWith('driver-safety.ts'));
    const limits = files.flatMap((f) => [...readFileSync(join('src', f), 'utf8').matchAll(/SET LOCAL statement_timeout *=[^`;\n]*/g)]
      .map((m) => m[0].replace(/\$\{\w+\}/, '1000')));
    expect(limits.length).toBeGreaterThan(20);
    expect(limits.filter((text) => statementLimitMs(text) === undefined)).toEqual([]);
  });
});
