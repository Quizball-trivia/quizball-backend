import { sql } from '../../db/index.js';
import { ttlCache } from '../hq/hq.cache.js';
import { boundedAll } from '../hq/hq.concurrency.js';
import { contentMap, type ContentGame } from './harness.content-map.js';
import { byNewGame, newGameKeys } from '../games/new-games.js';
import { DAILY_GAMES } from './harness.runway.js';
import { builderStatus } from '../sky-shot/sky-shot.builder.js';
import { makerIsOn } from './harness.maker-switches.js';

// The live map (HQ → Content → Live map): where every game's content comes from, drawn as one flow, with what is
// running this minute. Five columns: where facts come from → what our makers read → who makes it → where it is kept →
// the games.
//
// The drawing is a fixed list below (ROUTES says who makes each game and from what). What moves on it is read from
// the agents' own jobs, and from what the Sky Shot builder reports. A maker that leaves neither has one sign of life
// here, the last day it stored; the page says that instead of guessing.

export type FlowSource = 'wiki' | 'match' | 'official' | 'web' | 'model' | 'media';
export type FlowInput = 'pages' | 'memory' | 'facts' | 'own' | 'answers' | 'matchdata' | 'records' | 'pictures';
export type FlowMaker = 'questions' | 'kickoff' | 'oldline' | 'show' | 'longshot' | 'days' | 'draw' | 'share' | 'hand' | 'answerer' | 'tester' | 'types' | 'goals' | 'darts' | 'cards' | 'men';
export type FlowStore = 'bank' | 'show' | 'calendar' | 'pools';

interface Named<K extends string> {
  key: K;
  name: string;
  what: string;
}

export const SOURCES: ReadonlyArray<Named<FlowSource>> = [
  { key: 'web', name: 'The web', what: 'Pages an agent opens while it writes.' },
  { key: 'model', name: 'AI models', what: 'What a model already knows, with no page behind it.' },
  { key: 'wiki', name: 'Wikipedia, Wikidata', what: 'Careers, trophies and names.' },
  { key: 'match', name: 'Match data', what: 'Line-ups, goals, transfers and values.' },
  { key: 'official', name: 'Official results', what: 'Published results and records of the big tournaments.' },
  { key: 'media', name: 'Footage and photos', what: 'Goal videos, player photos and drawn cards.' },
];

export const INPUTS: ReadonlyArray<Named<FlowInput> & { from: FlowSource[] }> = [
  { key: 'pages', name: 'Web pages, read live', what: 'The agent opens the page while it works and keeps the link.', from: ['web'] },
  { key: 'memory', name: 'AI memory', what: 'Nothing is looked up while writing.', from: ['model'] },
  { key: 'facts', name: 'Shared football database', what: 'Our big one, rebuilt every night. Every game should end up reading from here.', from: ['wiki', 'match', 'official'] },
  { key: 'own', name: 'Questions we already have', what: 'Checked questions from our own bank, used again.', from: [] },
  { key: 'answers', name: 'Checked answer lists', what: 'Who played where and who won what. Made for Tic Tac Toe, copied by other games.', from: ['wiki', 'match'] },
  { key: 'matchdata', name: 'Match data copies', what: 'Files each game copied for itself. A copy does not refresh on its own.', from: ['match'] },
  { key: 'records', name: 'Result lists', what: 'Tournament results and goal minutes.', from: ['official'] },
  { key: 'pictures', name: 'Pictures and video', what: 'What the picture and goal games are built on.', from: ['media'] },
];

interface Step {
  /** The job kinds this step runs. */
  kinds: string[];
  name: string;
  agent: string;
  /** Other agents that do the same step beside it. */
  with?: string[];
  /** The only games this step works for; left out: all of the maker's games. */
  games?: string[];
}
/** agents: in HQ, with jobs. code: HQ itself, no AI. outside: its own server. person: a script someone starts. */
export type MakerRun = 'agents' | 'code' | 'outside' | 'person';
interface MakerDef extends Named<FlowMaker> {
  run: MakerRun;
  store: FlowStore;
  steps: Step[];
  /** The switches that turn it on: it is off when every one of them is false. */
  switches?: string[];
  /** The maker of harness.makers.list.ts that does this work, for one outside HQ: off with its switch. */
  outside?: string;
  /** It adds answers to lists that are there and never makes a day: a new day says nothing about it, and the days can stop while it works. */
  onlyAnswers?: true;
}

