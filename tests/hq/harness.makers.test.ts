import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import '../setup.js';

const { makerStateOf, makerSyncBodySchema, makerViewOf } = await import('../../src/modules/harness/harness.makers.js');
const { OUTSIDE_MAKERS, makerInfo } = await import('../../src/modules/harness/harness.makers.list.js');
const { INPUTS, MAKERS } = await import('../../src/modules/harness/harness.flow.js');
const { machineTokens } = await import('../../src/http/middleware/maker-machine-auth.js');

const now = new Date('2026-12-23T12:00:00Z');
const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
type Row = NonNullable<Parameters<typeof makerStateOf>[1]>;
const row = (r: Partial<Row>): Row => ({
  id: 'x', on_switch: true, switched_by: null, switched_at: null, run_asked_at: null, connected_at: ago(100_000),
  seen_at: null, started_at: null, finished_at: null, result: null, last_ok_at: null, says: '', ...r,
});

describe('makers outside HQ', () => {
  it('lists each once, at a box the live map draws, in words a person can read', () => {
    expect(new Set(OUTSIDE_MAKERS.map((m) => m.id)).size).toBe(OUTSIDE_MAKERS.length);
    const boxes = new Set<string>([...MAKERS.map((m) => m.key), ...INPUTS.map((i) => i.key)]);
    for (const m of OUTSIDE_MAKERS) {
      expect(boxes.has(m.on), m.id).toBe(true);
      expect(m.id, m.id).toMatch(/^[a-z0-9][a-z0-9-]{1,60}$/);
      for (const text of [m.name, m.games, m.when, m.what, m.why, m.writes, m.offFor]) expect(text.length, m.id).toBeGreaterThan(2);
      // Nothing to press for something a person starts, or that HQ cannot reach.
      if (m.host === 'hand') expect(m, m.id).toMatchObject({ control: 'none', canRun: false });
      if (m.control !== 'switch' || m.host === 'desk') expect(m.canRun, m.id).toBe(false);
    }
  });

  const daily = makerInfo('career-store')!;
  it('says what a maker is doing from its last words', () => {
    expect(makerStateOf(daily, undefined, now)).toBe('silent');
    expect(makerStateOf(daily, row({ seen_at: ago(600), finished_at: ago(600), result: 'ok' }), now)).toBe('ok');
    expect(makerStateOf(daily, row({ seen_at: ago(600), finished_at: ago(600), result: 'nothing' }), now)).toBe('nothing');
    expect(makerStateOf(daily, row({ seen_at: ago(5), started_at: ago(5), finished_at: ago(1_445), result: 'failed' }), now)).toBe('running');
    // A run that never ended, and a daily job silent for two days.
    expect(makerStateOf(daily, row({ seen_at: ago(500), started_at: ago(500), finished_at: ago(1_945), result: 'ok' }), now)).toBe('failed');
    expect(makerStateOf(daily, row({ seen_at: ago(500), started_at: ago(500) }), now)).toBe('failed');
    expect(makerStateOf(daily, row({ seen_at: ago(2_900), finished_at: ago(2_900), result: 'ok' }), now)).toBe('late');
    // Off wins over what it said before, and is never "late".
    expect(makerStateOf(daily, row({ on_switch: false, seen_at: ago(9_000), finished_at: ago(9_000), result: 'failed' }), now)).toBe('off');
    // Off for a week and on again an hour ago: its next run is not late yet.
    expect(makerStateOf(daily, row({ seen_at: ago(9_000), finished_at: ago(9_000), result: 'ok', switched_at: ago(60) }), now)).toBe('ok');
    expect(makerStateOf(makerInfo('hand-days')!, undefined, now)).toBe('hand');
  });

  it('never says "off" of a machine that does not ask HQ', () => {
    expect(makerStateOf(daily, row({ connected_at: null, on_switch: false }), now)).toBe('silent');
    // One that reports without asking shows its reports.
    expect(makerStateOf(daily, row({ connected_at: null, seen_at: ago(5), finished_at: ago(5), result: 'failed' }), now)).toBe('failed');
    expect(makerViewOf(daily, undefined, [], now).connected).toBe(false);
    // The game server reads the switches itself.
    expect(makerStateOf(makerInfo('sky-shot-days')!, row({ connected_at: null, on_switch: false }), now)).toBe('off');
  });

  it('forgets a "Run now" its machine did not take in time', () => {
    const last = { seen_at: ago(60), finished_at: ago(60), result: 'ok' as const };
    expect(makerStateOf(daily, row({ ...last, run_asked_at: ago(2) }), now)).toBe('asked');
    expect(makerStateOf(daily, row({ ...last, run_asked_at: ago(16) }), now)).toBe('ok');
  });

  it('shows only its own runs', () => {
    const runs = [
      { maker_id: 'career-store', finished_at: ago(60), result: 'ok' as const, says: '' },
      { maker_id: 'squad-reader', finished_at: ago(50), result: 'failed' as const, says: '' },
    ];
    expect(makerViewOf(daily, undefined, runs, now)).toMatchObject({ isOn: true, runs: [{ at: ago(60).toISOString(), result: 'ok', says: '' }] });
  });

  it('reads machine tokens, and takes nothing that is not a hash of a known machine', () => {
    const hash = createHash('sha256').update('t').digest('hex');
    expect(machineTokens(`facts=${hash}, server=${hash}`).map((m) => m.host)).toEqual(['facts', 'server']);
    expect(machineTokens(`game=${hash},facts=short,${hash},`)).toEqual([]);
    expect(machineTokens(undefined)).toEqual([]);
  });

  it('takes a long last word, cut, and no unknown result', () => {
    const parsed = makerSyncBodySchema.parse({ reports: [{ id: 'career-store', event: 'end', result: 'ok', says: 'x'.repeat(9_000) }] });
    expect(parsed.reports[0].says).toHaveLength(300);
    expect(parsed).toMatchObject({ ask: [], take: false });
    expect(makerSyncBodySchema.safeParse({ reports: [{ id: 'career-store', event: 'end', result: 'maybe' }] }).success).toBe(false);
  });
});
