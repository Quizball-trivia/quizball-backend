import { describe, expect, it } from 'vitest';
import '../setup.js';

const { alarmsOf, gapsOf, hqMakesDays, makerHung, makerOutputSilent, makerStands, outputOf, seatWords, shortSince, skyQuestionsWanted, wantedDays, whyStopped } = await import('../../src/modules/harness/harness.output.js');
const { listUse } = await import('../../src/modules/harness/harness.lists.js');
const NO_LISTS = { games: [], unfinished: null, lacks: null };
const { gptWait, namedReturn, seatIsAlarm, seatsDown, seatView, standingQueues } = await import('../../src/modules/harness/harness.output.seats.js');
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

describe('when nothing comes out although it is wanted', () => {
  it('names the empty account and when it is back', () => {
    const empty = seat({ state: 'limit', worked_at: ago(100), refused_at: ago(99), last_error: 'You’ve hit your usage limit. … or try again at Mar 12th, 2099 10:02 PM.' });
    const view = seatView(empty, 4, now);
    expect(view).toMatchObject({ state: 'empty', since: ago(99).toISOString(), backAt: '2099-03-12T22:02:00.000Z', waiting: 4 });
    const down = new Map([...seatsDown([checker], [empty], now)].map(([a]) => [a, seatWords([view])]));
    const out = outputOf(line(), down, now);
    expect(out).toMatchObject({ state: 'stopped', why: 'AI account Moon is empty until 13 Mar 02:02' });
    const alarms = alarmsOf({ paused: false, outputs: [out], seats: [view], queues: [], lists: NO_LISTS }, [], now);
    expect(alarms.map((a) => [a.key.replace(/^(seat:)[0-9a-f]{8}$/, '$1#'), a.level])).toEqual([['output:moon-quiz', 'red'], ['seat:#', 'red']]);
    expect(alarms[1]!.text).toBe('AI account Moon is empty since 6 Mar 13:00. Back 13 Mar 02:02. 4 jobs wait.');
    // What leaves HQ names no account.
    expect(alarms.map((a) => a.plain)).toEqual(['Moon Quiz: nothing new since 6 Mar 12:00. Its GPT account is empty until 13 Mar 02:02', 'One GPT account is empty since 6 Mar 13:00. Back 13 Mar 02:02. 4 jobs wait.']);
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
    const queue = (agent: string) => ({ agent, name: agent, waiting: 3, since: ago(40).toISOString(), why: '', plain: '' });
    const board = { seats: [refused, other], queues: [queue('fact-checker'), queue('localizer')] };
    const said = say([login], board);
    expect(said.map((a) => a.key.replace(/^(seat:).*/, '$1#'))).toEqual(['gpt-gone', 'seat:#', 'queue:localizer']);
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
    const queues = [{ agent: 'fact-checker', name: 'Fact Checker', waiting: 3, since: ago(40).toISOString(), why: '', plain: '' }];
    const said = alarmsOf({ paused: true, outputs: [own, outside, empty, forPerson], seats: [login], queues, lists }, [maker], now);
    expect(said.map((a) => a.key.replace(/^(seat:).*/, '$1#')).sort()).toEqual(['list:unfinished', 'maker:moon-lists', 'output:sky', 'paused', 'person:goals', 'seat:#', 'today:dawn']);
    expect(said.find((a) => a.key === 'maker:moon-lists')).toMatchObject({ text: expect.stringContaining('Zorb'), plain: 'Moon lists: no good run since 6 Mar 22:00. HQ shows why' });
    expect(alarmsOf({ paused: false, outputs: [own], seats: [], queues, lists: NO_LISTS }, [], now).map((a) => a.key)).toEqual(['output:moon-quiz', 'queue:fact-checker']);
  });
});

