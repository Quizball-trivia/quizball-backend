import { expect, it, vi } from 'vitest';
import '../setup.js';
import { createSkyShotService, type SkyShotDeps } from '../../src/modules/sky-shot/sky-shot.service.js';
import { buildMatcher } from '../../src/modules/sky-shot/sky-shot.match.js';
import { contentGaps } from '../../src/modules/content-gaps/content-gaps.recorder.js';
import { type SkyShotPrompt, type RunState, KICKS_PER_DAY } from '../../src/modules/sky-shot/sky-shot.rules.js';

const day = '2026-12-22';
const prompts: SkyShotPrompt[] = Array.from({ length: KICKS_PER_DAY }, (_, i) => ({
  id: 'clubs-' + i, kind: 'club', question: { en: 'Name a club' }, rule: 'Any club', open: false,
  answers: [{ id: 'north', name: { en: 'Northfield' }, alt: [], tier: 1 }, { id: 'far', name: { en: 'Farholm' }, alt: [], tier: 4 }],
}));

function fixture(judge: SkyShotDeps['judge'] = vi.fn(), open = false, clock = { t: Date.parse(day + 'T12:00:00Z') }, checking?: () => boolean) {
  let row: Record<string, unknown> | undefined;
  const repo = {
    withTx: (fn: (tx: object) => unknown) => fn({}),
    lockDay: async () => 1, runDay: async () => day, lockRun: async () => row, lockOwnRun: async () => row, getRun: async () => row,
    clock: async () => clock.t,
    unrankClosedRun: vi.fn(async () => (row = { ...row, ranked: false })),
    insertRun: async (_tx: unknown, data: { ranked: boolean; state: RunState; player: { guestId?: string; userId?: string } }) =>
      (row ? null : row = { id: 'run', day, guest_id: data.player.guestId, user_id: data.player.userId, ranked: data.ranked,
        content_version: 1, state: data.state, state_version: 0, closed: false }),
    saveState: vi.fn(async (_tx: unknown, _id: string, data: { state: RunState; stateVersion: number }, _at?: Date) =>
      (row = { ...row, state: data.state, state_version: data.stateVersion })),
    rankOf: vi.fn(),
  };
  const service = createSkyShotService({
    repo: repo as unknown as SkyShotDeps['repo'],
    content: async () => new Map([day, '2026-12-23'].map((date, index) => [
      date, { day: date, number: 10 + index, contentVersion: 1, prompts: prompts.map((p) => ({ ...p, open })), matchers: prompts.map(p => buildMatcher(p.answers, false)) },
    ])),
    contentStale: vi.fn(), now: () => new Date(clock.t), finishedDays: vi.fn(), judgeWaitMs: () => 6_000, judge, checking,
  });
  return { service, repo, close: () => { row = { ...row, closed: true }; } };
}

it('allows all seven kicks today without ranking guest finishes', async () => {
  const { service, repo } = fixture();
  const guest = { kind: 'guest', guestId: 'guest' } as const;
  let result = await service.start(day, guest);
  for (let i = 0; i < KICKS_PER_DAY; i++) {
    const open = await service.next(guest, result.run.id, result.run.version);
    result = await service.answer(guest, open.run.id, open.run.version, 'Northfield');
  }
  expect(result.state).toMatchObject({ ranked: false, done: true });
  expect(result.state.rank).toBeUndefined();
  expect(repo.rankOf).not.toHaveBeenCalled();
});

it('keeps the live member attempt ranked and future dates unavailable', async () => {
  const { service } = fixture();
  expect((await service.start(day, { kind: 'member', userId: 'member' })).state.ranked).toBe(true);
  await expect(service.start('2026-12-23', { kind: 'guest', guestId: 'guest' })).rejects.toMatchObject({ statusCode: 404 });
});

it('shows nobody the rarest answers while the day is open: a second account could play the same questions with them', async () => {
  const play = async (player: Parameters<ReturnType<typeof fixture>['service']['start']>[1]) => {
    const { service, close } = fixture();
    const run = (await service.start(day, player)).run;
    let at = await service.next(player, run.id, run.version);
    for (let i = 0; i < KICKS_PER_DAY; i++) {
      at = await service.answer(player, at.run.id, at.run.version, 'Northfield');
      // Neither the kick's card nor the summary, and not when the finished run is read again.
      expect(at.state.settled).toMatchObject({ found: 'Northfield', tier: 1, rarest: null });
      if (i < KICKS_PER_DAY - 1) at = await service.next(player, at.run.id, at.run.version);
    }
    expect(at.state.done).toBe(true);
    expect(at.state.results.map((kick) => kick.rarest)).toEqual(Array(KICKS_PER_DAY).fill(null));
    expect(JSON.stringify(await service.current(player, day))).not.toContain('Farholm');
    close();
    return service.current(player, day);
  };
  for (const player of [{ kind: 'guest', guestId: 'guest' }, { kind: 'member', userId: 'member' }] as const) {
    // Once the day is closed the same run shows them.
    expect((await play(player))?.state.results[0].rarest).toEqual(['Farholm']);
  }
});

it('counts a checked answer from the moment it was typed, and asks from the right allowance', async () => {
  const judge = vi.fn(async () => ({ fits: true as const, answer: null, name: 'Brenmoor', tier: 3 }));
  const { service, repo } = fixture(judge, true);
  const member = { kind: 'member', userId: 'member' } as const;
  const run = (await service.start(day, member)).run;
  const open = await service.next(member, run.id, run.version);
  const out = await service.answer(member, open.run.id, open.run.version, 'brenmoor');
  expect(out).toMatchObject({ result: 'ok', state: { score: 85 } });
  expect(judge).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'brenmoor', expect.objectContaining({ pool: 'ranked' }));
  const { waitMs } = (judge.mock.calls as unknown as Array<[unknown, unknown, string, { waitMs: number }]>)[0][3];
  expect(waitMs).toBeGreaterThan(4_000);
  expect(waitMs).toBeLessThanOrEqual(6_000);
  // The write that settles it carries that moment, so a verdict that comes after midnight still counts for the day.
  expect(repo.saveState.mock.lastCall?.[3]).toBeInstanceOf(Date);
});

