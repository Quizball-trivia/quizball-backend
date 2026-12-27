import { describe, expect, it } from 'vitest';
import '../setup.js';

const { alarmsOf, makerStands, outputOf, seatWords, shortSince, wantedDays, whyStopped } = await import('../../src/modules/harness/harness.output.js');
const { listUse } = await import('../../src/modules/harness/harness.lists.js');
const NO_LISTS = { games: [], unfinished: null };
const { namedReturn, seatIsAlarm, seatsDown, seatView } = await import('../../src/modules/harness/harness.output.seats.js');
type Evidence = Parameters<typeof outputOf>[0];
type Seat = Parameters<typeof seatView>[0];

const now = new Date('2099-03-10T12:00:00Z');
const ago = (hours: number) => new Date(now.getTime() - hours * 3_600_000);
const none = new Map<string, string>();
const line = (e: Partial<Evidence> = {}): Evidence => ({
  key: 'moon-quiz', name: 'Moon Quiz', unit: ['question', 'questions'], on: true, quietHours: 36, lastAt: ago(100), have: null, want: null, wantedSince: ago(100),
  waiting: 0, waitingSince: null, turnedDown: 0, jobsDone: 0, jobsFailed: 0, agents: ['fact-checker'], says: '', ...e,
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
    expect(alarms.map((a) => [a.key, a.level])).toEqual([['output:moon-quiz', 'red'], ['seat:moon-1', 'red']]);
    expect(alarms[1]!.text).toBe('AI account Moon is empty since 6 Mar 13:00. Back 13 Mar 02:02. 4 jobs wait.');
  });

  it('says so when everything made was turned down', () => {
    expect(outputOf(line({ turnedDown: 41, jobsDone: 160 }), none, now)).toMatchObject({ state: 'stopped', why: '41 were made and turned down, none passed' });
  });

  it('does not believe a job that says it worked and brought nothing', () => {
    expect(outputOf(line({ jobsDone: 7 }), none, now)).toMatchObject({ state: 'stopped', why: '7 jobs ended well, but nothing came out' });
    expect(whyStopped(line({ says: 'No new question is ready' }), none)).toBe('No new question is ready');
    expect(whyStopped(line({ jobsFailed: 3, jobsDone: 1 }), none)).toBe('3 jobs failed');
    expect(whyStopped(line(), none)).toBe('Nothing works on it');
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
  it('says one thing while HQ is paused', () => {
    const out = outputOf(line(), none, now);
    expect(alarmsOf({ paused: true, outputs: [out], seats: [], queues: [], lists: NO_LISTS }, [], now).map((a) => a.key)).toEqual(['paused']);
  });
});

describe('days ahead', () => {
  it('wants what the policy says, never past the end of the calendar', () => {
    expect(wantedDays('pistas', { calendarEnds: null }, 30, '2099-03-10')).toBe(30);
    expect(wantedDays('pistas', { calendarEnds: null }, undefined, '2099-03-10')).toBe(21);
    expect(wantedDays('pistas', { calendarEnds: '2099-03-14' }, 30, '2099-03-10')).toBe(4);
  });
  it('knows since when a day is missing', () => {
    expect(shortSince(30, 30, '2099-03-10')).toBeNull();
    expect(shortSince(29, 30, '2099-03-10')?.toISOString()).toBe('2099-03-10T03:00:00.000Z');
    expect(shortSince(27, 30, '2099-03-10')?.toISOString()).toBe('2099-03-08T03:00:00.000Z');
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
  it('keeps quiet about a limit of a few hours, not about a week or a login', () => {
    const week = seatView(seat({ provider: 'claude', windows: { seven_day: { status: 'allowed_warning', utilization: 0.99, seen_at: ago(1).toISOString(), resets_at: ago(-50).toISOString() } } }), 0, now);
    expect([week.state, seatIsAlarm(week, now)]).toEqual(['empty', true]);
    const hours = seatView(seat({ provider: 'claude', windows: { five_hour: { status: 'rejected', seen_at: ago(1).toISOString(), resets_at: ago(-3).toISOString() } } }), 0, now);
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
  const maker = { id: 'moon-lists', host: 'facts' as const, isOn: true, state: 'failed' as const, every: 1_440, startedAt: null, finishedAt: null, lastOkAt: ago(20).toISOString(), switchedAt: null, runs: [] };
  it('one bad night is not an alarm, two are', () => {
    expect(makerStands(maker, now)).toBeNull();
    expect(makerStands({ ...maker, lastOkAt: ago(50).toISOString() }, now)).toEqual(ago(50));
    expect(makerStands({ ...maker, lastOkAt: ago(50).toISOString(), state: 'late' }, now)).toEqual(ago(50));
    // "Nothing to add" is a good run too, and neither a switched off one nor Squad Spin's lists are missed.
    expect(makerStands({ ...maker, lastOkAt: ago(50).toISOString(), runs: [{ at: ago(4).toISOString(), result: 'nothing', says: '' }] }, now)).toBeNull();
    expect(makerStands({ ...maker, lastOkAt: ago(50).toISOString(), isOn: false }, now)).toBeNull();
    expect(makerStands({ ...maker, id: 'squad-spin-lists-prod', lastOkAt: ago(50).toISOString() }, now)).toBeNull();
  });
});

describe('which list of names a game uses', () => {
  const at = (iso: string) => new Date(iso);
  const newest = [{ key: 'name-chain', kind: 'player' as const, id: 'moon-2', since: at('2027-03-01T10:00:00Z') }];
  const made = (list: string, last: string, place: 'day' | 'room' = 'day', n = 3) => ({ key: 'name-chain', kind: 'player' as const, place, list, n, last: at(last) });
  const say = (rows: ReturnType<typeof made>[]) => alarmsOf({ paused: false, outputs: [], seats: [], queues: [], lists: { games: listUse(rows, newest), unfinished: null } }, [], at('2027-03-06T10:00:00Z'));

  it('leaves days alone that were stored before the newest list, and rooms', () => {
    const rows = [made('moon-1', '2027-02-27T03:00:00Z'), made('moon-1', '2027-03-05T03:00:00Z', 'room', 40), made('moon-2', '2027-03-05T03:00:00Z')];
    expect(listUse(rows, newest)).toEqual([{ key: 'name-chain', name: 'Name Chain', kind: 'player', newest: 'moon-2', days: 3, rooms: 40, wrong: false }]);
    expect(say(rows)).toEqual([]);
  });

  it('is red when a new day was made with an old one, but not for a job that ran while the list went in', () => {
    expect(say([made('moon-1', '2027-03-02T09:00:00Z')])).toEqual([]);
    expect(say([made('moon-1', '2027-03-05T03:00:00Z')])).toMatchObject([{ key: 'list:name-chain:player', level: 'red' }]);
  });

  it('says once that a list was loaded without all its names', () => {
    const board = { paused: false, outputs: [], seats: [], queues: [], lists: { games: [], unfinished: { id: 'moon-3', at: '2027-03-05T03:00:00Z' } } };
    expect(alarmsOf(board, [], at('2027-03-05T20:00:00Z'))).toEqual([]);
    expect(alarmsOf(board, [], at('2027-03-06T10:00:00Z')).map((a) => a.key)).toEqual(['list:unfinished']);
  });
});
