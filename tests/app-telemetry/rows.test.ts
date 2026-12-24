import { describe, expect, it } from 'vitest';
import '../setup.js';
import { fitsLimits, telemetrySchema } from '../../src/modules/app-telemetry/app-telemetry.schemas.js';
import { buildBatch, clampAppTime, attributeProblem, Counts, DailyNames, georgiaDayOf, isTooOld, MAX_COUNT_ROWS_PER_DAY, MAX_NAMES_PER_BATCH, MAX_NAMES_PER_DAY, mergeSession } from '../../src/modules/app-telemetry/app-telemetry.rows.js';
import { compareVersions, isNewer, newestSeen } from '../../src/modules/app-telemetry/app-telemetry.versions.js';
import { batch, phone, problem } from './fixtures.js';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-20T12:00:00Z');
const build = (input: unknown, receivedAt = NOW) => buildBatch(telemetrySchema.parse(input), { receivedAt, login: null, country: 'GE', bytes: 1 });

describe('telemetrySchema', () => {
  it('cuts long texts and cleans them instead of refusing the batch', () => {
    const session = phone();
    const parsed = telemetrySchema.parse(batch({
      session,
      steps: [[1, 's', '/play'], [1.6, 't', 'x'.repeat(200), 'y'.repeat(200)], [-5, 'l', 'moon\u0000', 2400]],
      problems: [problem(session.id, { name: 'n'.repeat(500), message: 'm'.repeat(5000), stack: `${'s'.repeat(290)}\n`.repeat(70) })],
    }));
    expect(parsed.steps).toEqual([[1, 's', '/play'], [2, 't', 'x'.repeat(80), 'y'.repeat(60)], [0, 'l', 'moon', '2400']]);
    expect([parsed.problems[0]!.name.length, parsed.problems[0]!.message.length, parsed.problems[0]!.stack.length]).toEqual([120, 1000, 12_000]);
  });

  it('keeps only plain, harmless info', () => {
    const session = phone();
    const [p] = telemetrySchema.parse(batch({
      session,
      problems: [problem(session.id, {
        trail: Array.from({ length: 40 }, (_, i) => [i, 'e', `b${i}`]), info: {
          fps: 12, on: true, deep: { a: 1 }, userEmail: 'zed@moon.test', nan: null, reason: 'signal 9', chat: 'hi Zorblax', address: '10.0.0.7', 'Zorblax says': 1,
        },
      })],
    })).problems;
    expect(p!.trail).toHaveLength(40);
    expect(p!.info).toEqual({ fps: 12, on: true, reason: 'signal 9' });
  });

  it('refuses what is not a batch', () => {
    const session = phone();
    const bad = [
      { ...batch(), v: 2 }, batch({ seq: -1 }), batch({ session: { ...session, install: 'me' } }), batch({ session: { ...session, platform: 'web' } }),
      batch({ steps: Array.from({ length: 401 }, () => [1, 't', 'a']) }), batch({ steps: [[1, 'zz', 'a']] }),
      batch({ problems: Array.from({ length: 11 }, () => problem(session.id)) }), batch({ problems: [problem(session.id, { kind: 'mood' })] }), [], null,
    ];
    for (const input of bad) expect(fitsLimits(input) && telemetrySchema.safeParse(input).success).toBe(false);
  });

  it('refuses lists and steps of the wrong size without reading them', () => {
    const session = phone();
    const many = Array.from({ length: 30_000 }, () => []);
    for (const input of [batch({ steps: many }), batch({ problems: many }), batch({ problems: [problem(session.id, { trail: many })] }),
      batch({ steps: [[1, 's']] }), batch({ steps: [[1, 't', 'a', 'b', 'c']] }), batch({ steps: 'x'.repeat(10) }), batch({ steps: { length: 1 } })]) {
      expect(fitsLimits(input)).toBe(false);
    }
    expect(fitsLimits(batch({ problems: [problem(session.id)] }))).toBe(true);
  });
});

