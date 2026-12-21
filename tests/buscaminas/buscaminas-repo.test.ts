import { describe, expect, it, vi } from 'vitest';

const { calls } = vi.hoisted(() => ({ calls: [] as Array<{ text: string; values: unknown[] }> }));

/** Captures the SQL the repo sends instead of running it; `unsafe` fragments are inlined as text. */
vi.mock('../../src/db/index.js', () => {
  const render = (strings: TemplateStringsArray, values: unknown[]) => strings.reduce((text, part, i) => {
    const value = values[i - 1] as { unsafe?: string; fragment?: string } | undefined;
    const slot = value?.unsafe ?? value?.fragment ?? '$?';
    return i === 0 ? part : `${text}${slot}${part}`;
  });
  const sql = Object.assign(
    (strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = render(strings, values);
      calls.push({ text, values: values.filter((v) => !(v && typeof v === 'object' && ('unsafe' in v || 'fragment' in v))) });
      return Object.assign(Promise.resolve([]), { fragment: text });
    },
    { json: (value: unknown) => value, unsafe: (text: string) => ({ unsafe: text }), begin: vi.fn() },
  );
  return { sql, withStatementTimeout: vi.fn((fn: (tx: unknown) => unknown) => fn(sql)) };
});

const { buscaminasRepo } = await import('../../src/modules/buscaminas/buscaminas.repo.js');
const { sql, withStatementTimeout } = await import('../../src/db/index.js');
const tx = sql as never;
const last = () => calls.at(-1)!;

describe('buscaminas repo SQL', () => {
  it('the UPDATE carries the Buenos Aires cutoff for ranked rows still in their daily run, checked at statement time', async () => {
    const closesAt = new Date('2026-09-29T03:00:00Z');
    const saved = await buscaminasRepo.saveState(tx, 'run-1', {
      state: { v: 1, r: 0, p: [], m: null, s: null, res: [], done: false }, stateVersion: 4, contentVersion: 1, completion: { score: 42, perfects: 1 }, closesAt,
    });
    expect(saved).toBeNull();
    const { text, values } = last();
    expect(text).toMatch(/UPDATE buscaminas_runs/);
    expect(text).toMatch(/WHERE id = \$\? AND \(NOT ranked OR done OR clock_timestamp\(\) < \$\?\)\s+AND EXISTS/);
    // The daily run's end time is the board's tie-break: extended rounds keep it.
    expect(text).toMatch(/completed_at = CASE WHEN \$\? THEN COALESCE\(completed_at, clock_timestamp\(\)\) END/);
    // A correction of the day's answers after this move was validated leaves the run untouched.
    expect(text).toMatch(/AND EXISTS \(SELECT 1 FROM buscaminas_days d WHERE d\.day = buscaminas_runs\.day AND d\.content_version = \$\?\)/);
    expect(values).toContain(1);
    // now() is the transaction start: a request that waited on the row lock across midnight would slip through.
    expect(text).not.toMatch(/\bnow\(\)/);
    expect(values).toContain(closesAt);
  });

  it('gameplay share-locks the day row, which a seed correcting it must wait for (FOR UPDATE)', async () => {
    await buscaminasRepo.lockDay(tx, '2026-09-28');
    expect(last().text).toMatch(/SELECT content_version FROM buscaminas_days WHERE day = \$\? FOR SHARE/);
    await buscaminasRepo.dayVersion(tx, '2026-09-28');
    expect(last().text).not.toMatch(/FOR (SHARE|UPDATE)/);
  });

  it('a closed ranked run is unranked only by the database clock, and only while unfinished', async () => {
    await buscaminasRepo.unrankClosedRun(tx, 'run-1', new Date('2026-09-29T03:00:00Z'));
    expect(last().text).toMatch(/SET ranked = false\s+WHERE id = \$\? AND ranked AND NOT done AND clock_timestamp\(\) >= \$\?/);
  });

  it('the board and a member\'s rank count ranked, finished runs only', async () => {
    await buscaminasRepo.leaderboard('2026-09-28', 20);
    expect(withStatementTimeout).toHaveBeenLastCalledWith(expect.any(Function), 4_000);
    expect(last().text).toMatch(/WHERE r\.day = \$\? AND r\.ranked AND r\.done/);
    await buscaminasRepo.rankOf('user-a', '2026-09-28', tx);
    expect(last().text).toMatch(/WHERE o\.day = me\.day AND o\.ranked AND o\.done/);
    expect(last().text).toMatch(/WHERE me\.user_id = \$\? AND me\.day = \$\? AND me\.ranked AND me\.done/);
  });
});
