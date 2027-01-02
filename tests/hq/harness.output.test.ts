import { describe, expect, it } from 'vitest';
import '../setup.js';

const { alarmsOf, gapsOf, holesToSay, hqMakesDays, makerHung, makerOutputSilent, makerStands, outputOf, roundAlarms, seatWords, shortSince, skyQuestionsWanted, wantedDays, whyStopped } = await import('../../src/modules/harness/harness.output.js');
const { listUse } = await import('../../src/modules/harness/harness.lists.js');
const NO_LISTS = { games: [], unfinished: null, lacks: null };
const { haltedLines, roomAt, steady, stuckLines } = await import('../../src/modules/harness/harness.output.lines.js');
const { gptWait, namedReturn, seatIsAlarm, seatsDown, seatView } = await import('../../src/modules/harness/harness.output.seats.js');
type Evidence = Parameters<typeof outputOf>[0];
type Seat = Parameters<typeof seatView>[0];

const now = new Date('2099-03-10T12:00:00Z');
const ago = (hours: number) => new Date(now.getTime() - hours * 3_600_000);
const none = new Map<string, { text: string; plain: string }>();
const line = (e: Partial<Evidence> = {}): Evidence => ({
  key: 'moon-quiz', name: 'Moon Quiz', unit: ['question', 'questions'], on: true, quietHours: 36, lastAt: ago(100), have: null, want: null, wantedSince: ago(100),
  waiting: 0, waitingSince: null, turnedDown: 0, jobsDone: 0, jobsFailed: 0, agents: ['fact-checker'], byHq: true, says: '', ...e,
});
const seat = (s: Partial<Seat> = {}): Seat => ({
  id: 'moon-1', provider: 'codex', label: 'Moon', status: 'active', reserved_for_people: false, soft_pct: 90, state: 'ok', blocked_until: null, windows: {}, last_error: null, worked_at: ago(1), refused_at: null, ...s,
});
const checker = { slug: 'fact-checker', name: 'Fact Checker', status: 'active', provider: 'codex', alt_provider: null, alt_model: null, primary_account: 'moon-1', fallback_accounts: [], queued: 4, oldest: ago(30) };

describe('the rounds that start the work', () => {
  const round = (at: number, broken: Array<[string, number]> = []) => ({ at: ago(at), broken: new Map(broken.map(([what, h]) => [what, ago(h)])) });
  it('are said when they do not end any more, and when one step fails for an hour', () => {
    const up = ago(30);
    expect(roundAlarms([null, null], up, now)).toEqual([]);
    expect(roundAlarms([round(1.4), round(0.1, [['Goals did not move on', 0.9]])], up, now)).toEqual([]);
    // Nobody was there to make a round before this server began: a release, or a night without servers, is no red.
    expect(roundAlarms([round(50), round(50)], ago(1.4), now)).toEqual([]);
    expect(roundAlarms([round(50), round(50)], ago(1.6), now)).toMatchObject([{ key: 'rounds' }]);
    expect(roundAlarms([round(1.6), round(0.1)], up, now)).toMatchObject([{ key: 'rounds', level: 'red', text: expect.stringContaining('no new work since 10 Mar 14:24') }]);
    expect(roundAlarms([round(0.2, [['Quality Reader not started', 5], ['Repeats not counted', 0.2]]), round(0.1)], up, now)).toMatchObject([{ key: 'round-steps', level: 'orange', text: expect.stringMatching(/since 10 Mar 11:00: Quality Reader not started\. /) }]);
  });
});

describe('a day missing between two others', () => {
  it('is said at once when it is near, and a day later when it is far: HQ took a good day from there and makes a new one', () => {
    const today = '2099-03-10', seen = new Map([['2099-03-20', ago(23)], ['2099-03-21', ago(25)]]);
    expect(holesToSay(['2099-03-12', '2099-03-16', '2099-03-17', '2099-03-20', '2099-03-21'], seen, today, now)).toEqual(['2099-03-12', '2099-03-16', '2099-03-21']);
  });
});

describe('when nothing comes out although it is wanted', () => {
  it('names the empty account and when it is back', () => {
    const empty = seat({ state: 'limit', worked_at: ago(100), refused_at: ago(99), last_error: 'You’ve hit your usage limit. … or try again at Mar 12th, 2099 10:02 PM.' });
    const view = seatView(empty, 4, now);
    expect(view).toMatchObject({ state: 'empty', since: ago(99).toISOString(), backAt: '2099-03-12T22:02:00.000Z', waiting: 4 });
    const down = new Map([...seatsDown([checker], [empty], now)].map(([a]) => [a, seatWords([view])]));
    const out = outputOf(line(), down, now);
    expect(out).toMatchObject({ state: 'stopped', why: 'AI account Moon is empty until 13 Mar 02:02' });
    const alarms = alarmsOf({ paused: false, outputs: [out], seats: [view], queues: [], lists: NO_LISTS }, [], now);
    // Said once, with the accounts.
    expect(alarms.map((a) => [a.key, a.level])).toEqual([['accounts', 'red']]);
    expect(alarms[0]!.text).toBe('AI accounts are used up, or have used their share of the week. Moon Quiz has got nothing new since 6 Mar 12:00. AI account Moon is empty until 13 Mar 02:02.');
    // What leaves HQ names no account.
    expect(alarms.map((a) => a.plain)).toEqual(['AI accounts are used up, or have used their share of the week. Moon Quiz has got nothing new since 6 Mar 12:00. Its GPT account is empty until 13 Mar 02:02.']);
    expect(JSON.stringify(alarms.map(({ key, plain }) => [key, plain]))).not.toMatch(/moon-1|account Moon/);
  });

  it('says so when everything made was turned down', () => {
    expect(outputOf(line({ turnedDown: 41, jobsDone: 160 }), none, now)).toMatchObject({ state: 'stopped', why: '41 were made and turned down, none passed' });
  });

  it('does not believe a job that says it worked and brought nothing', () => {
    expect(outputOf(line({ jobsDone: 7 }), none, now)).toMatchObject({ state: 'stopped', why: '7 jobs ended well, but nothing came out' });
    expect(whyStopped(line({ says: 'No new question is ready' }), none)).toEqual({ text: 'No new question is ready', plain: 'HQ shows why' });
    expect(whyStopped(line({ jobsFailed: 3, jobsDone: 1 }), none).text).toBe('3 jobs failed');
    expect(whyStopped(line(), none).text).toBe('Nothing works on it');
    expect(whyStopped(line({ waiting: 7 }), none).text).toBe('7 questions wait, and nothing works on them');
  });

  it('says that the writer is at work when he is, and what he says when he is not', () => {
    expect(whyStopped(line({ atWork: true, waiting: 7 }), none).text).toBe('Its writer is at work: 7 questions on the way, none finished yet');
    expect(whyStopped(line({ atWork: true }), none).text).toBe('Its writer is at work, but nothing is finished yet');
    expect(whyStopped(line({ atWork: true, waiting: 7, says: 'It stopped with an error' }), none).text).toBe('It stopped with an error');
  });
});

