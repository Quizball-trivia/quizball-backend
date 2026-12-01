import { describe, expect, it } from 'vitest';
import '../setup.js';

const { windows, traction, periodStart, daysBefore, reportView, reportPriority, REPORT_AGENTS } = await import('../../src/modules/harness/harness.reports.js');
const { createReportBodySchema, comedianReactionBodySchema, EDITABLE_POLICIES } = await import('../../src/modules/harness/harness.schemas.js');
const { recordingOf, setParts, setView } = await import('../../src/modules/harness/harness.comedian.js');

// Oldest first, ending today (27 Nov): the last row is the unfinished day.
const series = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    date: new Date(Date.UTC(2026, 10, 27 - (n - 1 - i))).toISOString().slice(0, 10),
    newUsers: i >= n - 8 ? 20 : 10,
    activePlayers: i >= n - 8 ? 300 : 200,
    matches: i >= n - 8 ? 150 : 100,
  }));
const analytics = (n = 90) =>
  ({
    generatedAt: '2026-11-27T06:00:00Z', days: n, series: series(n),
    actives: { dau: 213, wau: 10616, mau: 40934 }, totals: { registeredUsers: 25167 },
    modes: [{ mode: 'ranked', matches: 9000, share: 0.4 }, { mode: 'daily', matches: 6000, share: 0.27 }],
    modesByDay: [], modeLabels: { ranked: 'Kickoff', daily: 'Daily games' },
    countries: Array.from({ length: 12 }, (_, i) => ({ country: `C${i}`, players: 1000 - i, registered: 500 - i })),
    countriesTotalPlayers: 11000, countriesTotalRegistered: 5000,
    // Oldest first, as the source hands them over: 16 weekly cohorts ending with the week of 23 Nov.
    retention: Array.from({ length: 16 }, (_, i) => ({ cohortStart: new Date(Date.UTC(2026, 10, 23 - 7 * (15 - i))).toISOString().slice(0, 10), size: 2000, d1: 0.14, d7: i < 13 ? 0.16 : null, d30: null })),
  }) as never;
const games = {
  generatedAt: '2026-11-27T06:00:00Z',
  games: [
    { key: 'ranked', name: 'Kickoff', group: 'match', what: '', state: 'on', route: null, preview: null, stats: { started: null, finished: null, played: { now: 9450, before: 10800 } } },
    { key: 'pistas', name: 'Football Clues', group: 'daily', what: '', state: 'on', route: null, preview: null, stats: { started: { now: 956, before: 1103 }, finished: { now: 278, before: 295 }, played: null } },
    { key: 'old', name: 'Road to Goal', group: 'solo', what: '', state: 'retired', route: null, preview: null, stats: { started: null, finished: null, played: { now: 0, before: 3 } } },
  ],
} as never;