export const MAKERS: readonly MakerDef[] = [
  {
    key: 'questions', name: 'Question line', run: 'agents', store: 'bank', what: 'Writes multiple-choice questions for the categories that are short, checks them and puts them in the game by itself.',
    steps: [
      { kinds: ['plan'], name: 'Plan', agent: 'content-planner' },
      { kinds: ['make'], name: 'Write', agent: 'question-maker' },
      { kinds: ['quality_judge'], name: 'Judge quality', agent: 'quality-judge' },
      { kinds: ['fact_check'], name: 'Check facts', agent: 'fact-checker' },
      { kinds: ['localize'], name: 'Translate', agent: 'localizer' },
      { kinds: ['locale_check'], name: 'Check languages', agent: 'locale-checker' },
    ],
  },
  {
    key: 'kickoff', name: 'Kick Off line', run: 'agents', store: 'pools', what: 'Writes new Kick Off questions every day. Two checkers from different AI makers answer each one blind before it goes live. Number questions are counted outside HQ and leave no jobs here. Every night the answers people gave correct easy, medium and hard.',
    switches: ['content_write.zone_match.on', 'content_check.zone_match.on'],
    steps: [
      { kinds: ['content_write'], name: 'Write', agent: 'kickoff-writer' },
      { kinds: ['content_check'], name: 'Answer blind', agent: 'answer-checker-codex', with: ['answer-checker-claude'] },
    ],
  },
  {
    key: 'types', name: 'Daily questions maker', run: 'agents', store: 'bank', what: 'Takes some of the waiting drafts for the Daily Challenges each day, checks them and puts the good ones in the game by itself.',
    switches: ['types.on'],
    steps: [
      { kinds: ['types_judge'], name: 'Judge quality', agent: 'quality-reader' },
      { kinds: ['types_answer'], name: 'Answer blind', agent: 'answer-checker-claude' },
      { kinds: ['types_facts'], name: 'Check facts', agent: 'fact-checker' },
      { kinds: ['types_write'], name: 'Translate', agent: 'localizer' },
      { kinds: ['types_read'], name: 'Check languages', agent: 'locale-checker' },
    ],
  },
  {
    key: 'goals', name: 'Goal maker', run: 'agents', store: 'pools', what: 'Takes a few famous goals each day and draws them from their video clips, second by second. A person looks at each one next to the clip before it goes into the game; with the gate on, one goes in by itself when a second AI that sees only the clip says the same, sees no difference between the finished animation and the clip, and our football database agrees.',
    switches: ['goals.on', 'goals.auto'],
    steps: [
      { kinds: ['goal_draw'], name: 'Draw from the clip', agent: 'goal-analyst' },
      { kinds: ['goal_check'], name: 'Compare with the clip', agent: 'goal-checker' },
      { kinds: ['goal_facts'], name: 'Check facts', agent: 'fact-checker' },
      { kinds: ['goal_read'], name: 'Read the clip blind', agent: 'goal-reader' },
      { kinds: ['goal_look'], name: 'Compare the animation', agent: 'goal-looker' },
    ],
  },
  { key: 'oldline', name: 'Older question loads', run: 'person', store: 'bank', what: 'Questions loaded in bulk before HQ took over.', steps: [] },
  {
    key: 'show', name: 'Monday show pack', run: 'agents', store: 'show', what: 'HQ picks the questions, the Show Checker checks every one, and a person approves the pack.',
    steps: [{ kinds: ['show_check'], name: 'Check the pack', agent: 'show-checker' }],
  },
  { key: 'longshot', name: 'Sky Shot builder', run: 'outside', outside: 'sky-shot-builder', store: 'calendar', what: 'Its own builder on the HQ server: invents a question, lists every answer from the web, and reviews both.', steps: [] },
  {
    key: 'days', name: 'Day Builder', run: 'agents', store: 'calendar', what: 'Makes the next days of a daily game before its calendar runs out.',
    steps: [
      { kinds: ['round_plan'], name: 'Plan', agent: 'day-builder' },
      { kinds: ['round_write'], name: 'Write', agent: 'day-builder' },
      { kinds: ['round_check'], name: 'Check facts', agent: 'fact-checker' },
      { kinds: ['round_localize'], name: 'Translate', agent: 'localizer' },
      { kinds: ['round_locale_check'], name: 'Check languages', agent: 'locale-checker' },
    ],
  },
  {
    key: 'draw', name: 'HQ daily draw', run: 'code', store: 'calendar', what: 'Code makes each next day from checked data and keeps about a month ready. An AI editor reads every day of the games made from football facts first, and code checks every Horserace and Football Draft day; the Day Judge reads every coming Tic Tac Toe board and only says what he finds; Codenames boards are read once they are stored, before their day, and one is changed only when code finds a fault in it or a second AI of another maker agrees that it is bad.',
    steps: [{ kinds: ['day_judge'], name: 'Read each day', agent: 'day-judge', with: ['day-judge-second'], games: ['shared-player', 'dato-falso', 'conexiones', 'buscaminas', 'tenable', 'card-detective', 'codenames', 'grid-daily', ...newGameKeys] }],
  },
  { key: 'darts', name: 'Darts board maker', run: 'outside', outside: 'darts-days', store: 'calendar', what: 'Counts every day which boards the football database can make, checks them against every rule and adds new days.', steps: [] },
  { key: 'cards', name: 'Auction keeper', run: 'outside', outside: 'auction-keeper-prod', store: 'pools', what: 'Compares every footballer in Auction with the football database each day: right club, right packs, and new footballers.', steps: [] },
  { key: 'men', name: 'Football Treble list', run: 'outside', outside: 'treble-men', store: 'pools', what: 'Compares the footballers on sale in Football Treble with the football database each day and proposes a new list when one left his club.', steps: [] },
  { key: 'share', name: 'Shared questions', run: 'code', store: 'pools', what: 'Code takes a checked question into another game it fits too, and takes it out again when it leaves the first one.', steps: [] },
  { key: 'hand', name: 'Scripts a person runs', run: 'person', store: 'calendar', what: 'Nothing happens until somebody starts them. Each game has its own script.', steps: [] },
  { key: 'answerer', name: 'Nightly answer update', run: 'outside', store: 'pools', onlyAnswers: true, what: 'Adds right answers that were missing from Tic Tac Toe, Squad Spin, Played for Both and Pass Chain, once our records prove them.', steps: [] },
  {
    key: 'tester', name: 'Answer Tester', run: 'agents', store: 'pools', onlyAnswers: true, what: 'Answers our coming questions from memory and the web without seeing our answers, and tries each answer in the game. What a game refuses and a second agent finds right is added.',
    switches: ['answer_tester.on'],
    steps: [{ kinds: ['answer_hunt'], name: 'Answer and check', agent: 'answer-tester', with: ['answer-tester-check'] }],
  },
];