describe('new questions while GPT is away, and something else is wrong too', () => {
  it('says the stopped worker, the used runs and the failures beside it, and the accounts once', () => {
    const gone = gptWait({ alone: 14, waiting: 3, oldest: ago(7), seats: [{ id: 'moon-1', label: 'Moon', status: 'active', reserved_for_people: false, state: 'auth', read_at: ago(0.2).toISOString() }] } as never, now);
    const said = (cause: string, key = 'new-questions') => alarmsOf({ paused: false, outputs: [], seats: [], lists: NO_LISTS, queues: [{ agent: key, name: 'New questions', waiting: 3, since: ago(3).toISOString(), why: 'x', plain: 'x', cause, backAt: null, kinds: ['fact_check'] } as never] }, [], now, gone).map((a) => a.key).sort();
    for (const cause of ['worker', 'limit', 'fails', 'stands', 'turn', 'nobody']) expect(said(cause), cause).toEqual(['gpt-gone', 'queue:new-questions']);
    for (const cause of ['accounts', 'login']) expect(said(cause), cause).toEqual(['gpt-gone']);
  });
});

describe('new questions while GPT is away', () => {
  type Waits = Parameters<typeof gptWait>[0];
  const gpt = (s: Partial<Waits['seats'][number]> = {}) => ({ id: 'moon-1', label: 'Moon', status: 'active', reserved_for_people: false, state: 'ok', read_at: ago(0.2).toISOString(), ...s });
  const waits = (seats: Waits['seats'], over: Partial<Waits> = {}) => gptWait({ alone: 14, waiting: 0, oldest: ago(7), seats, ...over }, now);
  const login = gpt({ state: 'auth' });
  const say = (seats: Waits['seats'], board: Partial<Parameters<typeof alarmsOf>[0]> = {}, over: Partial<Waits> = {}) =>
    alarmsOf({ paused: false, outputs: [], seats: [], queues: [], lists: NO_LISTS, ...board }, [], now, waits(seats, over));

  it('are one alarm in plain words: how many, since when, and what to do', () => {
    expect(say([login])).toEqual([{ key: 'gpt-gone', name: 'New questions', level: 'red',
      text: "GPT's account Moon has lost its login: 14 new questions were checked by Claude alone since 10 Mar 09:00. Somebody must log in again on the HQ server",
      plain: "GPT's account has lost its login: 14 new questions were checked by Claude alone since 10 Mar 09:00. Somebody must log in again on the HQ server" }]);
    const text = (seats: Waits['seats'], over?: Partial<Waits>) => say(seats, {}, over)[0]?.plain;
    expect(text([gpt({ status: 'disabled' })], { alone: 1 })).toBe("GPT's account is switched off: 1 new question was checked by Claude alone since 10 Mar 09:00. Switch it on again");
    // Claude has no room either.
    expect(text([login], { waiting: 2 })).toContain(': 14 new questions were checked by Claude alone and 2 new questions wait for the fact check since 10 Mar 09:00.');
    expect(text([login], { alone: 0, waiting: 1 })).toContain(': 1 new question waits for the fact check since');
    expect(text([gpt({ reserved_for_people: true })])).toContain('is switched off');
    for (const read_at of [null, ago(3).toISOString()]) expect(text([gpt({ read_at })])).toContain('does not say how much of it is used');
    expect(text([])).toContain('is missing');
    expect(text([gpt({ status: 'disabled' }), { ...login, id: 'moon-2' }])).toContain('has lost its login');
  });
  it('are none while GPT works, also when its week is used up, and for the first six hours', () => {
    expect(waits([gpt()])).toBeNull();
    expect(waits([gpt({ state: 'limit' })])).toBeNull();
    expect(waits([login, gpt({ id: 'moon-2' })])).toBeNull();
    expect(waits([login], { oldest: ago(5.9) })).toBeNull();
    expect(waits([login], { alone: 0, oldest: null })).toBeNull();
  });
  it('take the place of what the account and the agent would say, and of nothing else', () => {
    const refused = seatView(seat({ state: 'auth', refused_at: ago(9) }), 3, now);
    const other = seatView(seat({ id: 'sun-1', label: 'Sun', provider: 'claude', state: 'auth', refused_at: ago(9) }), 3, now);
    const queue = (agent: string, cause: 'accounts' | 'stands', kinds: string[]) => ({ agent, name: agent, waiting: 3, since: ago(40).toISOString(), why: '', plain: '', cause, backAt: null, kinds });
    const board = { seats: [refused, other], queues: [queue('new-questions', 'accounts', ['fact_check']), queue('goals', 'stands', ['goal_draw'])] };
    const said = say([login], board);
    expect(said.map((a) => a.key.replace(/^(seat:).*/, '$1#'))).toEqual(['gpt-gone', 'seat:#', 'queue:goals']);
    expect(said[1]!.name).toBe('Sun');
    expect(say([login], { ...board, paused: true }).map((a) => a.name)).toEqual(['Moon', 'Sun', 'HQ']);
  });
});

describe('when it is quiet for a good reason', () => {
  it('stays silent: full, switched off, wanted only since a moment ago, or one came lately', () => {
    expect(outputOf(line({ wantedSince: null }), none, now).state).toBe('full');
    expect(outputOf(line({ on: false }), none, now).state).toBe('off');
    expect(outputOf(line({ lastAt: ago(900), wantedSince: ago(5) }), none, now).state).toBe('ok');
    expect(outputOf(line({ lastAt: ago(2) }), none, now).state).toBe('ok');
  });
  it('knows the difference between a stop and a queue in front of a person', () => {
    const out = outputOf(line({ unit: ['goal', 'goals'], forPerson: { n: 5, since: ago(80) } }), none, now);
    expect(out).toMatchObject({ state: 'person', why: '5 goals wait for a person' });
    expect(alarmsOf({ paused: false, outputs: [out], seats: [], queues: [], lists: NO_LISTS }, [], now)[0]).toMatchObject({ key: 'person:moon-quiz', level: 'orange' });
    expect(outputOf(line({ forPerson: { n: 5, since: ago(80) }, lastAt: ago(3) }), none, now).state).toBe('ok');
  });
  it('says that a login does not work also when it never did', () => {
    const view = seatView(seat({ state: 'auth', worked_at: null, refused_at: null }), 0, now);
    expect(alarmsOf({ paused: false, outputs: [], seats: [view], queues: [], lists: NO_LISTS }, [], now).map((a) => a.text)).toEqual(['AI account Moon is refused: somebody must log in again.']);
  });
  it('a paused HQ hides what it stopped itself, and nothing else', () => {
    const own = outputOf(line(), none, now);
    const forPerson = outputOf(line({ key: 'goals', name: 'Goals', unit: ['goal', 'goals'], forPerson: { n: 2, since: ago(80) } }), none, now);
    const outside = outputOf(line({ key: 'sky', name: 'Sky', byHq: false }), none, now);
    const empty = outputOf(line({ key: 'dawn', name: 'Dawn' }), none, now, { today: true, holes: [] });
    const login = seatView(seat({ state: 'auth', refused_at: ago(9) }), 0, now);
    const lists = { games: [], unfinished: { id: 'moon-3', at: ago(50).toISOString() }, lacks: null };
    const maker = { id: 'moon-lists', name: 'Moon lists', host: 'facts', isOn: true, live: false, state: 'failed', every: 1_440, startedAt: null, finishedAt: null, lastOkAt: ago(90).toISOString(), switchedAt: null, runs: [], says: 'could not log in as Zorb' } as never;
    const queues = [{ agent: 'new-questions', name: 'New questions', waiting: 3, since: ago(40).toISOString(), why: '', plain: '', cause: 'stands' as const, backAt: null, kinds: ['plan'] }];
    const said = alarmsOf({ paused: true, outputs: [own, outside, empty, forPerson], seats: [login], queues, lists }, [maker], now);
    expect(said.map((a) => a.key.replace(/^(seat:).*/, '$1#')).sort()).toEqual(['list:unfinished', 'maker:moon-lists', 'output:sky', 'paused', 'person:goals', 'seat:#', 'today:dawn']);
    expect(said.find((a) => a.key === 'maker:moon-lists')).toMatchObject({ text: expect.stringContaining('Zorb'), plain: 'Moon lists: no good run since 6 Mar 22:00. HQ shows why' });
    expect(alarmsOf({ paused: false, outputs: [own], seats: [], queues, lists: NO_LISTS }, [], now).map((a) => a.key)).toEqual(['output:moon-quiz', 'queue:new-questions']);
  });
});