describe('reports', () => {
  it('compares two windows of whole days and leaves today out', () => {
    const w = windows(series(90), 7)!;
    expect(w.now).toEqual({ from: '2026-11-20', to: '2026-11-26', newPlayers: 140, gamesPlayed: 1050, averagePlayersPerDay: 300 });
    expect(w.before).toEqual({ from: '2026-11-13', to: '2026-11-19', newPlayers: 70, gamesPlayed: 700, averagePlayersPerDay: 200 });
    expect(windows(series(90), 30)!.now.from).toBe('2026-10-28');
    // Not enough whole days for two windows: nothing, rather than a lopsided comparison.
    expect(windows(series(14), 7)).toBeNull();
    expect(windows(series(15), 7)).not.toBeNull();
  });

  it('hands an agent only numbers that exist, cut to what fits', () => {
    const t = traction(analytics());
    expect(t).toMatchObject({ registeredPlayers: 25167, activeLast7Days: 10616, activeLast30Days: 40934 });
    expect(t.topCountries).toHaveLength(8);
    expect(t.retentionByJoinWeek).toHaveLength(8);
    // The newest eight weeks, newest first: not the oldest eight.
    expect(t.retentionByJoinWeek[0]).toEqual({ joinedWeekOf: '2026-11-23', players: 2000, nextDay: 0.14, week2: null, month2: null });
    expect(t.retentionByJoinWeek.at(-1)!.joinedWeekOf).toBe('2026-10-05');
  });

  it('gives each agent its department, its schedule and its input', () => {
    expect(REPORT_AGENTS.map((a) => [a.slug, a.department, a.every])).toEqual([
      ['growth-analyst', 'marketing', 'week'],
      ['game-scout', 'games', 'week'],
      ['investor-update-writer', 'investors', 'month'],
      ['investor-scout', 'investors', 'month'],
      ['comedian', 'home', 'day'],
    ]);
    const comedian = { stageName: 'ავთო', ownersNotes: 'Do not name anyone on the team.', voice: 'Tells it as a story, slowly.', playerFeedback: { countsByKind: [{ kind: 'bug', last7Days: 2, last30Days: 5 }], newest: [{ day: '2026-11-26', kind: 'bug', words: 'The timer froze.' }] }, updatesYesterday: [{ gameKey: 'no-such-game', title: 'Faster rematch', state: 'approved, merged into staging, not yet with players' as const }], earlierSets: [{ day: '2026-11-26', lines: ['ძველი ხუმრობა.'], laughed: 3, crickets: 1 }], agentsYesterday: { runs: 120, failed: 4, newQuestionsLive: 60, byAgent: [{ agent: 'Question Maker', runs: 80, failed: 3 }] } };
    const s = { today: '2026-11-27', profile: 'QuizBall is a football trivia game.', analytics: analytics(), games, openChanges: [{ game: 'Football Clues', title: 'More players should finish the day' }], comedian };
    const growth = REPORT_AGENTS[0]!.input(s) as Record<string, any>;
    expect(growth.company).toBe('QuizBall is a football trivia game.');
    expect(growth.daily).toHaveLength(30);
    expect(growth.daily.at(-1).date).toBe('2026-11-26');
    expect(growth.last7DaysAgainstThe7Before.now.newPlayers).toBe(140);
    // Only games players can play; a daily game by players, the others by games played.
    expect(growth.games).toEqual([
      { name: 'Kickoff', kind: 'match', played: { now: 9450, before: 10800 } },
      { name: 'Football Clues', kind: 'daily', playersStarted: { now: 956, before: 1103 }, playersFinished: { now: 278, before: 295 } },
    ]);
    expect(growth.shareOfGamesByMode[0]).toEqual({ mode: 'Kickoff', share: 0.4 });
    expect(REPORT_AGENTS[0]!.title('2026-11-27')).toBe('Growth read, week to 2026-11-27');
    expect(REPORT_AGENTS[2]!.title('2026-11-27')).toBe('Investor update draft, November 2026');
    const update = REPORT_AGENTS[2]!.input(s) as Record<string, any>;
    expect(update.gamesLive).toBe(2);
    expect(update.daily).toBeUndefined();
    const scout = REPORT_AGENTS[3]!.input(s) as Record<string, any>;
    // The Game Scout sees every playable game with what it is, the ones switched off, and what was already asked for.
    const gameScout = REPORT_AGENTS[1]!.input(s) as Record<string, any>;
    expect(gameScout.games.map((g: any) => g.name)).toEqual(['Kickoff', 'Football Clues']);
    expect(gameScout.games[1]).toMatchObject({ kind: 'daily', whatItIs: '', playersStarted: { now: 956, before: 1103 } });
    expect(gameScout.switchedOff).toEqual([{ name: 'Road to Goal', state: 'retired' }]);
    expect(gameScout.changesAlreadyAskedFor).toEqual([{ game: 'Football Clues', title: 'More players should finish the day' }]);
    expect(REPORT_AGENTS[1]!.title('2026-11-27')).toBe('Games read, week to 2026-11-27');
    // The comedian gets yesterday as a whole day (today is not over), what the agents did, his name, the owners' notes and his earlier sets.
    const standUp = REPORT_AGENTS[4]!.input(s) as Record<string, any>;
    expect(standUp.yesterday).toEqual({ date: '2026-11-26', newPlayers: 20, players: 300, games: 150 });
    expect(standUp.theDayBefore.date).toBe('2026-11-25');
    expect(standUp.sameDayLastWeek).toEqual({ date: '2026-11-19', newPlayers: 10, players: 200, games: 100 });
    expect(standUp).toMatchObject({ stageName: 'ავთო', ownersNotes: 'Do not name anyone on the team.', voice: 'Tells it as a story, slowly.', registeredPlayers: 25167, agentsYesterday: { runs: 120, failed: 4, newQuestionsLive: 60 } });
    expect(standUp.earlierSets).toEqual(comedian.earlierSets);
    // What players wrote reaches him as words, with no name next to them.
    expect(standUp.playerFeedback).toEqual(comedian.playerFeedback);
    // Yesterday's game updates come with the game's name; a game the hub no longer lists keeps its key.
    expect(standUp.updatesYesterday).toEqual([{ game: 'no-such-game', title: 'Faster rematch', state: 'approved, merged into staging, not yet with players' }]);
    expect(REPORT_AGENTS[4]!.title('2026-11-27')).toBe('Stand-up, 2026-11-27');
    // With no whole day yet there is no yesterday to joke about, rather than an unfinished one.
    const empty = REPORT_AGENTS[4]!.input({ ...s, analytics: { ...(analytics() as object), series: series(1) } as never }) as Record<string, any>;
    expect(empty.yesterday).toBeNull();
    // Just after midnight the numbers may be the ones read before it (their last row is the 27th): yesterday is still the 27th.
    const afterMidnight = REPORT_AGENTS[4]!.input({ ...s, today: '2026-11-28' }) as Record<string, any>;
    // He does not start by himself on numbers read before midnight: they miss the end of his day.
    expect(REPORT_AGENTS[4]!.ready!(s)).toBe(true);
    expect(REPORT_AGENTS[4]!.ready!({ ...s, today: '2026-11-28' })).toBe(false);
    // And his week ends on that yesterday, not on the day before it.
    expect(afterMidnight.last7DaysAgainstThe7Before.now.to).toBe('2026-11-27');
    expect(standUp.last7DaysAgainstThe7Before.now.to).toBe('2026-11-26');
    expect(afterMidnight.yesterday.date).toBe('2026-11-27');
    expect(afterMidnight.theDayBefore.date).toBe('2026-11-26');
    expect(afterMidnight.sameDayLastWeek.date).toBe('2026-11-20');
    expect(daysBefore('2026-12-01', 1)).toBe('2026-11-30');
    expect(daysBefore('2027-01-03', 8)).toBe('2026-12-26');
    expect(Object.keys(scout).sort()).toEqual(['activeLast30Days', 'activeLast7Days', 'company', 'note', 'registeredPlayers', 'retentionByJoinWeek', 'today', 'topCountries']);
  });

  it('knows when a week (from Monday) and a month begin', () => {
    expect(periodStart('2026-11-27', 'week')).toBe('2026-11-23');
    expect(periodStart('2026-11-23', 'week')).toBe('2026-11-23');
    expect(periodStart('2026-11-29', 'week')).toBe('2026-11-23');
    expect(periodStart('2026-12-01', 'week')).toBe('2026-11-30');
    expect(periodStart('2026-11-27', 'month')).toBe('2026-11-01');
    expect(periodStart('2027-01-01', 'week')).toBe('2026-12-28');
    expect(periodStart('2026-11-27', 'day')).toBe('2026-11-27');
  });

  it('queues a report inside the range the jobs table allows, a person\'s first', () => {
    expect(reportPriority('Nika')).toBe(0);
    expect(reportPriority('schedule')).toBe(1);
    for (const by of ['Nika', 'schedule']) expect(reportPriority(by)).toBeLessThanOrEqual(9);
  });

  it('shows a report with its agent named and its dates as text', () => {
    const row = { id: 'r1', number: 3, agent_slug: 'growth-analyst', agent_name: 'Growth Analyst', department: 'marketing', title: 'Growth read', status: 'ready', body: { summary: 's', sections: [], leads: [], questions: [] }, requested_by: 'schedule', error: null, created_at: new Date('2026-11-27T08:00:00Z'), updated_at: '2026-11-27T08:05:00Z' } as never;
    expect(reportView(row)).toMatchObject({ number: 3, agent: 'growth-analyst', agentName: 'Growth Analyst', department: 'marketing', status: 'ready', requestedBy: 'schedule', createdAt: '2026-11-27T08:00:00.000Z' });
    expect(reportView({ ...(row as object), agent_name: null } as never).agentName).toBe('growth-analyst');
  });

  it('takes an agent slug, and a company profile of a sensible length', () => {
    expect(createReportBodySchema.safeParse({ agent: 'growth-analyst' }).success).toBe(true);
    expect(createReportBodySchema.safeParse({ agent: 'Growth Analyst' }).success).toBe(false);
    expect(createReportBodySchema.safeParse({}).success).toBe(false);
    const profile = EDITABLE_POLICIES['company.profile'];
    expect(profile.safeParse('QuizBall is a football trivia game on the web.').success).toBe(true);
    expect(profile.safeParse('too short').success).toBe(false);
    expect(profile.safeParse('x'.repeat(4001)).success).toBe(false);
  });

  it('reads a set out of the comedian\'s report: the lines, the facts behind them, and how the team took it', () => {
    const body = { summary: 'ერთი პროცენტი.', sections: [{ heading: 'Set', points: ['პირველი.', ' ', 'მეორე.'] }, { heading: 'facts', points: ['1% of players came back after a month.'] }], leads: [], questions: [] };
    expect(setParts(body)).toEqual({ teaser: 'ერთი პროცენტი.', lines: ['პირველი.', 'მეორე.'], facts: ['1% of players came back after a month.'] });
    // Facts may be missing; a report with no lines is not a set.
    expect(setParts({ summary: 's', sections: [{ heading: 'set', points: ['ერთი.'] }] })!.facts).toEqual([]);
    expect(setParts({ summary: 's', sections: [{ heading: 'facts', points: ['x'] }] })).toBeNull();
    expect(setParts(null)).toBeNull();
    expect(setView({ id: 'r1', body, day: '2026-12-01', laughed: '3', crickets: 0, laughed_by: ['Nika', 'Tazi', 'Tato'], crickets_by: null, mine: 'laughed' })).toMatchObject({ id: 'r1', day: '2026-12-01', laughedBy: ['Nika', 'Tazi', 'Tato'], cricketsBy: [], lines: ['პირველი.', 'მეორე.'], laughed: 3, crickets: 0, mine: 'laughed' });
    expect(setView({ id: 'r2', body: {}, day: '2026-12-01', laughed: 0, crickets: 0, laughed_by: null, crickets_by: null, mine: null })).toBeNull();
    // A roast that was recorded says where its recording is and when each sentence begins; anything malformed is no recording.
    const audio = { path: '11111111-1111-4111-8111-111111111111.mp3', seconds: 9, beats: [{ at: 0 }, { at: 2.5, laughAt: 4 }] };
    expect(recordingOf({ ...body, audio })).toEqual({ path: audio.path, beats: [{ at: 0 }, { at: 2.5, laughAt: 4 }] });
    expect(setView({ id: 'r1', body: { ...body, audio }, day: '2026-12-01', laughed: 0, crickets: 0, laughed_by: null, crickets_by: null, mine: null })!.recording).toEqual({ path: audio.path, beats: audio.beats });
    expect(recordingOf(body)).toBeNull();
    expect(recordingOf({ audio: { ...audio, path: '../secrets.mp3' } })).toBeNull();
    expect(recordingOf({ audio: { ...audio, beats: [] } })).toBeNull();
    expect(recordingOf({ audio: { ...audio, path: `${'-'.repeat(36)}.mp3` } })).toBeNull();
    expect(recordingOf({ audio: { ...audio, beats: [{ at: 3, laughAt: -1 }, { at: 5, laughAt: 4 }] } })!.beats).toEqual([{ at: 3 }, { at: 5 }]);
    expect(recordingOf({ audio: { ...audio, beats: [{ at: 'soon' }] } })).toBeNull();
  });

  it('takes a mark on a set, or null to take it back, and the comedian\'s name and notes', () => {
    expect(comedianReactionBodySchema.safeParse({ reaction: 'laughed' }).success).toBe(true);
    expect(comedianReactionBodySchema.safeParse({ reaction: null }).success).toBe(true);
    expect(comedianReactionBodySchema.safeParse({ reaction: 'meh' }).success).toBe(false);
    expect(comedianReactionBodySchema.safeParse({}).success).toBe(false);
    // The name may be empty: the owners had not picked one at first.
    expect(EDITABLE_POLICIES['comedian.name'].safeParse('').success).toBe(true);
    expect(EDITABLE_POLICIES['comedian.name'].safeParse('ავთო').success).toBe(true);
    expect(EDITABLE_POLICIES['comedian.name'].safeParse('x'.repeat(41)).success).toBe(false);
    expect(EDITABLE_POLICIES['comedian.notes'].safeParse('x'.repeat(2001)).success).toBe(false);
    // His voice may be empty too: then he is the character the worker knows.
    expect(EDITABLE_POLICIES['comedian.voice'].safeParse('').success).toBe(true);
    expect(EDITABLE_POLICIES['comedian.voice'].safeParse('x'.repeat(6001)).success).toBe(false);
  });
});