it('after four checks on a kick only stored verdicts answer', async () => {
  // Each answer had a model asked for it.
  const judge = vi.fn(async (_p: unknown, _m: unknown, _t: string, opts: { admitted?: () => void }) => { opts.admitted?.(); return null; });
  const { service } = fixture(judge, true);
  const member = { kind: 'member', userId: 'member' } as const;
  let at = (await service.start(day, member)).run;
  at = (await service.next(member, at.id, at.version)).run;
  for (const typed of ['one', 'two', 'three', 'four', 'five']) at = (await service.answer(member, at.id, at.version, typed)).run;
  expect((judge.mock.calls as unknown as Array<[unknown, unknown, string, { waitMs: number }]>).map((call) => call[3].waitMs > 0)).toEqual([true, true, true, true, false]);
});

it('a verdict nobody asked a model for (stored, or shared with another player) does not use up a check', async () => {
  const judge = vi.fn(async () => null);
  const { service } = fixture(judge, true);
  const member = { kind: 'member', userId: 'member' } as const;
  let at = (await service.start(day, member)).run;
  at = (await service.next(member, at.id, at.version)).run;
  for (const typed of ['one', 'two', 'three', 'four', 'five']) {
    at = (await service.answer(member, at.id, at.version, typed)).run;
  }
  expect((judge.mock.calls as unknown as Array<[unknown, unknown, string, { waitMs: number }]>).every((call) => call[3].waitMs > 0)).toBe(true);
});

it('throws away a verdict that comes after its hold, and gives the wait back only once', async () => {
  const clock = { t: Date.parse(day + 'T12:00:00Z') };
  const judge = vi.fn(async () => { clock.t += 9_000; return { fits: true as const, answer: null, name: 'Brenmoor', tier: 3 }; });
  const { service } = fixture(judge, true, clock);
  const member = { kind: 'member', userId: 'member' } as const;
  const run = (await service.start(day, member)).run;
  const open = await service.next(member, run.id, run.version);
  const deadline = Date.parse(open.state.deadline!);
  const out = await service.answer(member, open.run.id, open.run.version, 'brenmoor');
  expect(out).toMatchObject({ result: 'unsure', state: { score: 0, open: true, checkingUntil: null } });
  expect(Date.parse(out.state.deadline!)).toBe(deadline + 8_000);
});

it('keeps a run ranked while an answer typed before midnight is still being checked', async () => {
  const midnight = Date.parse('2026-12-23T03:00:00Z');
  const clock = { t: midnight - 3_000 };
  const member = { kind: 'member', userId: 'member' } as const;
  let reopened: boolean | undefined;
  const judge = vi.fn(async () => {
    clock.t = midnight + 1_000;
    reopened = (await fx.service.start(day, member)).state.ranked;
    return { fits: true as const, answer: null, name: 'Brenmoor', tier: 3 };
  });
  const fx = fixture(judge, true, clock);
  const run = (await fx.service.start(day, member)).run;
  const open = await fx.service.next(member, run.id, run.version);
  const out = await fx.service.answer(member, open.run.id, open.run.version, 'brenmoor');
  expect(reopened).toBe(true);
  expect(fx.repo.unrankClosedRun).not.toHaveBeenCalled();
  expect(out).toMatchObject({ result: 'ok', state: { score: 85, ranked: true } });
  // Settled as of the moment it was typed, before midnight.
  expect((fx.repo.saveState.mock.lastCall?.[3] as Date).getTime()).toBe(midnight - 3_000);
});

it('takes a typo of a listed answer only on a server without the live check; with it, a doubt never falls back to the typo', async () => {
  const kick = async (checking: boolean) => {
    const { service } = fixture(vi.fn(async () => null), false, undefined, () => checking);
    const guest = { kind: 'guest', guestId: 'guest' } as const;
    const run = (await service.start(day, guest)).run;
    const open = await service.next(guest, run.id, run.version);
    return (await service.answer(guest, open.run.id, open.run.version, 'Northfeild')).result;
  };
  expect(await kick(false)).toBe('ok');
  expect(await kick(true)).toBe('wrong');
});

it('keeps a refused answer with the question and the language of the run, once its move is saved', async () => {
  const kept = vi.spyOn(contentGaps, 'record').mockImplementation(() => undefined);
  try {
    const judge = vi.fn(async (_p: unknown, _m: unknown, typed: string) => (typed === 'Brenmoor' ? { fits: false as const } : null));
    const { service } = fixture(judge as unknown as SkyShotDeps['judge'], true);
    const member = { kind: 'member', userId: 'member' } as const;
    let at = (await service.start(day, member, undefined, 'el')).run;
    at = (await service.next(member, at.id, at.version)).run;
    at = (await service.answer(member, at.id, at.version, 'Vellmora')).run;
    expect(kept.mock.lastCall?.[0]).toMatchObject({ game: 'sky_shot', mode: 'daily', boardKey: 'clubs-0', verdict: 'unknown', text: 'Vellmora', locale: 'el' });
    at = (await service.answer(member, at.id, at.version, 'Brenmoor')).run;
    expect(kept.mock.lastCall?.[0]).toMatchObject({ verdict: 'miss', text: 'Brenmoor' });
    expect(kept).toHaveBeenCalledTimes(2);
  } finally { kept.mockRestore(); }
});