describe('buildBatch', () => {
  it('takes the end of a session from the phone, also when its start is moved', () => {
    const of = (started: number, ms: number) => buildBatch(telemetrySchema.parse(batch({ session: phone({ started }), steps: [[ms, 't', 'Play']] })), { receivedAt: NOW, login: null, country: null, bytes: 1 }).session;
    const old = of(NOW - 20 * DAY, 10 * DAY);
    expect([old.started_at, old.last_at]).toEqual([NOW - 14 * DAY, NOW - 10 * DAY].map((ms) => new Date(ms).toISOString()));
    const older = of(NOW - 20 * DAY, 1000);
    expect(older.last_at).toBe(older.started_at);
  });

  it('never dates anything in the future or more than 14 days back', () => {
    expect(clampAppTime(NOW + DAY, NOW)).toBe(NOW);
    expect(clampAppTime(NOW - 30 * DAY, NOW)).toBe(NOW - 14 * DAY);
    const row = build(batch({ session: phone({ started: NOW + 5 * DAY }), steps: [[5000, 's', '/play']] }));
    expect([row.session.started_at, row.session.last_at]).toEqual(['2026-12-20T12:00:00.000Z', '2026-12-20T12:00:00.000Z']);
  });

  it('counts each kind of step', () => {
    const { session } = build(batch({ steps: [[1, 's', '/a'], [2, 't', 'x'], [3, 'd', '(nothing)'], [4, 'd', '(nothing)'], [5, 'r', '(nothing)'], [6, 'e', 'game_start'], [7, 'a', 'active']] }));
    expect(session).toMatchObject({ screens: 1, taps: 1, dead_taps: 2, angry_taps: 1, events: 1 });
  });

  it('does not blame the running session for how an earlier, unknown one ended', () => {
    const session = phone({ started: NOW - 60_000 });
    const [earlier, own] = build(batch({
      session, problems: [problem(session.id, { at: NOW - DAY, kind: 'memory', fatal: true }), problem(session.id, { at: NOW - 30_000 })],
    })).problems;
    expect(earlier!.session_id).toBeNull();
    expect(own!.session_id).toBe(session.id);
  });

  it('knows a session too old to be told from one sent again', () => {
    expect([isTooOld(NOW - 41 * DAY, NOW), isTooOld(NOW - 39 * DAY, NOW)]).toEqual([true, false]);
  });
});

describe('Counts', () => {
  it('puts taps on the screen that was open, also when it opened in the batch before', () => {
    const counts = new Counts();
    const row = build(batch({ session: phone({ started: NOW - 60_000 }), steps: [[1, 't', 'Buy 500'], [2, 's', '/store'], [3, 't', 'Buy 500'], [4, 't', 'Buy 90']] }));
    counts.addSteps(row, '/play');
    const daily = counts.list().filter((r) => r.bucket === 'd').map((r) => [r.kind, r.screen, r.name, r.n]);
    expect(daily).toEqual([['t', '/play', 'Buy #', 1], ['s', '/store', '', 1], ['t', '/store', 'Buy #', 2]]);
    // Names of buttons are not counted by the hour.
    expect(counts.list().filter((r) => r.bucket === 'h').map((r) => r.kind)).toEqual(['s']);
  });

  it('adds a bounded number of names per batch and loses no tap', () => {
    const counts = new Counts();
    const letters = (i: number) => String.fromCharCode(97 + (i % 26), 97 + Math.floor(i / 26));
    const row = build(batch({ session: phone({ started: NOW - 3 * DAY }), steps: Array.from({ length: 400 }, (_, i) => [i * 600_000, i % 2 ? 't' : 's', `/play-${letters(i)}`]) }));
    counts.addSteps(row, null);
    const daily = counts.list().filter((r) => r.bucket === 'd');
    expect(daily).toHaveLength(MAX_NAMES_PER_BATCH + 2);
    expect(counts.list().length).toBeLessThanOrEqual(2 * MAX_NAMES_PER_BATCH + 4);
    expect(daily.reduce((n, r) => n + r.n, 0)).toBe(400);
    expect(daily.filter((r) => r.screen === 'other').map((r) => [r.kind, r.name])).toEqual([['s', ''], ['t', 'other']]);
  });

  it('adds a bounded number of names and versions a day, whoever sends them', () => {
    const names = new DailyNames();
    const letters = (i: number) => String.fromCharCode(97 + (i % 26), 97 + (Math.floor(i / 26) % 26), 97 + Math.floor(i / 676));
    const all = new Set<string>();
    let taps = 0;
    for (let b = 0; b < 80; b += 1) {
      const counts = new Counts(names);
      const row = build(batch({ session: phone({ appVersion: `9.${b}` }), steps: Array.from({ length: 50 }, (_, i) => [i, 't', `Zorb ${letters(b * 50 + i)}`]) }));
      counts.addSteps(row, '/play');
      for (const r of counts.list()) { all.add(r.name); taps += r.n; }
      if (b === 79) expect(counts.list()).toMatchObject([{ screen: 'other', name: 'other', app_version: 'other', n: 50 }]);
    }
    expect([all.size, taps]).toEqual([MAX_NAMES_PER_DAY + 1, 4_000]);
    // Known names go on, and the next day everybody starts again.
    expect([names.name('/play', 'Zorb aaa'), names.name('/play', 'New'), names.name('/play', 'New', Date.now() + DAY)]).toEqual([true, false, true]);
  });

  it('adds a bounded number of rows a day, however names, hours and versions are mixed', () => {
    const names = new DailyNames();
    for (let i = 0; i < MAX_COUNT_ROWS_PER_DAY - 1; i += 1) names.row(`${i}`);
    const counts = new Counts(names);
    counts.addSteps(build(batch({ steps: [[1, 's', '/play'], [2, 's', '/store'], [3, 't', 'Buy']] })), null);
    // One more fits; the rest counts as other, and nothing is lost.
    expect(counts.list().map((r) => [r.bucket, r.kind, r.screen, r.name, r.app_version, r.n]).sort()).toEqual([
      ['d', 's', '/play', '', '1.1.0', 1], ['d', 's', 'other', '', 'other', 1], ['d', 't', 'other', 'other', 'other', 1], ['h', 's', 'other', '', 'other', 2],
    ]);
  });

  it('starts the day at midnight in Georgia', () => {
    expect(new Date(georgiaDayOf(Date.parse('2026-12-20T19:59:00Z'))).toISOString()).toBe('2026-12-19T20:00:00.000Z');
    expect(new Date(georgiaDayOf(Date.parse('2026-12-20T20:00:00Z'))).toISOString()).toBe('2026-12-20T20:00:00.000Z');
  });
});