export const STORES: ReadonlyArray<Named<FlowStore>> = [
  { key: 'bank', name: 'Question bank', what: 'Every question by category, with its translations. Several games read the same stock.' },
  { key: 'show', name: 'Show packs', what: 'One pack of questions per Monday show.' },
  { key: 'calendar', name: 'Daily calendar', what: 'One stored day per game per date.' },
  { key: 'pools', name: 'Game pools', what: 'Sets a game draws from again and again: Kick Off questions, boards, footballer cards, rounds for friends.' },
];

export interface FlowRoute {
  maker: FlowMaker;
  reads: FlowInput[];
  /** The switch that makes it work for this game. Off, this game gets nothing from it and the map leaves it out. */
  when?: string;
  /** The switch that takes its place: this route is there only while that one is off. */
  unless?: string;
}
interface GameRoutes {
  store: FlowStore;
  routes: FlowRoute[];
}
const BANK: GameRoutes = { store: 'bank', routes: [{ maker: 'questions', reads: ['pages'] }, { maker: 'oldline', reads: ['memory'] }] };
const day = (maker: FlowMaker, ...reads: FlowInput[]): GameRoutes => ({ store: 'calendar', routes: [{ maker, reads }] });
/** A game HQ makes days for once its switch is on; until then a person does. */
const madeDay = (game: string, from: FlowInput, ...before: FlowInput[]): GameRoutes => {
  const store = `days.${game}.store`;
  return { store: 'calendar', routes: [{ maker: 'draw', reads: [from], when: store }, { maker: 'hand', reads: before, unless: store }] };
};
const pool = (...routes: FlowRoute[]): GameRoutes => ({ store: 'pools', routes });
/** A game whose lists the Answer Tester may add to (harness.answer-adds.ts), once that is switched on. */
const tested = (g: GameRoutes): GameRoutes => ({ ...g, routes: [...g.routes, { maker: 'tester', reads: ['pages', 'memory'], when: 'answer_tester.add' }] });

