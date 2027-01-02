import { config } from '../../core/config.js';
import { AppError, ConflictError, NotFoundError, ValidationError } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { hqAnalyticsService } from '../hq/hq.analytics.service.js';
import type { Analytics } from '../hq/hq.schemas.js';
import { gamesHub } from './harness.games.js';
import { Round, ROUNDS } from './harness.rounds.js';

// Reports (table harness.reports): written work by a desk agent for a
// department. The backend gathers the numbers the agent needs and queues a
// job (kind report); the harness worker writes; a person reads it in HQ.
// A report agent never sends anything outside the company: a report is a draft
// or a list for a person to act on. (Investor outreach, harness.outreach.ts, is
// the one exception, by owner decision.)

type Db = typeof sql;

export type ReportStatus = 'writing' | 'ready' | 'failed' | 'archived';
/** 'home' holds only old reports of an agent that is gone (the stand-up on the HQ home page). They are not listed. */
export type ReportDepartment = 'content' | 'games' | 'competitions' | 'marketing' | 'partners' | 'investors' | 'home';

/** What an agent writes. Lists may be empty; the worker checks the shape before saving. */
export interface ReportBody {
  summary: string;
  sections: Array<{ heading: string; points: string[] }>;
  /** People or companies to approach (the scouts). */
  leads: Array<{ name: string; kind: string; where: string; why: string; source: string; reach: string }>;
  /** What the agent needs from a person to do better next time. */
  questions: string[];
}

type Games = Awaited<ReturnType<typeof gamesHub.overview>>;

interface ReportAgent {
  slug: string;
  department: ReportDepartment;
  /** The title a report carries until the agent names it. */
  title: (today: string) => string;
  /** When it is due by itself: 'week' = once per week from Monday, 'month' = once per calendar month, null = only when asked. */
  every: 'week' | 'month' | null;
  input: (sources: Sources) => Record<string, unknown>;
}

interface Sources {
  today: string;
  profile: string;
  /** 90 days, oldest first, ending today. */
  analytics: Analytics;
  games: Games;
  /** Changes to games that are asked for and not finished, so nobody proposes them twice. */
  openChanges: Array<{ game: string; title: string }>;
}

type Day = Analytics['series'][number];
const sum = (rows: Day[], pick: (d: Day) => number) => rows.reduce((n, d) => n + pick(d), 0);

/** Pure: whole days only (today is not over), as two back-to-back windows of `days`. Null when there are too few days. */
export function windows(series: Analytics['series'], days: number, today?: string) {
  // Given the day it is, the whole days are the ones before it, wherever the series happens to end: just after
  // midnight it may still end on yesterday, and dropping its last row would lose a whole day.
  const whole = today ? series.filter((d) => d.date < today) : series.slice(0, -1);
  if (whole.length < days * 2) return null;
  const now = whole.slice(-days);
  const before = whole.slice(-days * 2, -days);
  const of = (rows: typeof whole) => ({
    from: rows[0]!.date,
    to: rows[rows.length - 1]!.date,
    newPlayers: sum(rows, (d) => d.newUsers),
    gamesPlayed: sum(rows, (d) => d.matches),
    averagePlayersPerDay: Math.round(sum(rows, (d) => d.activePlayers) / rows.length),
  });
  return { now: of(now), before: of(before) };
}

/** Pure: the numbers every desk agent may quote, cut down to what fits a prompt. */
export function traction(a: Analytics) {
  return {
    registeredPlayers: a.totals.registeredUsers,
    activeLast7Days: a.actives.wau,
    activeLast30Days: a.actives.mau,
    note: 'Active players include guests who have not registered.',
    topCountries: a.countries.slice(0, 8).map((c) => ({ country: c.country, players: c.players })),
    // Shares of registered players who came back; null = too early to say.
    // The newest eight join weeks, newest first, whatever order the source hands them in.
    retentionByJoinWeek: [...a.retention].sort((x, y) => y.cohortStart.localeCompare(x.cohortStart)).slice(0, 8).map((r) => ({ joinedWeekOf: r.cohortStart, players: r.size, nextDay: r.d1, week2: r.d7, month2: r.d30 })),
  };
}