it('merging batches of one session adds the counts and keeps the newest description', () => {
  const session = phone({ started: NOW - 60_000 });
  const a = build(batch({ session, seq: 1, steps: [[30_000, 't', 'x']] })).session;
  const b = build(batch({ session: { ...session, locale: 'ka' }, seq: 2, steps: [[50_000, 't', 'x'], [50_001, 't', 'x']] })).session;
  for (const merged of [mergeSession(mergeSession(undefined, a), b), mergeSession(mergeSession(undefined, b), a)]) {
    expect(merged).toMatchObject({ taps: 3, locale: 'ka', last_seq: 2, started_at: a.started_at, last_at: b.last_at });
  }
});

it('a late problem without a version has that of its session, not of the build that tells it', () => {
  const crashed = phone().id;
  const [p] = build(batch({ session: phone({ build: '43', update: 'u43' }), problems: [problem(crashed, { version: null })] })).problems;
  expect(p).toMatchObject({ app_version: 'unknown', build: null, update_id: null });
  const owner = { ...build(batch({ session: phone({ id: crashed, build: '42', update: 'u42' }) })).session };
  expect(attributeProblem(p!, 'another', owner)).toMatchObject({ app_version: '1.1.0', build: '42', update_id: 'u42' });
});

describe('versions', () => {
  it('compares by number', () => {
    expect(compareVersions('1.10.0', '1.9.9')).toBe(1);
    expect(compareVersions('1.1', '1.1.0')).toBe(0);
    expect(compareVersions('9', '42')).toBe(-1);
    const order = ['1.2.2', '1.2.3-beta', '1.2.3-beta.1', '1.2.3-beta.2', '1.2.3-beta.10', '1.2.3-rc.1', '1.2.3', '1.2.4-beta.1'];
    for (const [i, a] of order.entries()) for (const [j, b] of order.entries()) expect(compareVersions(a, b)).toBe(Math.sign(i - j));
  });

  it('knows a newer version, build or update from the ones it was seen in', () => {
    const at = (platform: string, app_version: string, build_: string, update_id: string | null = null) => ({ platform, app_version, build: build_, update_id });
    const seen = newestSeen([at('android', '1.1.0', '41'), at('android', '1.1.0', '42', 'u1'), at('android', '1.0.0', '99')]);
    expect(seen).toEqual({ versions: { android: ['1.1.0', '42'] }, updates: ['u1'] });
    expect(isNewer(at('android', '1.1.0', '42'), seen)).toBe(false);
    expect(isNewer(at('android', '1.1.0', '42', 'u1'), seen)).toBe(false);
    expect(isNewer(at('android', '1.0.0', '120'), seen)).toBe(false);
    expect(isNewer(at('android', '1.1.0', '43'), seen)).toBe(true);
    expect(isNewer(at('android', '1.1.0', '42', 'u2'), seen)).toBe(true);
    expect(isNewer(at('ios', '1.1.0', '77'), seen)).toBe(false);
    expect(isNewer(at('ios', '1.2.0', '3'), seen)).toBe(true);
    expect(isNewer(at('ios', 'unknown', '3', 'u9'), { versions: {}, updates: [] })).toBe(false);
  });
});