/** A game whose stored lists get every footballer the football database proves since. */
const keptUp = (g: GameRoutes): GameRoutes => ({ ...g, routes: [...g.routes, { maker: 'answerer', reads: ['facts', 'answers'] }] });

/** Who makes each game's content, and from what. A test holds this list to the games HQ lists. */
export const ROUTES: Readonly<Record<string, GameRoutes>> = {
  ranked: BANK,
  friendly: BANK,
  'zone-match': { store: 'pools', routes: [{ maker: 'questions', reads: ['pages'], when: 'classic.kick_off.on' }, { maker: 'kickoff', reads: ['pages', 'facts'] }, { maker: 'oldline', reads: ['memory'] }] },
  'party-quiz': BANK,
  'free-kicks': BANK,
  'weekend-league': BANK,
  'partner-games': { store: 'bank', routes: [{ maker: 'share', reads: ['own'], when: 'types.partner' }, { maker: 'hand', reads: ['own'] }] },
  // It takes drafts that wait and opens web pages for every claim in them.
  'daily-challenges': keptUp(tested({ store: 'bank', routes: [{ maker: 'types', reads: ['own', 'pages'], when: 'types.on' }, { maker: 'oldline', reads: ['memory'] }] })),
  orshabatoba: { store: 'show', routes: [{ maker: 'show', reads: ['own'] }] },
  'sky-shot': tested(day('longshot', 'pages', 'memory')),
  pistas: tested(day('days', 'pages')),
  ultimo: tested(day('days', 'pages')),
  draft: day('draw', 'matchdata'),
  'name-chain': day('draw', 'matchdata'),
  'grid-daily': day('draw', 'answers'),
  'football-race': day('draw', 'records'),
  minuto: day('days', 'records'),
  tenable: madeDay('tenable', 'matchdata', 'pages'),
  buscaminas: madeDay('buscaminas', 'answers', 'matchdata'),
  darts501: day('darts', 'facts'),
  conexiones: madeDay('conexiones', 'answers', 'answers', 'matchdata'),
  'card-detective': madeDay('card-detective', 'own', 'own'),
  'dato-falso': madeDay('dato-falso', 'answers', 'answers', 'records'),
  'shared-player': tested(keptUp(madeDay('shared-player', 'answers', 'answers', 'matchdata'))),
  codenames: day('draw', 'memory'),
  ...byNewGame((g) => madeDay(g.key, g.from, g.from)),
  'football-grid': pool({ maker: 'answerer', reads: ['facts', 'answers'] }),
  auction: pool({ maker: 'cards', reads: ['facts', 'pictures'] }, { maker: 'hand', reads: ['matchdata', 'pictures'] }),
  'football-treble': pool({ maker: 'men', reads: ['facts'] }, { maker: 'questions', reads: ['pages'] }),
  aproximado: pool({ maker: 'share', reads: ['own'], when: 'closest_wins.kick_off' }, { maker: 'hand', reads: ['matchdata'] }),
  duels: pool({ maker: 'share', reads: ['own'], when: 'duels.past_days' }, { maker: 'hand', reads: ['records', 'matchdata'] }),
  'squad-spin': pool({ maker: 'answerer', reads: ['facts', 'answers'] }),
  'guess-the-goal': pool({ maker: 'goals', reads: ['pictures', 'pages'], when: 'goals.on' }, { maker: 'hand', reads: ['pictures'], unless: 'goals.on' }),
};