describe('too many stored days called wrong at once', () => {
  it('is one red alarm, under one key while the number moves, and none when it is over', () => {
    const say = (days: number | null) => alarmsOf({ paused: false, outputs: [], seats: [], queues: [], lists: NO_LISTS, tooManyWrong: days === null ? null : { days, most: 25, games: [{ label: 'Moon Quiz', days }] } }, [], now);
    expect(say(31)).toEqual([{ key: 'hurt-days', name: 'Stored days', level: 'red', text: expect.stringContaining('31 stored days are called wrong at once, more than 25 (Moon Quiz 31)'), plain: expect.stringContaining('A person has to look') }]);
    expect(say(44).map((a) => a.key)).toEqual(['hurt-days']);
    const stopped = alarmsOf({ paused: false, outputs: [], seats: [], queues: [], lists: NO_LISTS, factStops: [{ game: 'moon', label: 'Moon Quiz', why: 'Moon Quiz: 3 of 8 stored days are called wrong, more than a quarter' }] }, [], now);
    expect(stopped).toMatchObject([{ key: 'hurt-days:moon', level: 'red', text: expect.stringContaining('3 of 8') }]);
    expect(say(null)).toEqual([]);
  });
});

describe('a game nobody set an aim for', () => {
  it('shows when the last one came and is never an alarm', () => {
    const out = outputOf(line({ noAim: true, wantedSince: null, lastAt: ago(900) }), none, now);
    expect(out).toMatchObject({ state: 'seen', lastAt: ago(900).toISOString() });
    expect(alarmsOf({ paused: false, outputs: [out], seats: [], queues: [], lists: NO_LISTS }, [], now)).toEqual([]);
  });
});

describe('a day that is not there', () => {
  const game = { lastAllowed: '9999-12-31' };
  const at = (gaps: ReturnType<typeof gapsOf>, e: Partial<Evidence> = {}) => outputOf(line({ lastAt: ago(1), wantedSince: null, ...e }), none, now, gaps);
  const say = (out: ReturnType<typeof at>) => alarmsOf({ paused: false, outputs: [out], seats: [], queues: [], lists: NO_LISTS }, [], now).map((a) => [a.key, a.level]);
  it('is red at once when it is today, whatever came in for later days', () => {
    const gaps = gapsOf(['2099-03-11', '2099-03-12'], '2099-03-10', false, game);
    expect(gaps).toEqual({ today: true, holes: [] });
    expect(at(gaps).state).toBe('missing');
    expect(say(at(gaps))).toEqual([['today:moon-quiz', 'red']]);
    // Also when nothing is wanted ahead, and when HQ makes no days for it.
    expect(say(at(gaps, { want: 0, have: 0 }))).toHaveLength(1);
    expect(say(at(gaps, { on: false }))).toHaveLength(1);
  });
  it('is red at once when later days are there', () => {
    const gaps = gapsOf(['2099-03-10', '2099-03-11', '2099-03-14'], '2099-03-10', true, game);
    expect(gaps).toEqual({ today: false, holes: ['2099-03-12', '2099-03-13'] });
    expect(at(gaps).why).toBe('2 coming days have no round although later ones do, the first on 12 Mar');
    expect(say(at(gaps))).toEqual([['hole:moon-quiz', 'red']]);
  });
  it('a board that is only reserved is no round for today, but no hole later', () => {
    expect(gapsOf(['2099-03-10', '2099-03-11', '2099-03-12'], '2099-03-10', false, game)).toEqual({ today: true, holes: [] });
  });
  it('is nothing before the first day of a game or after its last', () => {
    expect(gapsOf(['2099-03-20'], '2099-03-10', false, { ...game, startsOn: '2099-03-20' })).toEqual({ today: false, holes: [] });
    expect(gapsOf(['2099-03-01'], '2099-03-10', false, { lastAllowed: '2099-03-05' })).toEqual({ today: false, holes: [] });
    expect(gapsOf([], '2099-03-10', false, game)).toEqual({ today: true, holes: [] });
  });
});

describe('days ahead', () => {
  it('Sky Shot wants questions when it has too few for the days it should have stored', () => {
    expect(skyQuestionsWanted(29, 29, 0)).toBeNull();
    expect(skyQuestionsWanted(25, 29, 2)).toBe(28);
    expect(skyQuestionsWanted(25, 29, 28)).toBeNull();
    expect(skyQuestionsWanted(35, 29, 0)).toBeNull();
  });
  it('says that no questions come while there are weeks left, but not in red', () => {
    const sky = (calm: boolean) => outputOf(line({ key: 'sky', name: 'Sky', byHq: false, agents: [], quietHours: 25, lastAt: ago(26), wantedSince: ago(120), have: 2, want: 28, calm }), none, now);
    expect([true, false].map((c) => alarmsOf({ paused: false, outputs: [sky(c)], seats: [], queues: [], lists: NO_LISTS }, [], now).map((a) => [a.key, a.level]))).toEqual([[['output:sky', 'orange']], [['output:sky', 'red']]]);
  });
  it('wants what the policy says, never past the end of the calendar', () => {
    expect(wantedDays('pistas', { calendarEnds: null }, 30, '2099-03-10')).toBe(30);
    expect(wantedDays('pistas', { calendarEnds: null }, undefined, '2099-03-10')).toBe(21);
    expect(wantedDays('pistas', { calendarEnds: '2099-03-14' }, 30, '2099-03-10')).toBe(4);
  });
  it('knows since when a day is missing', () => {
    expect(shortSince(30, 30, '2099-03-10')).toBeNull();
    expect(shortSince(29, 30, '2099-03-10')?.toISOString()).toBe('2099-03-10T03:00:00.000Z');
    expect(shortSince(27, 30, '2099-03-10')?.toISOString()).toBe('2099-03-08T03:00:00.000Z');
    // More days wanted since this morning: before that none was missing.
    expect(shortSince(1, 30, '2099-03-10', ago(2))).toEqual(ago(2));
    expect(shortSince(29, 30, '2099-03-10', ago(500))?.toISOString()).toBe('2099-03-10T03:00:00.000Z');
    expect(shortSince(30, 30, '2099-03-10', ago(2))).toBeNull();
  });
});