function gamesTable(g: Games) {
  return g.games
    .filter((x) => x.state === 'on' || x.state === 'beta')
    .map((x) => ({
      name: x.name,
      kind: x.group,
      // A daily game counts players who started a day; the others count games played. Last 7 whole days against the 7 before.
      ...(x.stats.started ? { playersStarted: x.stats.started, playersFinished: x.stats.finished } : { played: x.stats.played }),
    }));
}

export const REPORT_AGENTS: ReportAgent[] = [
  {
    slug: 'growth-analyst',
    department: 'marketing',
    title: (today) => `Growth read, week to ${today}`,
    every: 'week',
    input: (s) => ({
      today: s.today,
      company: s.profile,
      last7DaysAgainstThe7Before: windows(s.analytics.series, 7),
      last30DaysAgainstThe30Before: windows(s.analytics.series, 30),
      // Whole days, oldest first.
      daily: s.analytics.series.slice(-31, -1).map((d) => ({ date: d.date, newPlayers: d.newUsers, players: d.activePlayers, games: d.matches })),
      ...traction(s.analytics),
      shareOfGamesByMode: s.analytics.modes.slice(0, 8).map((m) => ({ mode: s.analytics.modeLabels[m.mode] ?? m.mode, share: m.share })),
      games: gamesTable(s.games),
    }),
  },
  {
    slug: 'game-scout',
    department: 'games',
    title: (today) => `Games read, week to ${today}`,
    every: 'week',
    input: (s) => ({
      today: s.today,
      company: s.profile,
      // The two whole weeks the game numbers compare, as [first day, last day].
      weeks: s.games.weeks ?? null,
      games: s.games.games
        .filter((x) => x.state === 'on' || x.state === 'beta')
        .map((x) => ({
          name: x.name,
          kind: x.group,
          whatItIs: x.what,
          ...(x.stats.started ? { playersStarted: x.stats.started, playersFinished: x.stats.finished } : { played: x.stats.played }),
        })),
      // Not playable right now, so the scout does not propose changes to them.
      switchedOff: s.games.games.filter((x) => x.state !== 'on' && x.state !== 'beta').map((x) => ({ name: x.name, state: x.state })),
      changesAlreadyAskedFor: s.openChanges,
    }),
  },
  {
    slug: 'investor-update-writer',
    department: 'investors',
    title: (today) => `Investor update draft, ${monthName(today)}`,
    every: 'month',
    input: (s) => ({
      today: s.today,
      company: s.profile,
      last30DaysAgainstThe30Before: windows(s.analytics.series, 30),
      ...traction(s.analytics),
      gamesLive: s.games.games.filter((x) => x.state === 'on' || x.state === 'beta').length,
      shareOfGamesByMode: s.analytics.modes.slice(0, 6).map((m) => ({ mode: s.analytics.modeLabels[m.mode] ?? m.mode, share: m.share })),
    }),
  },
  {
    slug: 'investor-scout',
    department: 'investors',
    title: (today) => `Investors worth approaching, ${monthName(today)}`,
    every: 'month',
    input: (s) => ({ today: s.today, company: s.profile, ...traction(s.analytics) }),
  },
];

