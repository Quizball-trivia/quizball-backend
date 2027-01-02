import { describe, expect, it, vi } from 'vitest';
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

function fixture(judge: SkyShotDeps['judge'] = vi.fn(), open = false, clock = { t: Date.parse(day + 'T12:00:00Z') }, checking?: () => boolean, lookUp?: SkyShotDeps['lookUp']) {
  let row: Record<string, unknown> | undefined;
  const repo = {
    withTx: (fn: (tx: object) => unknown) => fn({}),
    lockDay: async () => 1, runDay: async () => day, lockRun: async () => row, lockOwnRun: async () => row, getRun: async () => row,
    clock: async () => clock.t,
    unrankClosedRun: vi.fn(async () => (row = { ...row, ranked: false })),
    insertRun: async (_tx: unknown, data: { ranked: boolean; state: RunState; player: { guestId?: string; userId?: string } }) =>
      (row ? null : row = { id: 'run', day, guest_id: data.player.guestId, user_id: data.player.userId, ranked: data.ranked,
        content_version: 1, state: data.state, state_version: 0, closed: false }),
    saveState: vi.fn(async (_tx: unknown, _id: string, data: { state: RunState; stateVersion: number; completion: { score: number } | null }, at?: Date) =>
      (row = { ...row, state: data.state, state_version: data.stateVersion, done: data.completion !== null, score: data.completion?.score ?? null, completed_at: data.completion ? at ?? new Date(clock.t) : null })),
    rankOf: vi.fn(),
  };
  const service = createSkyShotService({
    repo: repo as unknown as SkyShotDeps['repo'],
    content: async () => new Map([day, '2026-12-23'].map((date, index) => [
      date, { day: date, number: 10 + index, contentVersion: 1, prompts: prompts.map((p) => ({ ...p, open })), matchers: prompts.map(p => buildMatcher(p.answers, false)) },
    ])),
    contentStale: vi.fn(), now: () => new Date(clock.t), finishedDays: vi.fn(), judgeWaitMs: () => 6_000, judge, checking, lookUp,
  });
  return {
    service, repo, close: () => { row = { ...row, closed: true }; },
    row: () => row as { state: RunState; state_version: number; done: boolean; score: number; completed_at: Date },
  };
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

it('says an answer could not be confirmed while the live check is off, and calls it wrong only when the list is complete', async () => {
  const kick = async (open: boolean, typed: string) => {
    const { service } = fixture(vi.fn(async () => null), open, undefined, () => false);
    const guest = { kind: 'guest', guestId: 'guest' } as const;
    const run = (await service.start(day, guest)).run;
    const at = await service.next(guest, run.id, run.version);
    return service.answer(guest, at.run.id, at.run.version, typed);
  };
  expect(await kick(true, 'Brenmoor')).toMatchObject({ result: 'unsure', state: { score: 0, open: true } });
  expect((await kick(false, 'Brenmoor')).result).toBe('wrong');
  expect((await kick(true, 'Northfeild')).result).toBe('ok');
});

it('counts a typo typed again after the live check went off while the first one was being looked up', async () => {
  let on = true;
  const { service } = fixture(vi.fn(async () => (on ? 'later' as const : null)), true, undefined, () => on, vi.fn(async () => undefined));
  const guest = { kind: 'guest', guestId: 'guest' } as const;
  const run = (await service.start(day, guest)).run;
  const at = await service.next(guest, run.id, run.version);
  const first = await service.answer(guest, at.run.id, at.run.version, 'Northfeild');
  expect(first.state.checks).toMatchObject([{ status: 'waiting' }]);
  on = false;
  const again = await service.answer(guest, at.run.id, first.run.version, 'Northfeild');
  expect(again).toMatchObject({ result: 'ok', state: { open: false, checks: [{ status: 'yes' }] } });
  expect(again.state.score).toBeGreaterThan(0);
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

it('a refusal that asks for a club’s full name is kept for the readers like every other one', async () => {
  const kept = vi.spyOn(contentGaps, 'record').mockImplementation(() => undefined);
  try {
    const judge = vi.fn(async (_p: unknown, _m: unknown, typed: string) => (typed === 'Tarnby' ? { fits: false as const, ask: 'full_name' as const } : 'which' as const));
    const { service } = fixture(judge as unknown as SkyShotDeps['judge'], true);
    const member = { kind: 'member', userId: 'member' } as const;
    let at = (await service.start(day, member)).run;
    at = (await service.next(member, at.id, at.version)).run;
    const doubt = await service.answer(member, at.id, at.version, 'Kelm Town');
    expect(doubt).toMatchObject({ result: 'unsure', state: { open: true, last: { kind: 'unsure', ask: 'full_name' } } });
    expect(kept.mock.lastCall?.[0]).toMatchObject({ verdict: 'unknown', text: 'Kelm Town' });
    const no = await service.answer(member, at.id, doubt.run.version, 'Tarnby');
    expect(no).toMatchObject({ result: 'wrong', state: { open: true, last: { kind: 'wrong', text: 'Tarnby', ask: 'full_name' } } });
    expect(kept.mock.lastCall?.[0]).toMatchObject({ game: 'sky_shot', verdict: 'miss', text: 'Tarnby' });
  } finally { kept.mockRestore(); }
});

describe('an answer looked up in the background', () => {
  const member = { kind: 'member', userId: 'member' } as const;
  const right = { fits: true as const, answer: null, name: 'Brenmoor', tier: 3 };
  const game = async () => {
    const clock = { t: Date.parse(day + 'T12:00:00Z') };
    const lookUp = vi.fn(async (_: unknown) => undefined);
    const judge = vi.fn(async (_p: unknown, _m: unknown, typed: string) => (typed === 'slow' ? new Promise<null>(() => {}) : 'later' as const));
    const fx = fixture(judge as unknown as SkyShotDeps['judge'], true, clock, undefined, lookUp);
    let run = (await fx.service.start(day, member)).run;
    const next = async () => { const out = await fx.service.next(member, run.id, run.version); run = out.run; return out; };
    const answer = async (typed: string) => { const out = await fx.service.answer(member, run.id, run.version, typed); run = out.run; return out; };
    await next();
    return { ...fx, clock, lookUp, judge, next, answer, confirm: (n: number, verdict: Parameters<typeof fx.service.confirm>[3] = right) => fx.service.confirm('run', `clubs-${n}`, 'brenmoor', verdict) };
  };

  it('is put in line once the run holds it, and settles the open kick as of the moment it was typed', async () => {
    const g = await game();
    const typedAt = g.clock.t;
    expect(await g.answer('Brenmoor')).toMatchObject({ result: 'unsure', state: { open: true, checks: [{ kick: 0, text: 'Brenmoor', status: 'waiting' }] } });
    expect(g.lookUp).toHaveBeenCalledWith({ questionId: 'clubs-0', key: 'brenmoor', typed: 'Brenmoor', day, runId: 'run', ranked: true });
    const version = g.row().state_version;
    g.clock.t += 9_000;
    expect(await g.confirm(0)).toBe('done');
    expect(g.row()).toMatchObject({ state_version: version + 1, state: { open: false, res: [{ pts: 85, left: 250 }] } });
    expect(g.repo.saveState.mock.lastCall?.[3]).toEqual(new Date(typedAt));
  });

  it('never makes the next move of a player who is further on stale', async () => {
    const g = await game();
    await g.answer('Brenmoor');
    await g.answer('Northfield');
    await g.next();
    await g.answer('Brenmoor');
    const version = g.row().state_version;
    await g.confirm(1, { fits: false });
    expect(await g.confirm(0)).toBe('done');
    expect(g.row()).toMatchObject({ state_version: version, state: { r: 1, open: true, res: [{ aid: 'j:brenmoor', pts: 85 }], ck: [{ st: 'yes', pts: 55 }, { st: 'no' }] } });
    expect(await g.answer('Northfield')).toMatchObject({ result: 'ok' });
  });

  it('raises the score of a finished run and keeps its finish time and its rank', async () => {
    const g = await game();
    await g.answer('Brenmoor');
    g.clock.t += 40_000;
    for (let n = 1; n < KICKS_PER_DAY; n += 1) { await g.next(); await g.answer('Northfield'); }
    const finished = g.row().completed_at;
    expect(g.row()).toMatchObject({ done: true, score: 30 * (KICKS_PER_DAY - 1) });
    g.clock.t += 5_000;
    await g.confirm(0);
    expect(g.row()).toMatchObject({ done: true, score: 30 * (KICKS_PER_DAY - 1) + 85, completed_at: finished });
    // Handed out twice (a server stopped in between): nothing more happens.
    const writes = g.repo.saveState.mock.calls.length;
    expect(await g.confirm(0)).toBe('done');
    expect(g.repo.saveState).toHaveBeenCalledTimes(writes);
  });

  it('waits while another answer of the same kick is with the judge', async () => {
    const g = await game();
    await g.answer('Brenmoor');
    void g.answer('slow').catch(() => undefined);
    await vi.waitFor(() => expect(g.row().state.jg).toBeDefined());
    expect(await g.confirm(0)).toBe('held');
    g.clock.t += 60_000;
    expect(await g.confirm(0)).toBe('done');
    expect(g.row().state.res).toMatchObject([{ pts: 85 }]);
  });

  it('is put in line before the run says it waits, and a verdict faster than that comes again', async () => {
    const g = await game();
    let early: string | undefined;
    g.lookUp.mockImplementationOnce(async () => { early = await g.confirm(0); return undefined; });
    await g.answer('Brenmoor');
    expect(early).toBe('held');
    expect(await g.confirm(0)).toBe('done');
    expect(g.row().state.res).toMatchObject([{ pts: 85 }]);
  });

  it('never leaves a player waiting for an answer that could not be put in line', async () => {
    const g = await game();
    g.lookUp.mockRejectedValueOnce(new Error('no database'));
    expect(await g.answer('Brenmoor')).toMatchObject({ result: 'unsure', state: { checks: [] } });
    expect(await g.answer('Brenmoor')).toMatchObject({ result: 'unsure', state: { checks: [{ status: 'waiting' }] } });
  });

  it('answers the same text typed again at once, without another check', async () => {
    const g = await game();
    for (let n = 0; n < 6; n += 1) expect(await g.answer(n % 2 ? 'BRENMOOR' : 'Brenmoor')).toMatchObject({ result: 'unsure', state: { checks: [{ text: 'Brenmoor' }] } });
    // Asked again only for a verdict that is stored by now, never with time for a model.
    expect((g.judge.mock.calls as unknown as Array<[unknown, unknown, string, { waitMs: number }]>).map((call) => call[3].waitMs > 0)).toEqual([true, false, false, false, false, false]);
    expect(g.lookUp).toHaveBeenCalledTimes(1);
    expect(await g.answer('Ostra')).toMatchObject({ state: { checks: [{ text: 'Brenmoor' }, { text: 'Ostra' }] } });
    // Wrong after all: the box is not blocked for it, the waiting answer gets its verdict by itself.
    g.judge.mockResolvedValueOnce({ fits: false } as never);
    expect(await g.answer('Brenmoor')).toMatchObject({ result: 'unsure', state: { lockedUntil: null, checks: [{ status: 'waiting' }, { status: 'waiting' }] } });
    // Right after all: with the time that was left when it was typed first.
    g.judge.mockResolvedValueOnce(right as never);
    g.clock.t += 8_000;
    expect(await g.answer('Brenmoor')).toMatchObject({ result: 'ok', state: { open: false, score: 85, checks: [{ status: 'yes', points: 85 }, { status: 'waiting' }] } });
    expect(g.row().state.res).toMatchObject([{ left: 250 }]);
  });

  it.each([['right', right, true], ['wrong', { fits: false as const }, false]])('keeps the rank of a last answer typed before midnight until its verdict: %s', async (_name, verdict, ranked) => {
    const g = await game();
    for (let n = 0; n < KICKS_PER_DAY - 1; n += 1) { await g.answer('Northfield'); await g.next(); }
    const midnight = Date.parse('2026-12-23T03:00:00Z');
    // As the database does: a ranked run takes nothing that happened after its day.
    const save = g.repo.saveState.getMockImplementation()!;
    g.repo.saveState.mockImplementation(async (tx, id, data, at) => ((g.row() as unknown as { ranked: boolean }).ranked && (at?.getTime() ?? g.clock.t) >= midnight ? null as never : save(tx, id, data, at)));
    // The last kick was opened and answered just before the day ended.
    const state = g.row().state;
    state.dl = midnight + 20_000;
    g.clock.t = midnight - 5_000;
    await g.answer('Brenmoor');
    // The page is opened again after midnight, while the clock still runs and after it ran out.
    for (const at of [midnight + 1_000, midnight + 40_000]) {
      g.clock.t = at;
      expect((await g.service.start(day, member)).state.ranked).toBe(true);
    }
    await g.confirm(KICKS_PER_DAY - 1, verdict);
    expect(g.repo.saveState.mock.lastCall?.[3]).toEqual(new Date(midnight - 5_000));
    expect((await g.service.start(day, member)).state).toMatchObject({ ranked, done: true, score: 30 * (KICKS_PER_DAY - 1) + (ranked ? 85 : 0) });
  });
});