describe('AI accounts', () => {
  it('reads the time the maker names, with and without a date', () => {
    expect(namedReturn('… try again at Dec 1st, 2099 12:05 AM.', now)?.toISOString()).toBe('2099-12-01T00:05:00.000Z');
    expect(namedReturn('… try again at 3:45 PM.', now)?.toISOString()).toBe('2099-03-10T15:45:00.000Z');
    expect(namedReturn('… try again at 3:45 AM.', now)?.toISOString()).toBe('2099-03-11T03:45:00.000Z');
    expect(namedReturn('timeout', now)).toBeNull();
  });
  it('is as empty between two tries as during a block', () => {
    expect(seatView(seat({ state: 'limit', blocked_until: ago(1), refused_at: ago(9) }), 0, now)).toMatchObject({ state: 'empty', since: ago(9).toISOString() });
    expect(seatView(seat({ state: 'auth', refused_at: ago(2) }), 0, now)).toMatchObject({ state: 'refused', backAt: null });
    expect(seatView(seat({ refused_at: ago(0.5) }), 3, now)).toMatchObject({ state: 'ok', since: null, waiting: 0 });
  });
  it('is an alarm of its own only when somebody has to log in: one that is used up is said with what waits for it', () => {
    const empty = seat({ state: 'limit', refused_at: ago(99) });
    expect([0, 1].map((n) => seatIsAlarm(seatView(empty, n, now), now))).toEqual([false, false]);
    const week = seatView(seat({ provider: 'claude', windows: { seven_day: { status: 'allowed_warning', utilization: 0.99, seen_at: ago(1).toISOString(), resets_at: ago(-50).toISOString() } } }), 2, now);
    expect([week.state, seatIsAlarm(week, now)]).toEqual(['empty', false]);
    expect([0.5, 2].map((h) => seatIsAlarm(seatView(seat({ state: 'auth', refused_at: ago(h) }), 0, now), now))).toEqual([false, true]);
  });
  it('an agent with a stand-in of the other maker is not stuck', () => {
    const empty = seat({ state: 'limit', refused_at: ago(9) });
    const other = seat({ id: 'sun-1', provider: 'claude' });
    expect(seatsDown([{ ...checker, fallback_accounts: ['sun-1'] }], [empty, other], now).size).toBe(1);
    expect(seatsDown([{ ...checker, fallback_accounts: ['sun-1'], alt_provider: 'claude', alt_model: 'claude-x' }], [empty, other], now).size).toBe(0);
  });
});

describe('makers outside HQ', () => {
  const maker = { id: 'moon-lists', host: 'facts' as const, isOn: true, state: 'failed' as const, every: 1_440, startedAt: null, finishedAt: null, lastOkAt: ago(20).toISOString(), firstRunAt: ago(900).toISOString(), switchedAt: null, runs: [] };
  it('one bad night is not an alarm, two are', () => {
    expect(makerStands(maker, now)).toBeNull();
    expect(makerStands({ ...maker, lastOkAt: ago(50).toISOString() }, now)).toEqual(ago(50));
    expect(makerStands({ ...maker, lastOkAt: ago(50).toISOString(), state: 'late' }, now)).toEqual(ago(50));
    // "Nothing to add" is a good run too, and neither a switched off one nor Squad Spin's lists are missed.
    expect(makerStands({ ...maker, lastOkAt: ago(50).toISOString(), runs: [{ at: ago(4).toISOString(), result: 'nothing', says: '' }] }, now)).toBeNull();
    expect(makerStands({ ...maker, lastOkAt: ago(50).toISOString(), isOn: false }, now)).toBeNull();
    expect(makerStands({ ...maker, id: 'squad-spin-lists-prod', lastOkAt: ago(50).toISOString() }, now)).toBeNull();
  });
  it('a new one that never went well gets the same time, from its first bad run', () => {
    // It tries every half hour: the last 26 runs do not reach back to the first.
    const bad = (first: number, every = 1_440) => ({ ...maker, every, lastOkAt: null, firstRunAt: ago(first).toISOString(), runs: Array.from({ length: 26 }, (_, i) => ({ at: ago(Math.min(first, i / 2)).toISOString(), result: 'failed' as const, says: '' })) });
    expect(makerStands(bad(0.2), now)).toBeNull();
    expect(makerStands(bad(47), now)).toBeNull();
    expect(makerStands(bad(49), now)).toEqual(ago(49));
    // Once a month: two of its rounds are longer than its runs are kept.
    expect(makerStands(bad(44 * 24, 31 * 1_440), now)).toBeNull();
    expect(makerStands(bad(46 * 24, 31 * 1_440), now)).toEqual(ago(46 * 24));
    expect(makerStands({ ...maker, lastOkAt: null, firstRunAt: null }, now)).toBeNull();
  });
});

describe('which list of names a game uses', () => {
  const at = (iso: string) => new Date(iso);
  const newest = [{ key: 'name-chain', kind: 'player' as const, id: 'moon-2', since: at('2027-03-01T10:00:00Z') }];
  const made = (list: string, last: string, place: 'day' | 'room' = 'day', n = 3) => ({ key: 'name-chain', kind: 'player' as const, place, list, n, last: at(last) });
  const say = (rows: ReturnType<typeof made>[]) => alarmsOf({ paused: false, outputs: [], seats: [], queues: [], lists: { games: listUse(rows, newest), unfinished: null, lacks: null } }, [], at('2027-03-06T10:00:00Z'));

  it('leaves days alone that were stored before the newest list, and rooms', () => {
    const rows = [made('moon-1', '2027-02-27T03:00:00Z'), made('moon-1', '2027-03-05T03:00:00Z', 'room', 40), made('moon-2', '2027-03-05T03:00:00Z')];
    expect(listUse(rows, newest)).toEqual([{ key: 'name-chain', name: 'Name Chain', kind: 'player', newest: 'moon-2', days: 3, rooms: 40, wrong: false, byHand: false }]);
    expect(say(rows)).toEqual([]);
  });

  it('is red when a new day was made with an old one, but not for a job that ran while the list went in', () => {
    expect(say([made('moon-1', '2027-03-02T09:00:00Z')])).toEqual([]);
    expect(say([made('moon-1', '2027-03-05T03:00:00Z')])).toMatchObject([{ key: 'list:name-chain:player', level: 'red' }]);
  });

  it('says once that a list was loaded without all its names', () => {
    const board = { paused: false, outputs: [], seats: [], queues: [], lists: { games: [], unfinished: { id: 'moon-3', at: '2027-03-05T03:00:00Z' }, lacks: null } };
    expect(alarmsOf(board, [], at('2027-03-05T20:00:00Z'))).toEqual([]);
    expect(alarmsOf(board, [], at('2027-03-06T10:00:00Z')).map((a) => a.key)).toEqual(['list:unfinished']);
  });

  it('is red at once when not one list has all its names', () => {
    const say2 = (list: string | null) => alarmsOf({ paused: false, outputs: [], seats: [], queues: [], lists: { games: [], unfinished: { id: 'moon-3', at: '2027-03-06T09:00:00Z' }, lacks: { list, games: ['Name Chain'] } } }, [], at('2027-03-06T10:00:00Z'));
    expect(say2('moon-1')).toMatchObject([{ key: 'list:lacks', level: 'red', text: expect.stringContaining('New days stay on moon-1 (Name Chain)') }]);
    expect(say2(null)).toMatchObject([{ key: 'list:lacks', level: 'red', text: expect.stringContaining('no new days come (Name Chain)') }]);
  });

  it.each(['tenable', 'darts501'])('%s is moved by a person: an older list is told, not an alarm', (key) => {
    const rows = [{ ...made('moon-1', '2027-03-05T03:00:00Z'), key }];
    expect(listUse(rows, [{ ...newest[0]!, key }])).toMatchObject([{ wrong: false, byHand: true }]);
  });
});