describe('too many stored days called wrong at once', () => {
  it('is one red alarm, under one key while the number moves, and none when it is over', () => {
    const say = (days: number | null) => alarmsOf({ paused: false, outputs: [], seats: [], queues: [], lists: NO_LISTS, tooManyWrong: days === null ? null : { days, most: 25, games: [{ label: 'Moon Quiz', days }] } }, [], now);
    expect(say(31)).toEqual([{ key: 'hurt-days', name: 'Stored days', level: 'red', text: expect.stringContaining('31 stored days are called wrong at once, more than 25 (Moon Quiz 31)'), plain: expect.stringContaining('A person has to look') }]);
    expect(say(44).map((a) => a.key)).toEqual(['hurt-days']);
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
  it('Sky Shot wants questions when its days and its unused questions together last less than three weeks', () => {
    expect(skyQuestionsWanted(13, 56)).toBeNull();
    expect(skyQuestionsWanted(13, 55)).toBe(56);
    expect(skyQuestionsWanted(26, 2)).toBeNull();
    expect(skyQuestionsWanted(20, 6)).toBe(7);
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
  it('is no alarm while no job waits for it', () => {
    const empty = seat({ state: 'limit', refused_at: ago(99) });
    expect([0, 1].map((n) => seatIsAlarm(seatView(empty, n, now), now))).toEqual([false, true]);
    // Nobody knows since when: the same rule.
    const unknown = seat({ state: 'limit', worked_at: null, refused_at: null });
    expect([0, 1].map((n) => seatIsAlarm(seatView(unknown, n, now), now))).toEqual([false, true]);
  });
  it('keeps quiet about a limit of a few hours, not about a week or a login', () => {
    const week = seatView(seat({ provider: 'claude', windows: { seven_day: { status: 'allowed_warning', utilization: 0.99, seen_at: ago(1).toISOString(), resets_at: ago(-50).toISOString() } } }), 2, now);
    expect([week.state, seatIsAlarm(week, now)]).toEqual(['empty', true]);
    const hours = seatView(seat({ provider: 'claude', windows: { five_hour: { status: 'rejected', seen_at: ago(1).toISOString(), resets_at: ago(-3).toISOString() } } }), 2, now);
    expect([hours.state, seatIsAlarm(hours, now)]).toEqual(['empty', false]);
    expect(seatIsAlarm(seatView(seat({ state: 'auth', refused_at: ago(2) }), 0, now), now)).toBe(true);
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

describe('a queue that finishes nothing although an account is free', () => {
  const gpt = seat({ id: 'gpt-1', provider: 'codex' }); const claude = seat({ id: 'cl-1', provider: 'claude' });
  type Q = Parameters<typeof standingQueues>[0][number];
  const agent = (q: Partial<Q>): Q => ({ slug: 'moon-writer', name: 'Moon Writer', status: 'active', provider: 'claude', alt_provider: null, alt_model: null, primary_account: 'cl-1', fallback_accounts: [], queued: 3, oldest: ago(5), said: null, running: 0, done: ago(3), ...q });
  const codex = (q: Partial<Q> = {}) => agent({ slug: 'refusal-reader-codex', name: 'Refusal Reader (Codex)', provider: 'codex', primary_account: 'gpt-1', queued: 0, oldest: null, done: ago(2.5), ...q });
  const second = (q: Partial<Q> = {}) => agent({ slug: 'refusal-reader-claude', name: 'Refusal Reader (Claude)', queued: 17, oldest: ago(20), done: ago(6), said: 'waiting for an account: gpt-1: a codex account; cl-1: its share of the week is used (61% of 58%)', ...q });
  const say = (agents: Q[], seats = [gpt, claude]) => standingQueues(agents, seats, now, 2 * 3_600_000).map((q) => [q.name, q.waiting, q.why]);
  const own = "waiting for an account: gpt-1: would run on the writer's own model; cl-1: a claude account";

  it('says it when all that waits is for one without an account, and the other stands idle beside it', () => {
    expect(say([codex(), second()])).toEqual([['Refused answers', 17, 'Nothing was read for 2 hours, they wait for a Claude account']]);
    // As on 31 December: the first reader has some too that he may not read.
    expect(say([codex({ queued: 7, oldest: ago(19), said: own }), second()])).toEqual([['Refused answers', 24, 'Nothing was read for 2 hours, they wait for a Claude account']]);
    expect(standingQueues([second(), codex()], [gpt, claude], now, 2 * 3_600_000)[0]).toMatchObject({ agent: 'refusal-reader-codex', of: ['refusal-reader-codex', 'refusal-reader-claude'], since: ago(20) });
  });

  it('says nothing of that while the other gets on, or has no account either', () => {
    expect(say([codex({ done: ago(1) }), second()])).toEqual([]);
    expect(say([codex({ running: 1 }), second()])).toEqual([]);
    expect(say([codex(), second({ done: ago(1) })])).toEqual([]);
    expect(say([codex(), second()], [seat({ id: 'gpt-1', state: 'limit' }), claude])).toEqual([]);
    expect(say([codex(), second()], [seat({ id: 'gpt-1', blocked_until: ago(-3) }), claude])).toEqual([]);
  });

  it('says it of one reader that stands still, however well the other gets on', () => {
    const still = codex({ queued: 12, oldest: ago(6), done: ago(8) });
    const says = ['Refused answers', 12, 'GPT has read nothing for 6 hours, although its account is free'];
    for (const other of [second({ done: ago(0.2) }), second({ running: 2 }), second({ queued: 0, oldest: null, done: ago(1) }), second()]) expect(say([still, other])).toEqual([says]);
    expect(standingQueues([still, second({ running: 1 })], [gpt, claude], now, 2 * 3_600_000)[0]).toMatchObject({ agent: 'refusal-reader-codex', of: ['refusal-reader-codex'], since: ago(6) });
    expect(say([codex({ running: 1 }), second({ said: null })])).toEqual([['Refused answers', 17, 'Claude has read nothing for 6 hours, although its account is free']]);
    // Without room, not yet two hours, or at work: no.
    for (const q of [{ oldest: ago(1) }, { done: ago(1) }, { running: 1 }]) expect(say([codex({ queued: 12, oldest: ago(6), done: ago(8), ...q }), second({ done: ago(0.2) })])).toEqual([]);
    expect(say([still, second({ done: ago(0.2) })], [seat({ id: 'gpt-1', state: 'limit' }), claude])).toEqual([]);
  });

  it('says both in one line when both stand still', () => {
    expect(say([codex({ queued: 12, oldest: ago(6), done: ago(8) }), second({ said: null })])).toEqual([['Refused answers', 29, 'GPT has read nothing for 6 hours, although its account is free. Claude has read nothing for 6 hours, although its account is free']]);
  });

  it('says it of any agent, but not of work that keeps its turn or has only just come', () => {
    expect(say([agent({})])).toEqual([['Moon Writer', 3, 'Nothing was finished for 3 hours, although an account is free']]);
    expect(say([agent({ said: "waiting for an account: cl-1: of the writer's own make" })])).toEqual([['Moon Writer', 3, 'Nothing was finished for 3 hours, the free account may not take them, and they have no other']]);
    for (const q of [{ said: 'waiting for an account (busy): cl-1: busy (2 running)' }, { said: 'waiting for an account: cl-1: reserved for Tato (80% of 70% non-Tato cap)' }, { oldest: ago(1) }, { queued: 0 }, { status: 'paused' }]) expect(say([agent(q)])).toEqual([]);
    // It never finished one: counted from its oldest work.
    expect(say([agent({ done: null })])[0]![2]).toContain('for 5 hours');
  });
});