const monthName = (day: string) => new Intl.DateTimeFormat('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${day}T00:00:00Z`));
const tbilisiDay = (at: Date = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tbilisi' }).format(at);

/** Pure: the first day (Tbilisi) of the period `today` is in: its week (from Monday) or its month. */
export function periodStart(today: string, every: 'week' | 'month'): string {
  if (every === 'month') return `${today.slice(0, 8)}01`;
  const d = new Date(`${today}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

/** Pure: where a report job stands in the queue. harness.jobs.priority allows 0 (first) to 9 only. */
export const reportPriority = (by: string): number => (by === 'schedule' ? 1 : 0);

interface Row {
  id: string;
  number: number;
  agent_slug: string;
  agent_name: string | null;
  department: ReportDepartment;
  title: string;
  status: ReportStatus;
  body: ReportBody | null;
  requested_by: string | null;
  error: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}
const COLUMNS = sql`r.id, r.number, r.agent_slug, a.name AS agent_name, r.department, r.title, r.status, r.body, r.requested_by, r.error, r.created_at, r.updated_at`;
const FROM = sql`harness.reports r LEFT JOIN harness.agents a ON a.slug = r.agent_slug`;

/** Pure: a report as HQ shows it. */
export function reportView(r: Row) {
  return {
    id: r.id,
    number: r.number,
    agent: r.agent_slug,
    agentName: r.agent_name ?? r.agent_slug,
    department: r.department,
    title: r.title,
    status: r.status,
    body: r.body,
    requestedBy: r.requested_by,
    error: r.error,
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

async function profile(): Promise<string> {
  const [row] = await sql<Array<{ value: unknown }>>`SELECT value FROM harness.policies WHERE key = 'company.profile'`;
  return typeof row?.value === 'string' ? row.value : '';
}

async function sources(): Promise<Sources> {
  // The day is read once, before anything else: a round that crosses midnight must not call two different days "today".
  const today = tbilisiDay();
  // One after the other: both are heavy reads on the same small pool.
  const analytics = await hqAnalyticsService.analytics(90);
  const games = await gamesHub.overview();
  // Every open change, in practice: 400 is far above what a small team keeps open, and bounds the prompt.
  const changes = await sql<Array<{ game_key: string; title: string }>>`
    SELECT game_key, title FROM harness.game_changes WHERE status IN ('suggested', 'planning', 'planned', 'building', 'ready') ORDER BY created_at DESC LIMIT 400`;
  const nameOf = new Map(games.games.map((g) => [g.key, g.name]));
  return { today, profile: await profile(), analytics, games, openChanges: changes.map((c) => ({ game: nameOf.get(c.game_key) ?? c.game_key, title: c.title })) };
}

/** Whether a scheduled report is still owed for the period starting `since`. A failed one is tried again, but once a day. */
async function owed(db: Db, slug: string, since: string, today: string): Promise<boolean> {
  const [have] = await db<Array<{ id: string }>>`
    SELECT id FROM harness.reports
     WHERE agent_slug = ${slug}
       AND ((status <> 'failed' AND (created_at AT TIME ZONE 'Asia/Tbilisi')::date >= ${since}::date)
         OR (status = 'failed' AND (created_at AT TIME ZONE 'Asia/Tbilisi')::date = ${today}::date))
     LIMIT 1`;
  return !have;
}

/** Starts a report. `due`: a scheduled start, checked again under the agent's lock so two servers never both start it; null when it is no longer owed. */
async function start(agent: ReportAgent, by: string, s: Sources, due?: { since: string; today: string }) {
  return sql.begin(async (t) => {
    const tx = t as unknown as Db;
    // One start per agent at a time, across every server.
    await tx`SELECT pg_advisory_xact_lock(hashtext('harness_report'), hashtext(${agent.slug}))`;
    if (due && !(await owed(tx, agent.slug, due.since, due.today))) return null;
    // The agent must exist and be switched on: a paused agent writes nothing.
    const [a] = await tx<Array<{ status: string }>>`SELECT status FROM harness.agents WHERE slug = ${agent.slug}`;
    if (!a) throw new NotFoundError('That agent is not set up.');
    if (a.status !== 'active') throw new ConflictError('That agent is paused.');
    const [row] = await tx<Array<{ id: string; number: number }>>`
      INSERT INTO harness.reports (agent_slug, department, title, requested_by)
      VALUES (${agent.slug}, ${agent.department}, ${agent.title(s.today)}, ${by})
      ON CONFLICT (agent_slug) WHERE status = 'writing' DO NOTHING
      RETURNING id, number`;
    if (!row) throw new ConflictError('It is already writing one. It will be here in a few minutes.');
    // Ahead of the content queue (0 is first, 9 last): a person is waiting to read it, and a scheduled one is one job a week.
    await tx`INSERT INTO harness.jobs (kind, agent_slug, report_id, priority, input) VALUES ('report', ${agent.slug}, ${row.id}, ${reportPriority(by)}, ${sql.json(agent.input(s) as never)})`;
    await tx`INSERT INTO harness.events (type, level, message) VALUES ('report', 'info', ${`Report ${row.number} started (${agent.slug}), asked by ${by}`.slice(0, 1000)})`;
    const [full] = await tx<Row[]>`SELECT ${COLUMNS} FROM ${FROM} WHERE r.id = ${row.id}`;
    return reportView(full!);
  });
}

export const reports = {
  /** The newest reports that were not put away, and which agents can be asked for one. */
  async list() {
    const rows = await sql<Row[]>`SELECT ${COLUMNS} FROM ${FROM} WHERE r.status <> 'archived' AND r.department <> 'home' ORDER BY r.created_at DESC LIMIT 60`;
    return { items: rows.map(reportView), agents: REPORT_AGENTS.map((a) => ({ slug: a.slug, department: a.department, every: a.every })), profile: await profile() };
  },

  /** A person asks an agent for a report now. */
  async create(slug: string, by: string) {
    const agent = REPORT_AGENTS.find((a) => a.slug === slug);
    if (!agent) throw new ValidationError('That agent does not write reports.');
    return (await start(agent, by, await sources()))!;
  },

  /** A person puts a finished or failed report away. */
  async archive(id: string, by: string) {
    return sql.begin(async (t) => {
      const tx = t as unknown as Db;
      const [row] = await tx<Array<{ number: number; status: ReportStatus }>>`SELECT number, status FROM harness.reports WHERE id = ${id} FOR UPDATE`;
      if (!row) throw new NotFoundError('That report no longer exists.');
      if (row.status === 'writing') throw new ConflictError('It is still being written.');
      await tx`UPDATE harness.reports SET status = 'archived', updated_at = now() WHERE id = ${id}`;
      await tx`INSERT INTO harness.events (type, level, message) VALUES ('report', 'info', ${`Report ${row.number} put away by ${by}`})`;
      return { id, status: 'archived' as const };
    });
  },

  /** Starts every report that is due and not written yet this week or month. */
  async runDue(now: Date = new Date()): Promise<string[]> {
    const today = tbilisiDay(now);
    const started: string[] = [];
    let s: Sources | undefined;
    let broken: unknown;
    for (const agent of REPORT_AGENTS) {
      if (!agent.every) continue;
      const since = periodStart(today, agent.every);
      // A cheap look first; the real check is made again under the agent's lock when it starts.
      if (!(await owed(sql, agent.slug, since, today))) continue;
      try {
        s ??= await sources();
        if (await start(agent, 'schedule', s, { since, today })) started.push(agent.slug);
      } catch (err) {
        // Paused, already writing, or the numbers could not be read: the next round tries again.
        logger.warn({ err, agent: agent.slug }, 'Report not started');
        if (!(err instanceof AppError)) broken ??= err;
      }
    }
    // The others had their turn. Somebody paused, or one that is being written, is no failure; this is, and HQ says so when it lasts.
    if (broken) throw broken;
    return started;
  },
};

// ── background loop ────────────────────────────────────────────────────────

const TICK_MS = 30 * 60_000;
/** Makers with several steps move on this often: five steps at the half-hour round would take a question all day. */
const MOVE_ON_MS = 3 * 60_000;
let timer: ReturnType<typeof setInterval> | undefined;
let mover: ReturnType<typeof setInterval> | undefined;
let running = false;
let moving = false;

async function moveOn(): Promise<void> {
  if (moving) return;
  moving = true;
  const round = new Round(ROUNDS.quick);
  try {
    // What stops all of it, a settings row that cannot be read, is remembered like a step that fails.
    await round.run('Makers did not move on', async () => {
      // No agent works here, so it runs while HQ is paused too: its own switch is copies.mode.
      await round.run('Account availability not recorded', async () => (await import('./harness.maker-costs.js')).makerCosts.sample());
      await round.run('Kick Off copies not held against the question bank', async () => (await import('./harness.kick-off-copies.js')).kickOffCopies.runDue());
      const [settings] = await sql<Array<{ paused: boolean }>>`SELECT paused FROM harness.settings WHERE id`;
      if (!settings || settings.paused) return;
      await round.run('Daily questions did not move on', async () => (await import('./harness.daily-types.js')).dailyTypes.moveOn());
      await round.run('Goals did not move on', async () => (await import('./harness.goal-boards.js')).goalBoards.moveOn());
      await round.run('Transfers did not move on', async () => (await import('./harness.transfer-scout.js')).transferScout.moveOn());
      round.whole = true;
    });
  } finally {
    await round.over();
    moving = false;
  }
}

async function tick(): Promise<void> {
  if (running) return;
  running = true;
  const round = new Round(ROUNDS.half);
  try {
    await round.run('Reports tick skipped', async () => {
      // No agent works here, so it runs while HQ is paused too: a question somebody called bad still has to leave the game.
      await round.run('Closest Wins did not take Kick Off’s questions', async () => (await import('./harness.closest-wins.js')).closestWins.runDue());
      await round.run('Friend duels did not take rounds of past days', async () => (await import('./harness.duel-days.js')).duelDays.runDue());
      await round.run('Darts 501 rooms did not take boards of past days', async () => (await import('./harness.room-days.js')).roomDays.runDue());
      await round.run('Football Treble did not take its new list', async () => (await import('./harness.treble-men.js')).trebleMen.runDue());
      await round.run('Daily Challenges: bad questions not taken out, or new ones not shared', async () => (await import('./harness.daily-types.js')).dailyTypes.tidy());
      await round.run('Guess the Goal: bad goals not taken out', async () => (await import('./harness.goal-boards.js')).goalBoards.tidy());
      await round.run('Easy, medium and hard not corrected', async () => (await import('./harness.labels.js')).labels.runDue());
      await round.run('Old players’ reports still say who wrote them', async () => (await import('./harness.player-reports.js')).playerReports.tidy());
      // The countries' own questions: texts change and questions go, so every night it is looked again which are ready.
      await round.run('Editor inbox not counted', async () => (await import('./harness.evidence.js')).inbox());
      await round.run('Question costs not counted', async () => (await import('./harness.maker-costs.js')).makerCosts.runDue());
      await round.run('Which questions of the countries are ready was not looked at', async () => (await import('./harness.home-checks.js')).homeChecks.runDue());
      await round.run('The days left of the countries’ own questions were not counted', async () => (await import('./harness.home-days.js')).homeDays.runDue());
      // Paused means the agents do nothing.
      const [settings] = await sql<Array<{ paused: boolean }>>`SELECT paused FROM harness.settings WHERE id`;
      if (!settings || settings.paused) return;
      // Each step is caught on its own: one that cannot run must not stop the ones after it.
      await round.run('The refill of the countries’ own questions did not look', async () => (await import('./harness.refill.js')).refill.runDue());
      await round.run('Reports not started', async () => reports.runDue());
      // The weekly ideas round rides the same clock. Imported here, not at the top: the ideas module reads this one.
      await round.run('Ideas round not started', async () => (await import('./harness.ideas.js')).ideas.runDue());
      // The Day Builder: stores the days that are ready and orders the rounds that are missing (it catches per game itself).
      await round.run('Day Builder round not started', async () => (await import('./harness.days.js')).dayBuilder.runDue());
      await round.run('Connections rooms not refilled', async () => (await import('./harness.connections-rooms.js')).refillConnections());
      // Games whose day is a draw from data they already have: HQ adds the missing days itself (it catches per game).
      await round.run('Drawn days round not started', async () => (await import('./harness.days.drawn.js')).drawnDays.runDue());
      await round.run('The countries’ Tic Tac Toe boards were not counted', async () => (await import('./harness.country-boards.js')).countryBoards.runDue());
      // Stored days that turned out wrong: looked for at night, and made again where somebody asked for it.
      await round.run('Stored days not looked at for old mistakes', async () => (await import('./harness.days.hurt.js')).hurtDays.runDue());
      await round.run('Tic Tac Toe boards not read', async () => (await import('./harness.grid-judge.js')).gridJudgeRound());
      await round.run('Days stored long ago not read', async () => (await import('./harness.days.look.js')).storedDaysRound());
      // Football Race, Codenames and Football Draft: each stored day is checked weeks before its players get it.
      await round.run('Stored days not checked', async () => (await import('./harness.days.readers.js')).dayReaders.runDue());
      // The numbers investor emails may quote, once a day.
      await round.run('Investor facts not refreshed', async () => (await import('./harness.outreach.js')).outreach.refreshFacts());
      // The daily check of Kick Off's questions: compares what the checkers said with our answers, then asks the next ones.
      await round.run('Content check round not started', async () => (await import('./harness.content-care.js')).contentCare.runDue());
      // The Question Checker: the question bank, a few hundred every night.
      await round.run('Question Checker round not started', async () => (await import('./harness.question-checker.js')).questionChecker.runDue());
      // What players report as wrong: put together per item, and given to the checkers.
      await round.run('Players’ reports not read', async () => (await import('./harness.player-reports.js')).playerReports.runDue());
      // The Daily questions maker: some of the waiting drafts of the Daily Challenges, checked and published every day.
      await round.run('Daily questions maker not started', async () => (await import('./harness.daily-types.js')).dailyTypes.runDue());
      // The Goal maker: a few goals of Guess the Goal a day, drawn from their clips; a person puts them in the game.
      await round.run('Goal maker not started', async () => (await import('./harness.goal-boards.js')).goalBoards.runDue());
      // The Transfer Scout: reads the transfer sites a few times a day, and at night looks who has played for his new club.
      await round.run('Transfer Scout not started', async () => (await import('./harness.transfer-scout.js')).transferScout.runDue());
      // The Quality Reader: a part of what every game asks, read by an editor.
      await round.run('Quality Reader not started', async () => (await import('./harness.quality.js')).qualityReader.runDue());
      // The Doubt Checker: what the Quality Reader found untrue, looked up by two AIs and settled.
      await round.run('Doubt Checker not started', async () => (await import('./harness.doubts.js')).doubtChecker.runDue());
      // How often players get what they already had, once a morning.
      await round.run('Repeats not counted', async () => (await import('./harness.seen-before.js')).seenBefore.runDue());
      // The Kick Off writer: daily requests when it is on, and the next request for the writer agent.
      await round.run('Kick Off writer not started', async () => (await import('./harness.content-writer.js')).contentWriter.runDue());
      // Kick Off topics of one country: opens what is full, hands in number questions, suggests the next.
      await round.run('Country topics not looked at', async () => (await import('./harness.local-topics.js')).localTopics.runDue());
      // So does the Feedback Reader: it reads when something new came in. Its failure is not the reports' failure.
      // Past form emails first (once, and again while a run is unfinished), so the recap that follows has them.
      await round.run('Past feedback emails not brought in', async () => (await import('./harness.feedback.js')).feedbackInbox.importDue());
      await round.run('Feedback read not started', async () => (await import('./harness.feedback.js')).feedbackInbox.runDue());
      // Second reader 48-hour hard-deadline sweep: sets aside waiting items/rounds past 48 hours even when worker cannot claim.
      await round.run('Second reader timeout sweep skipped', async () => (await import('./harness.second-reader.js')).secondReaderRepo.sweepTimeouts());
      // The Answer Tester: answers of its own tried in every game where players type. Last: it can take minutes.
      await round.run('Answer Tester not started', async () => (await import('./harness.answer-tester.js')).answerTester.runDue());
      round.whole = true;
    });
  } finally {
    await round.over();
    running = false;
  }
}

// The reports tick is half-hourly. Use a UTC boundary for the bank edits, never catch up during play.
let midnight: ReturnType<typeof setTimeout> | undefined;
function scheduleDailyLabels(): void {
  const day = 86_400_000;
  midnight = setTimeout(async () => {
    scheduleDailyLabels();
    for (const game of ['statSniper', 'missingXi', 'careerPath'] as const) {
      if (Date.now() % day >= 60_000) return;
      try { await (await import('./harness.labels.js')).learnDaily(game); }
      catch (err) { logger.warn({ err, game }, 'Daily levels not updated'); }
    }
    if (Date.now() % day >= 60_000) return;
    try { await (await import('./harness.labels.js')).learnHomes(); }
    catch (err) { logger.warn({ err }, 'The levels of the countries were not counted'); }
  }, day - Date.now() % day + 100);
  midnight.unref();
}

/** Starts the reports that are due by themselves. Production only: staging has no real numbers to write about. */
export function startReportsLoop(): void {
  if (timer || config.NODE_ENV !== 'prod') return;
  scheduleDailyLabels();
  timer = setInterval(() => void tick(), TICK_MS);
  timer.unref();
  mover = setInterval(() => void moveOn(), MOVE_ON_MS);
  mover.unref();
  // Not at once: a restart should not race the first requests for the same heavy numbers.
  setTimeout(() => void tick(), 5 * 60_000).unref();
}

export function stopReportsLoop(): void {
  if (timer) clearInterval(timer);
  if (mover) clearInterval(mover);
  if (midnight) clearTimeout(midnight);
  midnight = undefined;
  timer = mover = undefined;
}