describe('hung makers, silent data jobs, and bank repeat alarms', () => {
  const baseMaker = {
    id: 'auction-keeper-prod',
    name: 'Auction keeper',
    host: 'facts' as const,
    on: 'facts' as const,
    games: 'Auction',
    when: 'Daily',
    what: '',
    why: '',
    writes: '',
    live: true,
    ai: null,
    control: 'switch' as const,
    every: 1440,
    offFor: '',
    canRun: true,
    isOn: true,
    connected: true,
    state: 'ok' as const,
    seenAt: now.toISOString(),
    startedAt: ago(1).toISOString(),
    finishedAt: ago(1).toISOString(),
    lastOkAt: ago(1).toISOString(),
    firstRunAt: ago(200).toISOString(),
    switchedAt: null,
    says: '',
    runs: [],
    askedAt: null,
  };

  it('flags makers stuck in open runs past their hang window, including after 6h when state flips to failed', () => {
    expect(makerHung({ ...baseMaker, state: 'running', startedAt: ago(1.5).toISOString(), finishedAt: ago(3).toISOString() }, now)).toBeNull();
    expect(makerHung({ ...baseMaker, state: 'running', startedAt: ago(2.5).toISOString(), finishedAt: ago(5).toISOString() }, now)).toEqual(ago(2.5));
    // Finished runs are never hung, even in failed state
    expect(makerHung({ ...baseMaker, state: 'failed', startedAt: ago(8).toISOString(), finishedAt: ago(7.5).toISOString() }, now)).toBeNull();
    // Stale open run after 6h (when makerStateOf flips running -> failed) STILL triggers makerHung (no 6h-36h gap)
    expect(makerHung({ ...baseMaker, state: 'failed', startedAt: ago(8).toISOString(), finishedAt: ago(20).toISOString() }, now)).toEqual(ago(8));
    // Heavy football DB rebuild gets 4h grace
    expect(makerHung({ ...baseMaker, id: 'football-copy', state: 'running', startedAt: ago(3).toISOString(), finishedAt: ago(10).toISOString() }, now)).toBeNull();
    expect(makerHung({ ...baseMaker, id: 'football-copy', state: 'running', startedAt: ago(4.5).toISOString(), finishedAt: ago(10).toISOString() }, now)).toEqual(ago(4.5));
    // The weekly test of the judges takes two hours and three quarters.
    expect(makerHung({ ...baseMaker, id: 'judge-test', state: 'running', startedAt: ago(3).toISOString(), finishedAt: ago(170).toISOString() }, now)).toBeNull();
    const alarms = alarmsOf({ paused: false, outputs: [], seats: [], queues: [], lists: NO_LISTS }, [{ ...baseMaker, state: 'running', startedAt: ago(3).toISOString(), finishedAt: ago(10).toISOString() }], now);
    expect(alarms).toMatchObject([{ key: 'maker-hung:auction-keeper-prod', level: 'red', text: expect.stringContaining('possible hang') }]);
  });

  it('flags tracked production data jobs with no useful ok output past their limit, respecting Georgia transfer windows without Jan 1 / Jun 1 false alarms', () => {
    expect(makerOutputSilent({ ...baseMaker, lastOkAt: ago(48).toISOString() }, now)).toBeNull();
    expect(makerOutputSilent({ ...baseMaker, lastOkAt: ago(80).toISOString() }, now)).toEqual({ since: ago(80), maxDays: 3 });
    // Transfer watcher is quiet outside transfer windows
    const march = new Date('2099-03-10T12:00:00Z');
    expect(makerOutputSilent({ ...baseMaker, id: 'transfer-watcher', lastOkAt: ago(240).toISOString() }, march)).toBeNull();
    // On Jan 2 (only 2 days into window), off-season silence since Sep must NOT trigger a false alarm
    const jan2 = new Date('2099-01-02T12:00:00Z');
    expect(makerOutputSilent({ ...baseMaker, id: 'transfer-watcher', lastOkAt: '2098-09-25T12:00:00Z' }, jan2)).toBeNull();
    // On Jan 10 (9 days into window) with no ok run since window start, alarm fires cleanly
    const jan10 = new Date('2099-01-10T12:00:00Z');
    expect(makerOutputSilent({ ...baseMaker, id: 'transfer-watcher', lastOkAt: '2098-09-25T12:00:00Z' }, jan10)).toEqual({
      since: new Date('2098-12-31T20:00:00.000Z'), // Jan 1 00:00 Georgia time (UTC+4)
      maxDays: 7,
    });
    // Mid-window silence > 7d fires from lastOkAt
    const jan20 = new Date('2099-01-20T12:00:00Z');
    const oldJan = new Date(jan20.getTime() - 9 * 24 * 3_600_000).toISOString();
    expect(makerOutputSilent({ ...baseMaker, id: 'transfer-watcher', lastOkAt: oldJan }, jan20)).toEqual({ since: new Date(oldJan), maxDays: 7 });

    const alarms = alarmsOf({ paused: false, outputs: [], seats: [], queues: [], lists: NO_LISTS }, [{ ...baseMaker, lastOkAt: ago(80).toISOString() }], now);
    expect(alarms).toMatchObject([{ key: 'maker-quiet:auction-keeper-prod', level: 'red', text: expect.stringContaining('no useful output') }]);
  });

  it('emits orange or red alarm when bank repeat rate exceeds threshold', () => {
    const low = { windowDays: 7, checked: 50, likelyRepeats: 1, ratePct: 2, topPairs: [] };
    const med = { windowDays: 7, checked: 50, likelyRepeats: 4, ratePct: 8, topPairs: [] };
    const high = { windowDays: 7, checked: 50, likelyRepeats: 10, ratePct: 20, topPairs: [] };
    const tiny = { windowDays: 7, checked: 5, likelyRepeats: 2, ratePct: 40, topPairs: [] };
    expect(alarmsOf({ paused: false, outputs: [], seats: [], queues: [], lists: NO_LISTS, repeats: low }, [], now)).toEqual([]);
    expect(alarmsOf({ paused: false, outputs: [], seats: [], queues: [], lists: NO_LISTS, repeats: tiny }, [], now)).toEqual([]);
    expect(alarmsOf({ paused: false, outputs: [], seats: [], queues: [], lists: NO_LISTS, repeats: med }, [], now)).toMatchObject([{ key: 'repeats:bank', level: 'orange' }]);
    expect(alarmsOf({ paused: false, outputs: [], seats: [], queues: [], lists: NO_LISTS, repeats: high }, [], now)).toMatchObject([{ key: 'repeats:bank', level: 'red' }]);
  });

  it('emits low-stock alarms for online room pools including Darts 501 difficulty-tier exhaustion', () => {
    const pools = [
      { game: 'football_race', name: 'Horserace rooms', enabled: 10, want: 30, lastAt: ago(100).toISOString() },
      { game: 'conexiones', name: 'Connections rooms', enabled: 70, want: 100, lastAt: ago(100).toISOString() },
      // Aggregate enabled >= 80, but hard tier is 0 -> must still raise red alarm!
      { game: 'darts501', name: 'Darts 501 rooms', enabled: 90, want: 80, lastAt: ago(100).toISOString(), tiers: { easy: 50, medium: 40, hard: 0 }, tierWant: 15 },
      { game: 'tenable', name: 'Top 10 rooms', enabled: 203, want: 150, lastAt: ago(100).toISOString() },
    ];
    const alarms = alarmsOf({ paused: false, outputs: [], seats: [], queues: [], lists: NO_LISTS, roomPools: pools }, [], now);
    expect(alarms).toMatchObject([
      { key: 'pool:football_race', level: 'red', text: 'Horserace rooms: only 10 ready in pool (want at least 30)' },
      { key: 'pool:darts501', level: 'red', text: 'Darts 501 rooms: 90 total ready, but missing difficulty balance (low tiers: hard 0/15)' },
      { key: 'pool:conexiones', level: 'orange', text: 'Connections rooms: only 70 ready in pool (want at least 100)' },
    ]);
  });

  it('emits Football Treble stale-club alarm when footballers on sale changed club (orange 1-2, red 3+)', () => {
    const move = (i: number) => ({
      id: `p-${i}`,
      name: `Vento ${i}`,
      league: 'ENG',
      club: `Mossford ${i}`,
      nowClub: `Velmar ${i}`,
      day: '2099-01-12',
      why: `joined Velmar ${i} on 2099-01-12`,
    });
    expect(alarmsOf({ paused: false, outputs: [], seats: [], queues: [], lists: NO_LISTS, trebleStale: { listId: 'roster-2099-01-01', moved: [] } }, [], now)).toEqual([]);
    // Unplaced club names give a quiet orange "could not check: ..." line (never red, never "changed club")
    expect(alarmsOf({
      paused: false, outputs: [], seats: [], queues: [], lists: NO_LISTS,
      trebleStale: { listId: 'roster-2099-01-01', moved: [], unplaced: [{ id: 'ENG-0', name: 'Vento 1', league: 'ENG', club: 'Short Moss', otherClub: 'Mossford City', why: 'could not check' }] },
    }, [], now)).toEqual([
      expect.objectContaining({ key: 'treble-unplaced-clubs', name: 'Football Treble', level: 'orange', text: 'Football Treble: could not check: Vento 1 (Short Moss / Mossford City)' }),
    ]);
    const two = alarmsOf({ paused: false, outputs: [], seats: [], queues: [], lists: NO_LISTS, trebleStale: { listId: 'roster-2099-01-01', moved: [move(1), move(2)] } }, [], now);
    expect(two).toMatchObject([{ key: 'treble-stale-men', name: 'Football Treble', level: 'orange', text: expect.stringContaining('2 footballers on sale changed club') }]);
    const four = alarmsOf({ paused: false, outputs: [], seats: [], queues: [], lists: NO_LISTS, trebleStale: { listId: 'roster-2099-01-01', moved: [move(1), move(2), move(3), move(4)] } }, [], now);
    expect(four).toMatchObject([{ key: 'treble-stale-men', name: 'Football Treble', level: 'red', text: expect.stringContaining('4 footballers on sale changed club') }]);
    expect(four[0]!.text).toContain('and 1 more');
  });

  it('emits Missing XI and Pass Chain stock and 12-language alarms from dailyPools', () => {
    const dailyPools = [
      { key: 'missing-xi' as const, name: 'Missing XI', unit: ['squad', 'squads'] as [string, string], live: 6, want: 30, lastAt: null, lacks: [{ item: 'sq-1', languages: ['ka', 'tr'] }] },
      { key: 'pass-chain' as const, name: 'Pass Chain', unit: ['puzzle', 'puzzles'] as [string, string], live: 25, want: 30, lastAt: null, lacks: [] },
    ];
    const alarms = alarmsOf({ paused: false, outputs: [], seats: [], queues: [], lists: NO_LISTS, dailyPools }, [], now);
    expect(alarms).toMatchObject([
      { key: 'pool:missing-xi', level: 'red', text: expect.stringContaining('only 6 squads ready in pool') },
      { key: 'language:missing-xi', level: 'orange', text: expect.stringContaining('1 squad without Georgian, Turkish') },
      { key: 'pool:pass-chain', level: 'orange', text: expect.stringContaining('only 25 puzzles ready in pool') },
    ]);
  });
});