/** Pure: the routes that reach a game now: one whose switch is off brings it nothing. */
export const routesNow = (game: string, on: (key: string) => boolean): FlowRoute[] => (ROUTES[game]?.routes ?? []).filter((r) => (!r.when || on(r.when)) && !(r.unless && on(r.unless)));
const SWITCHES = [...MAKERS.flatMap((m) => m.switches ?? []), ...Object.values(ROUTES).flatMap((g) => g.routes.flatMap((r) => r.when ?? []))];

/** working: a run is going now. waiting: work is queued. today: did something in the last 24 hours. quiet: nothing in that time. off: switched off. */
export type FlowState = 'working' | 'waiting' | 'today' | 'quiet' | 'off';

export interface FlowStep {
  name: string;
  agent: string;
  agentName: string;
  /** The model it is set to, or the other AI that did its latest run in the last 24 hours. */
  model: string;
  /** Its latest run was on another AI than the one it is set to (a newer version of the same one is not another). */
  standIn: boolean;
  /** An agent it needs is switched off, so this step takes no new work. */
  off: boolean;
  running: number;
  queued: number;
  done24h: number;
  failed24h: number;
  lastAt: string | null;
}
export interface FlowMakerView extends Named<FlowMaker> {
  run: MakerRun;
  state: FlowState;
  steps: FlowStep[];
  running: number;
  done24h: number;
  failed24h: number;
  lastAt: string | null;
  stores: FlowStore[];
  /** What a maker outside HQ says it is doing, when it reports that. */
  doing: string | null;
  onlyAnswers?: true;
}
export interface FlowGame {
  key: string;
  name: string;
  state: ContentGame['state'];
  content: string;
  store: FlowStore;
  routes: FlowRoute[];
  /** Days still stored after today; null for a game that draws from a pool. */
  daysLeft: number | null;
  storedThrough: string | null;
  /** When a day of this game was last added; and when one was last added or changed. */
  lastStoredAt: string | null;
  lastChangedAt: string | null;
  /** Agents are making something for this game right now. */
  working: boolean;
}
export interface FlowJob {
  id: string;
  maker: FlowMaker;
  step: string;
  agentName: string;
  model: string | null;
  game: string | null;
  status: 'running' | 'done' | 'failed';
  at: string;
}
export interface ContentFlow {
  at: string;
  paused: boolean;
  sources: ReadonlyArray<Named<FlowSource>>;
  inputs: typeof INPUTS;
  makers: FlowMakerView[];
  stores: typeof STORES;
  games: FlowGame[];
  now: FlowJob[];
  recent: FlowJob[];
}

const DAY_MS = 86_400_000;
const STEP_OF = new Map(MAKERS.flatMap((m) => m.steps.flatMap((s) => s.kinds.map((k) => [k, { maker: m.key, step: s.name }] as const))));
const KINDS = [...STEP_OF.keys()];

export interface KindCount {
  kind: string;
  /** The game a day's round is for; null for work that goes into the shared question bank. */
  game?: string | null;
  status: string;
  n: number;
  last: Date | null;
}
export interface AgentNow {
  slug: string;
  name: string;
  provider: string;
  model: string;
  /** The AI of its latest run in the last day, and whose it is; null: it did not run. */
  used: string | null;
  usedProvider: string | null;
  status: string;
}
type JobRow = { id: string; kind: string; status: string; agent_slug: string; model: string | null; game: string | null; at: Date };

const latest = (...times: Array<string | null>): string | null => times.reduce((a, b) => (b && (!a || b > a) ? b : a), null);