describe('a game that deals its own day', () => {
  it('counts as made by HQ only once the switch is on; every other game until it is switched off', () => {
    expect([undefined, false, true].map((v) => hqMakesDays('card-detective', v))).toEqual([false, false, true]);
    expect([undefined, false, true].map((v) => hqMakesDays('pistas', v))).toEqual([true, false, true]);
  });
});

describe('work that waits and does not get done', () => {
  type K = Parameters<typeof stuckLines>[0][number];
  const reset = ago(-60).toISOString();
  const seats = [
    seat({ id: 'gpt-1', provider: 'codex', windows: { seven_day: { resets_at: reset } } }),
    seat({ id: 'cl-1', provider: 'claude', windows: { seven_day: { resets_at: reset }, five_hour: { resets_at: ago(-2).toISOString() } } }),
  ];
  const kind = (k: Partial<K> = {}): K => ({ kind: 'refusal_read', waiting: 3, oldest: ago(5), words: null, plain: k.words ? null : k.oldest ?? ago(5), done: ago(3), running: 0, failed: 0, agents: ['moon-reader'], groups: [{ word: k.words?.[0] ?? null, n: k.waiting ?? 3, since: (k.oldest ?? ago(5)).toISOString() }], ...k });
  const machine = (m: Partial<Parameters<typeof stuckLines>[1]> = {}) => ({ places: 5, limit: 100_000, claimed: 40, atWork: 0.4, lastRun: ago(0.2), seen: ago(0.1), started: null, settingsAt: ago(100), held: 0, heldSince: null, doneKinds: [], ...m });
  const lines = (kinds: K[], m = machine(), rows = seats) => stuckLines(kinds, m, rows, now);

  it('of two alike gives the reason of the older, also when a third that only waits its turn is the oldest of the line', () => {
    const three = [
      kind({ kind: 'fact_check', oldest: ago(30), done: ago(30), words: ['waiting for an account (busy): gpt-1: busy (1/1)'] }),
      kind({ kind: 'locale_check', oldest: ago(2), done: ago(40) }), kind({ kind: 'localize', oldest: ago(5), done: ago(40) }),
    ];
    for (const order of [three, [three[0]!, three[2]!, three[1]!], [...three].reverse()]) {
      expect(lines(order)).toMatchObject([{ key: 'new-questions', cause: 'stands', since: ago(30), why: expect.stringContaining('for 5 hours') }]);
    }
  });
  const put = (...parts: string[]) => [`waiting for an account: ${parts.join('; ')}`];
  const [gptUsed, claudeUsed] = ['gpt-1: its share of the week is used (75% of 74%)', 'cl-1: its share of the week is used (61% of 58%)'];
  const view = (l: ReturnType<typeof lines>[number]) => ({ agent: l.key, name: l.name, waiting: l.waiting, since: l.since.toISOString(), why: l.why, plain: l.why, cause: l.cause, backAt: l.backAt?.toISOString() ?? null, kinds: l.kinds });
  const alarms = (found: ReturnType<typeof lines>, over: object = {}) => alarmsOf({ paused: false, outputs: [], seats: [], queues: found.map(view), lists: NO_LISTS, ...over }, [], now);

  const red = (k: Partial<K> = {}, m: Partial<Parameters<typeof stuckLines>[1]> = {}, down: string[] = [], rows = seats) =>
    haltedLines([kind({ waiting: 58, ...k })], machine(m), rows, now, new Set(down), (at) => at.toISOString().slice(11, 16));

  it('is red: 58 jobs waited five hours, nothing of them ended well, places are free', () => {
    expect(red()).toEqual([{ name: 'Refused answers', waiting: 58, since: ago(5), why: '5 of 5 places are free. Start the worker again on the HQ server' }]);
    const said = (queues: ReturnType<typeof lines>) => alarms(queues, { halted: red() }).map((a) => [a.key, a.level]);
    expect(said(lines([kind()]))).toEqual([['queue:nothing', 'red']]);
    expect(said(lines([kind()], machine({ seen: ago(0.6), lastRun: ago(0.6) })))).toEqual([['queue:all', 'red']]);
    expect(red({ groups: [{ word: null, n: 58, since: ago(0.9).toISOString() }] })).toEqual([]);
  });

  it('says that all places are held, and that the worker hangs when one is held for over an hour', () => {
    expect(red({}, { held: 5, heldSince: ago(0.5) })[0]!.why).toBe('All 5 places are held, the oldest since 11:30');
    expect(red({}, { held: 2, heldSince: ago(3) })[0]!.why).toBe('The worker hangs: it holds a job since 09:00, 2 of 5 places are held. Start it again on the HQ server');
  });

  it('is red when the accounts are only busy', () => {
    expect(red({ words: put('cl-1: busy (4 running)') })).toMatchObject([{ waiting: 58 }]);
  });

  it('is not red when something of the same maker ended well in the hour, also of another of its kinds', () => {
    expect(red({ kind: 'plan' }, { doneKinds: ['fact_check'] })).toEqual([]);
    expect(red({}, { doneKinds: ['plan'] })).toHaveLength(1);
  });

  it('is not red while all accounts are at their limit: their own alarm says it', () => {
    expect(red({ words: put(claudeUsed) })).toEqual([]);
    expect(red({}, {}, ['moon-reader'])).toEqual([]);
  });

  it('is not red when the runs of the day are used', () => {
    expect(red({}, { claimed: 100, limit: 100 })).toEqual([]);
  });

  it('is not red in the first hour after a worker start, however long the work has waited', () => {
    expect(red({}, { started: ago(0.9) })).toEqual([]);
    expect(red({}, { started: ago(1.1) })).toHaveLength(1);
  });

  it('is not red in the first hour after HQ was paused, and says nothing while it is', () => {
    expect(red({}, { settingsAt: ago(0.9) })).toEqual([]);
    expect(alarms([], { halted: red(), paused: true }).map((a) => a.key)).not.toContain('queue:nothing');
  });

  it('is a line without a colour while GPT holds work back on purpose, and orange after a day', () => {
    const held = (hours: number) => red({ words: put(gptUsed), groups: [{ word: put(gptUsed)[0]!, n: 3, since: ago(hours).toISOString() }] });
    expect(held(3)).toEqual([{ name: 'Refused answers', waiting: 3, since: ago(3), why: 'It waits for GPT’s week', paced: true }]);
    const said = (hours: number) => alarms(lines([kind({ oldest: ago(hours), words: put(gptUsed) })]), { halted: held(hours) }).map((a) => [a.key, a.level]);
    expect(said(3)).toEqual([]);
    expect(said(25)).toEqual([['gpt-waits', 'orange']]);
  });

  it('is said after an hour in which nothing of its kind was done, not before', () => {
    expect(lines([kind()])).toMatchObject([{ key: 'refused-answers', name: 'Refused answers', waiting: 3, since: ago(5), cause: 'stands' }]);
    expect(lines([kind({ done: ago(1.01), oldest: ago(1.01) })])).toHaveLength(1);
    for (const k of [{ done: ago(0.9) }, { oldest: ago(0.9) }, { running: 1 }]) expect(lines([kind(k)]), JSON.stringify(k)).toEqual([]);
    // It never did one: counted from its oldest work.
    expect(lines([kind({ done: null })])[0]!.why).toContain('for 5 hours');
    expect(lines([])).toEqual([]);
  });

  it('on a day the accounts are used up is one alarm for everything, with when each goes on', () => {
    const found = lines([
      kind({ kind: 'quality_read', waiting: 1, oldest: ago(30), done: ago(29), words: put(gptUsed) }), kind({ kind: 'day_judge', waiting: 5, oldest: ago(9), done: ago(10), words: put(claudeUsed, 'gpt-1: a codex account') }),
      kind({ words: put(claudeUsed) }), kind({ kind: 'plan', waiting: 12, words: put('cl-1: five_hour limit reached') }), kind({ kind: 'make', waiting: 2, words: put('cl-1: five_hour limit reached') }),
      kind({ kind: 'types_judge', words: put(claudeUsed) }), kind({ kind: 'transfer_news', words: put(gptUsed) }), kind({ kind: 'round_plan', words: put(gptUsed) }), kind({ kind: 'doubt_check', words: put(claudeUsed) }),
    ]);
    expect(new Set(found.map((l) => l.cause))).toEqual(new Set(['accounts']));
    const said = alarms(found, { seats: [seatView(seat({ state: 'limit', refused_at: ago(30) }), 9, now), seatView(seat({ id: 'sun-1', state: 'limit', refused_at: ago(30) }), 9, now)] });
    expect(said.map((a) => [a.key, a.level])).toEqual([['accounts', 'orange']]);
    expect(said[0]!.text).toContain('8 kinds of work wait: Quality Reader (1 job since 9 Mar 10:00), Day Judge (5 jobs since 10 Mar 07:00, again about 10 Mar 21:52), Refused answers');
    expect(said[0]!.text).toContain('New questions (14 jobs since 10 Mar 11:00');
    expect(said[0]!.text).toContain('The first goes on by itself about 10 Mar 18:00.');
    // The key is the same whoever waits, so it is said once.
    expect(alarms(found.slice(3))[0]!.key).toBe('accounts');
    expect(said[0]!.plain).not.toMatch(/gpt-1|cl-1|Moon/);
  });

  it('is red, and still one, when a game gets nothing new because of it', () => {
    const empty = seatView(seat({ state: 'limit', refused_at: ago(90) }), 4, now);
    const stopped = outputOf(line(), new Map([['fact-checker', seatWords([empty])]]), now);
    expect(stopped.noAccount).toBe(true);
    const said = alarms(lines([kind({ words: put(claudeUsed) })]), { outputs: [stopped] });
    expect(said.map((a) => [a.key, a.level])).toEqual([['accounts', 'red']]);
    expect(said[0]!.text).toContain('Moon Quiz has got nothing new since 6 Mar 12:00. AI account Moon is empty.');
    expect(said[0]!.plain).toContain('Its GPT account is empty.');
    // A login does not come back by itself: that is its own alarm, and what stands still through it says so.
    const refused = outputOf(line(), new Map([['fact-checker', seatWords([seatView(seat({ state: 'auth', refused_at: ago(90) }), 4, now)])]]), now);
    expect(alarms([], { outputs: [refused] }).map((a) => a.key)).toEqual(['output:moon-quiz']);
  });

  it('knows when an account has room again', () => {
    const at = (part: string, over: object = {}) => roomAt(`cl-1: ${part}`, { ...seats[1]!, ...over }, now)?.toISOString();
    expect(at(`blocked until ${ago(-7).toISOString()}`)).toBe(ago(-7).toISOString());
    expect(at('five_hour limit reached')).toBe(ago(-2).toISOString());
    expect(at('seven_day window at 93%')).toBe(reset);
    expect(at('reserved for Tato (80% of 70% non-Tato cap)')).toBe(reset);
    // A hundredth of a week for each hundredth it is over.
    expect(at('its share of the week is used (61% of 58%)')).toBe(ago(-3.5 * 1.68).toISOString());
    // At the end of what it may use: Claude's opens for its last day, GPT's with the new week.
    expect(at('its share of the week is used (85% of 85%)')).toBe(ago(-36).toISOString());
    expect(at('its share of the week is used (85% of 85%)', { provider: 'codex' })).toBe(reset);
    expect(at('its share of the week is used (95% of 40%)')).toBe(ago(-36).toISOString());
    expect(roomAt('gone-1: its share of the week is used (61% of 58%)', undefined, now)).toBeNull();
    expect(at(`blocked until ${ago(1).toISOString()}`)).toBeUndefined();
  });

  it('takes "no reading" for an account nobody knows the room of, not for one that may not', () => {
    expect(lines([kind({ words: ['waiting for an account: no reading'] })])).toMatchObject([{ cause: 'accounts', backAt: null }]);
  });

  it('says what fails before what waits its turn, also under one name and while all are busy', () => {
    const busy = machine({ atWork: 4.6 });
    const failing = kind({ kind: 'localize', oldest: ago(2), done: ago(5), failed: 3 });
    expect(lines([failing], busy)).toMatchObject([{ key: 'new-questions', cause: 'fails', why: expect.stringContaining('3 jobs failed') }]);
    const both = [kind({ kind: 'make', oldest: ago(9), done: ago(9) }), failing];
    for (const kinds of [both, [...both].reverse()]) {
      const [line, more] = lines(kinds, busy);
      expect(more).toBeUndefined();
      expect(line).toMatchObject({ key: 'new-questions', cause: 'fails', waiting: 6, since: ago(9) });
      expect(steady([line!], new Map(), false, now).shown).toHaveLength(1);
    }
    // One that failed among others that get done is no stop.
    expect(lines([{ ...failing, done: ago(0.2) }], busy)).toEqual([]);
  });

  it('says once that the accounts are empty, also when one has room for a moment in between', () => {
    const empty = lines([kind({ words: put(claudeUsed) })]);
    /** What is noted at each look, minutes after the first; and whether the alarm stands. */
    const story = (looks: ReadonlyArray<readonly [minute: number, full: boolean]>) => {
      let kept = new Map<string, Date>();
      return looks.map(([minute, full]) => {
        const at = new Date(now.getTime() + minute * 60_000);
        const s = steady(full ? empty : [], kept, false, at);
        kept = new Map(s.keys.map((k) => [k, kept.get(k) ?? at]));
        return full ? 'empty' : s.eased ? 'eased' : 'over';
      });
    };
    expect(story([[0, true], [10, false], [50, false], [60, true], [70, false], [125, false], [135, false], [140, false]])).toEqual(['empty', 'eased', 'eased', 'empty', 'eased', 'eased', 'over', 'over']);
    expect(story([[0, false]])).toEqual(['over']);
    const eased = alarmsOf({ paused: false, outputs: [], seats: [], queues: [], lists: NO_LISTS, accountsEased: ago(0.5).toISOString() }, [], now);
    expect(eased).toMatchObject([{ key: 'accounts', level: 'orange', text: expect.stringContaining('have room again since 10 Mar 15:30') }]);
  });

  it('is silent while more urgent work goes first, and said when that lasts', () => {
    const busy = machine({ atWork: 4.6 });
    // As on the nights of 27 to 30 December: all at work, and the readers wait for two or three hours.
    const behind = lines([kind(), kind({ kind: 'content_check', oldest: ago(2.6), done: ago(9) }), kind({ kind: 'goal_draw', words: ['waiting for an account (busy): cl-1: busy (2 running)'], done: ago(3) })], busy);
    expect(behind.map((l) => l.cause)).toEqual(['turn', 'turn', 'turn']);
    // Counted from when it is their turn: the hours an account was empty before are not the queue's.
    const shown = (hours: number) => steady(behind, new Map(behind.map((l) => [`turn ${l.key}`, ago(hours)])), false, now).shown.length;
    expect([steady(behind, new Map(), false, now).shown.length, shown(3.9), shown(4.1)]).toEqual([0, 0, 3]);
    expect(lines([kind({ done: ago(4.5) })], busy)).toMatchObject([{ cause: 'turn', why: expect.stringContaining('more urgent work goes first') }]);
    // Some were put off for an account, the others nobody has asked for yet: it is the queue.
    expect(lines([kind({ words: put(claudeUsed), plain: ago(4) })], busy)).toMatchObject([{ cause: 'turn' }]);
    expect(lines([kind({ words: put(claudeUsed), plain: ago(0.5) })], busy)).toMatchObject([{ cause: 'accounts' }]);
  });

  it('is said for itself when nothing explains it, when nobody may take it, and when it fails', () => {
    expect(alarms(lines([kind()]))).toMatchObject([{ key: 'queue:refused-answers', level: 'orange', text: 'Refused answers: 3 jobs wait, the oldest since 10 Mar 11:00. Nothing was done for 3 hours, although nothing keeps it. If it stays so, start the worker again on the HQ server' }]);
    expect(lines([kind({ words: put("cl-1: of the writer's own make", 'gpt-1: a codex account') })])).toMatchObject([{ cause: 'nobody', why: expect.stringContaining('another account in HQ') }]);
    expect(lines([kind({ words: put('cl-1: MOON_TOKEN is not set on this worker') })])).toMatchObject([{ cause: 'nobody' }]);
    expect(lines([kind({ failed: 4 })])).toMatchObject([{ cause: 'fails', why: expect.stringContaining('4 jobs failed in the last hour') }]);
    expect(lines([kind({ kind: 'moon_count' })])[0]).toMatchObject({ key: 'moon_count', name: 'Moon count' });
    // A login: its account's own alarm says it.
    const login = lines([kind({ words: put('cl-1: blocked until 2099-03-20T00:00:00Z') })], machine(), [seat({ id: 'cl-1', provider: 'claude', state: 'auth' })]);
    expect(login).toMatchObject([{ cause: 'login' }]);
    expect(alarms(login)).toEqual([]);
  });

  it('says of one job that it waits for more than a day although the others get done', () => {
    expect(lines([kind({ oldest: ago(25), done: ago(0.1), words: put(gptUsed) })])).toMatchObject([{ cause: 'accounts' }]);
    expect(lines([kind({ oldest: ago(25), done: ago(0.1) })])[0]!.why).toMatch(/^Others of its kind get done, the oldest does not/);
    expect(lines([kind({ oldest: ago(23), done: ago(0.1) })])).toEqual([]);
  });

  it('is one alarm when nothing at all is done: the worker is gone, the runs of the day are used, or it starts nothing', () => {
    const all = [kind(), kind({ kind: 'plan' }), kind({ kind: 'day_judge' })];
    expect(alarms(lines(all, machine({ seen: ago(0.6), lastRun: ago(0.6) })))).toMatchObject([{ key: 'queue:all', level: 'red', text: expect.stringContaining('9 jobs wait') }]);
    expect(lines(all, machine({ seen: ago(0.6), lastRun: ago(0.6) }))[0]!.why).toBe('The worker has not been heard of for half an hour. Start it again on the HQ server');
    expect(lines(all, machine({ seen: ago(0.4), lastRun: ago(0.6) })).map((l) => l.key)).toEqual(['refused-answers', 'new-questions', 'day-judge']);
    expect(lines(all, machine({ claimed: 100, limit: 100 }))).toMatchObject([{ key: 'all', cause: 'limit', why: expect.stringContaining('all 100 runs of today and go on at 00:00') }]);
    expect(lines(all, machine({ lastRun: ago(1.2) }))).toMatchObject([{ key: 'all', cause: 'stands', why: expect.stringContaining('No agent has started a job for an hour') }]);
    // It starts nothing because no account takes anything: that is the accounts.
    expect(lines(all.map((k) => ({ ...k, words: put(claudeUsed), plain: null })), machine({ lastRun: ago(9) })).map((l) => l.cause)).toEqual(['accounts', 'accounts', 'accounts']);
    // Nothing has waited for long: nobody needs the worker yet.
    expect(lines([kind({ oldest: ago(0.2) })], machine({ seen: ago(3), lastRun: ago(3) }))).toEqual([]);
  });
});