/** What a maker outside HQ tells us about itself. */
export interface Report { running: boolean; doing: string }
/** Pure: heard from lately, and with something in hand: "Idle", "Started", "Stopped" and a finished day are not work. */
const atWork = (r: Report | null): boolean => Boolean(r?.running) && !/^(idle|started|stopped|day built)\b/i.test(r!.doing);

/** Pure: the AI an agent works on now. A stand-in is another company's: a run on an older AI of its own only means that its setting changed since. */
export function modelNow(a: Pick<AgentNow, 'provider' | 'model' | 'used' | 'usedProvider'> | undefined): { model: string; standIn: boolean } {
  const standIn = Boolean(a?.used && a.usedProvider !== a.provider);
  return { model: standIn ? a!.used! : a?.model ?? '', standIn };
}

/** Pure: a maker as the map shows it. `stored`: the last time a day of one of its games was first stored, for makers of days with no jobs. */
export function makerView(def: MakerDef, counts: readonly KindCount[], agents: ReadonlyMap<string, AgentNow>, on: (key: string) => boolean, stored: string | null, now: Date, report: Report | null = null, makerOn: (id: string) => boolean = () => true): FlowMakerView {
  const { steps: defs, switches, outside, store, ...named } = def;
  const steps = defs.map((s): FlowStep => {
    const mine = counts.filter((c) => s.kinds.includes(c.kind));
    const n = (status: string) => mine.filter((c) => c.status === status).reduce((t, c) => t + c.n, 0);
    const a = agents.get(s.agent);
    return {
      name: s.name, agent: s.agent, agentName: [a?.name ?? s.agent, ...(s.with ?? []).map((w) => agents.get(w)?.name ?? w)].join(', '),
      ...modelNow(a), off: [s.agent, ...(s.with ?? [])].some((w) => (agents.get(w)?.status ?? 'active') !== 'active'),
      running: n('running'), queued: n('queued'), done24h: n('done'), failed24h: n('failed'),
      lastAt: latest(...mine.map((c) => c.last?.toISOString() ?? null)),
    };
  });
  const sum = (k: 'running' | 'queued' | 'done24h' | 'failed24h') => steps.reduce((t, s) => t + s[k], 0);
  // Code works without its reader too, for the games that have none.
  const code = def.run === 'code';
  const lastAt = (steps.length && !code) || def.onlyAnswers ? latest(...steps.map((s) => s.lastAt)) : latest(stored, ...steps.map((s) => s.lastAt));
  const off = (switches && !switches.some(on)) || (steps.length > 0 && !code && steps.every((s) => s.off)) || (outside && !makerOn(outside));
  const state: FlowState = sum('running') > 0 || atWork(report) ? 'working'
    : off ? 'off'
    : sum('queued') > 0 ? 'waiting'
    : lastAt && now.getTime() - Date.parse(lastAt) < DAY_MS ? 'today' : 'quiet';
  return { ...named, state, steps, running: sum('running'), done24h: sum('done24h'), failed24h: sum('failed24h'), lastAt, stores: [...new Set([store, ...Object.values(ROUTES).filter((g) => g.routes.some((r) => r.maker === def.key)).map((g) => g.store)])], doing: atWork(report) ? report!.doing : null };
}

const jobView = (agents: ReadonlyMap<string, AgentNow>) => (r: JobRow): FlowJob => ({
  id: r.id, ...STEP_OF.get(r.kind)!, agentName: agents.get(r.agent_slug)?.name ?? r.agent_slug, model: r.model, game: r.game,
  status: r.status as FlowJob['status'], at: r.at.toISOString(),
});

const liveCache = ttlCache<'flow', FlowParts>(4_000);
const dayCache = ttlCache<'day', { counts: KindCount[]; recent: JobRow[] }>(30_000);
const storedCache = ttlCache<'stored', { added: Map<string, string>; changed: Map<string, string> }>(60_000);

/** Every agent with the AI of its latest run in the last 24 hours (`used`). */
export const agentsNow = () => sql<AgentNow[]>`
  SELECT a.slug, a.name, a.provider, a.model, a.status, r.model AS used, r.provider AS "usedProvider"
    FROM harness.agents a LEFT JOIN LATERAL (
      SELECT model, provider FROM harness.runs WHERE agent_slug = a.slug AND status IN ('running', 'succeeded') AND started_at > now() - interval '24 hours' ORDER BY started_at DESC LIMIT 1) r ON true`;

/** The Question Checker's rounds use the same job kind as Kick Off's check and are not its work. */
const notBank = () => sql`(j.input ->> 'line') IS DISTINCT FROM 'bank'`;

/** What ended in the last day. No index covers it, so it is read apart, twice a minute at most. */
async function lastDay(): Promise<{ counts: KindCount[]; recent: JobRow[] }> {
  const [counts, recent] = await boundedAll([
    // A cancelled job did no work: its line must not look as if it ran.
    () => sql<KindCount[]>`
      SELECT j.kind, j.status, coalesce(d.game, j.input ->> 'game') AS game, count(*)::int AS n, max(j.finished_at) AS last
        FROM harness.jobs j LEFT JOIN harness.day_rounds d ON d.id = j.day_round_id
       WHERE j.kind = ANY(${KINDS}) AND ${notBank()} AND j.status IN ('done', 'failed') AND j.finished_at > now() - interval '24 hours'
       GROUP BY 1, 2, 3`,
    () => sql<JobRow[]>`
      SELECT j.id, j.kind, j.status, j.agent_slug, coalesce(d.game, j.input ->> 'game') AS game, j.finished_at AS at, NULL::text AS model
        FROM harness.jobs j LEFT JOIN harness.day_rounds d ON d.id = j.day_round_id
       WHERE j.status IN ('done', 'failed') AND j.kind = ANY(${KINDS}) AND ${notBank()} AND j.finished_at > now() - interval '24 hours'
       ORDER BY j.finished_at DESC LIMIT 12`,
  ], 1);
  return { counts, recent };
}

/** When each daily game last had a day added, and when one was last added or changed. Small tables, read once a minute. */
async function lastStored(): Promise<{ added: Map<string, string>; changed: Map<string, string> }> {
  const columns = await sql<Array<{ table_name: string; column_name: string }>>`
    SELECT table_name, column_name FROM information_schema.columns
     WHERE table_schema = 'public' AND column_name IN ('created_at', 'updated_at') AND table_name = ANY(${DAILY_GAMES.map((g) => g.table)})`;
  const has = new Set(columns.map((c) => `${c.table_name}.${c.column_name}`));
  // Table names come from the fixed list, never from input.
  const last = (table: string, column: string) => (has.has(`${table}.${column}`) ? `max(${column})` : 'NULL::timestamptz');
  const rows = await sql.unsafe<Array<{ key: string; added: Date | null; changed: Date | null }>>(
    DAILY_GAMES.filter((g) => has.has(`${g.table}.created_at`) || has.has(`${g.table}.updated_at`))
      .map((g) => `SELECT '${g.key}' AS key, ${last(g.table, 'created_at')} AS added, ${last(g.table, 'updated_at')} AS changed FROM public.${g.table}`).join(' UNION ALL ') || "SELECT '' AS key, NULL::timestamptz AS added, NULL::timestamptz AS changed WHERE false");
  const by = (k: 'added' | 'changed') => new Map(rows.filter((r) => r[k]).map((r) => [r.key, new Date(r[k]!).toISOString()]));
  return { added: by('added'), changed: by('changed') };
}

/** What the map and the pages of single games are drawn from. */
export interface FlowParts {
  flow: ContentFlow;
  counts: KindCount[];
  agents: ReadonlyMap<string, AgentNow>;
  on: (key: string) => boolean;
  builder: Report | null;
}

async function build(now: Date): Promise<FlowParts> {
  const [map, stored, ended, open, agentRows, running, builder, switches, settings] = await boundedAll([
    () => contentMap.overview(7, now),
    () => storedCache.get('stored', lastStored),
    () => dayCache.get('day', lastDay),
    // A job whose lease ran out has no worker any more, whatever its row says.
    () => sql<KindCount[]>`
      SELECT j.kind, j.status, coalesce(d.game, j.input ->> 'game') AS game, count(*)::int AS n, max(j.started_at) AS last
        FROM harness.jobs j LEFT JOIN harness.day_rounds d ON d.id = j.day_round_id
       WHERE j.kind = ANY(${KINDS}) AND ${notBank()} AND (j.status = 'queued' OR (j.status = 'running' AND j.lease_until > now()))
       GROUP BY 1, 2, 3`,
    agentsNow,
    () => sql<JobRow[]>`
      SELECT j.id, j.kind, j.status, j.agent_slug, coalesce(d.game, j.input ->> 'game') AS game, coalesce(j.started_at, j.created_at) AS at,
             (SELECT r.model FROM harness.runs r WHERE r.agent_slug = j.agent_slug AND r.started_at >= j.started_at AND r.job_id = j.id ORDER BY r.started_at DESC LIMIT 1) AS model
        FROM harness.jobs j LEFT JOIN harness.day_rounds d ON d.id = j.day_round_id
       WHERE j.status = 'running' AND j.lease_until > now() AND j.kind = ANY(${KINDS}) AND ${notBank()} ORDER BY j.started_at DESC LIMIT 30`,
    () => builderStatus(sql, now),
    () => sql<Array<{ key: string; value: unknown }>>`SELECT key, value FROM harness.policies WHERE key = ANY(${SWITCHES})`,
    () => sql<Array<{ paused: boolean }>>`SELECT paused FROM harness.settings WHERE id`,
  ]);
  const agents = new Map(agentRows.map((a) => [a.slug, a]));
  const on = new Set(switches.filter((s) => s.value === true).map((s) => s.key));
  const madeBy = (maker: FlowMaker) => Object.keys(ROUTES).filter((key) => routesNow(key, (k) => on.has(k)).some((r) => r.maker === maker));
  const counts = [...ended.counts, ...open];
  const makers = MAKERS.map((m) => makerView(m, counts, agents, (k) => on.has(k), latest(...madeBy(m.key).map((g) => stored.added.get(g) ?? null)), now, m.key === 'longshot' ? builder : null, makerIsOn));
  const nowJobs = running.map(jobView(agents));
  // A question goes to every game that reads the bank, so those jobs name no game; a day names its own.
  const busy = new Set([...nowJobs.flatMap((j) => (j.game ? [j.game] : madeBy(j.maker))), ...makers.filter((m) => m.doing !== null).flatMap((m) => madeBy(m.key))]);
  const games = map.games.flatMap((g): FlowGame[] => {
    const r = ROUTES[g.key];
    if (!r) return [];
    return [{
      key: g.key, name: g.name, state: g.state, content: g.content, store: r.store, routes: routesNow(g.key, (k) => on.has(k)),
      daysLeft: g.calendar && g.group !== 'live' ? g.calendar.daysLeft : null, storedThrough: g.calendar?.storedThrough ?? null,
      lastStoredAt: stored.added.get(g.key) ?? null, lastChangedAt: stored.changed.get(g.key) ?? null, working: g.state !== 'paused' && busy.has(g.key),
    }];
  });
  const flow: ContentFlow = { at: now.toISOString(), paused: settings[0]?.paused ?? false, sources: SOURCES, inputs: INPUTS, makers, stores: STORES, games, now: nowJobs, recent: ended.recent.map(jobView(agents)) };
  return { flow, counts, agents, on: (k) => on.has(k), builder };
}

export const contentFlow = {
  /** The map with what is running now. Several open tabs share one read every few seconds. */
  view: async (now: Date = new Date()): Promise<ContentFlow> => (await contentFlow.parts(now)).flow,
  parts: (now: Date = new Date()): Promise<FlowParts> => liveCache.get('flow', () => build(now)),
  clearCache(): void {
    liveCache.clear();
    dayCache.clear();
    storedCache.clear();
  },
};
