/** Turns batches from phones into rows. No database here. */
import { problemFingerprint } from './app-telemetry.fingerprint.js';
import type { Step, StepKind, Telemetry } from './app-telemetry.schemas.js';

const PAST_MS = 14 * 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const GEORGIA_MS = 4 * HOUR_MS;
/** The phone's clock may be read a moment apart for the start and the first problem. */
const SAME_RUN_SLACK_MS = 5_000;
/** Steps are kept 45 days and tell a batch sent again from a new one; an older session could count twice. */
const OLDEST_SESSION_MS = 40 * DAY_MS;
/** What one batch can add to the counts; the rest of it is counted under OTHER. */
export const MAX_NAMES_PER_BATCH = 60;
export const OTHER = 'other';
/** What one process adds to the counts of a day: names of screens and buttons, and versions; again the rest is OTHER. */
export const MAX_NAMES_PER_DAY = 3_000;
export const MAX_VERSIONS_PER_DAY = 50;
/** Rows of counts one process touches in a day: a name counts again for every hour, version and kind it is seen with. */
export const MAX_COUNT_ROWS_PER_DAY = 50_000;
const UNKNOWN_VERSION = 'unknown';

export interface ProblemRow {
  id: string; fingerprint: string; kind: string; fatal: boolean; name: string; message: string; stack: string; screen: string;
  trail: Step[]; info: Record<string, string | number | boolean>; session_id: string | null; install: string; user_id: string | null;
  platform: string; os: string | null; model: string | null; memory_mb: number | null; graphics: string | null;
  app_version: string; build: string | null; update_id: string | null; test: boolean; happened_at: string;
}

export interface SessionRow {
  id: string; install: string; user_id: string | null; platform: string; os: string | null; model: string | null;
  memory_mb: number | null; app_version: string; build: string | null; update_id: string | null; locale: string | null;
  graphics: string | null; test: boolean; country: string | null; started_at: string; last_at: string; last_seq: number;
  screens: number; taps: number; dead_taps: number; angry_taps: number; events: number; problems: number; crashed: boolean;
}

export interface CountRow {
  bucket: 'h' | 'd'; kind: string; at: string; platform: string; app_version: string; test: boolean; screen: string; name: string; n: number;
}

export interface BatchRow {
  session: SessionRow;
  seq: number;
  steps: Step[];
  problems: ProblemRow[];
  bytes: number;
  /** The verified login the batch came with; the account behind it is looked up when it is written. */
  login: Login | null;
}
export interface Login { provider: string; subject: string }

/** Phone clocks are untrusted: nothing happens in the future, or more than 14 days ago (contract). */
export function clampAppTime(ms: number, receivedAt: number): number {
  return Math.min(Math.max(ms, receivedAt - PAST_MS), receivedAt);
}

export const isTooOld = (started: number, receivedAt: number) => started < receivedAt - OLDEST_SESSION_MS;

const STEP_COUNTER: Partial<Record<StepKind, 'screens' | 'taps' | 'dead_taps' | 'angry_taps' | 'events'>> = {
  s: 'screens', t: 'taps', d: 'dead_taps', r: 'angry_taps', e: 'events',
};

export function buildBatch(
  input: Telemetry,
  context: { receivedAt: number; login: Login | null; country: string | null; bytes: number },
): BatchRow {
  const { session: phone } = input;
  const started = clampAppTime(phone.started, context.receivedAt);
  const lastMs = input.steps.reduce((max, step) => Math.max(max, step[0]), 0);
  const session: SessionRow = {
    id: phone.id, install: phone.install, user_id: null, platform: phone.platform, os: phone.os, model: phone.model,
    memory_mb: phone.memoryMb, app_version: phone.appVersion || UNKNOWN_VERSION, build: phone.build, update_id: phone.update, locale: phone.locale,
    graphics: phone.graphics, test: phone.test, country: context.country,
    started_at: new Date(started).toISOString(), last_at: new Date(clampAppTime(phone.started + lastMs, context.receivedAt)).toISOString(),
    last_seq: input.seq, screens: 0, taps: 0, dead_taps: 0, angry_taps: 0, events: 0, problems: 0, crashed: false,
  };
  for (const step of input.steps) {
    const counter = STEP_COUNTER[step[1]];
    if (counter) session[counter] += 1;
  }
  const problems = input.problems.map((p): ProblemRow => {
    // The system can report how an earlier run ended without the app knowing which run that was, or who played.
    const unknownRun = p.info.unmatched === true || (p.session === phone.id && p.at < phone.started - SAME_RUN_SLACK_MS);
    const of = p.version?.appVersion ? p.version
      : p.session === phone.id && !unknownRun ? { appVersion: session.app_version, build: phone.build, update: phone.update }
        : { appVersion: UNKNOWN_VERSION, build: null, update: null };
    return {
      id: p.id, fingerprint: problemFingerprint(p), kind: p.kind, fatal: p.fatal,
      name: p.name, message: p.message, stack: p.stack, screen: p.screen, trail: p.trail, info: p.info,
      session_id: unknownRun ? null : p.session, install: phone.install, user_id: null, platform: phone.platform,
      os: phone.os, model: phone.model, memory_mb: phone.memoryMb, graphics: phone.graphics,
      app_version: of.appVersion, build: of.build, update_id: of.update,
      test: phone.test, happened_at: new Date(clampAppTime(p.at, context.receivedAt)).toISOString(),
    };
  });
  return { session, seq: input.seq, steps: input.steps, problems, bytes: context.bytes, login: context.login };
}

/** The screen open at the end of a batch, given the one open at its start. */
export function lastScreen(steps: Step[], before: string | null): string | null {
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const step = steps[i]!;
    if (step[1] === 's') return step[2];
  }
  return before;
}

/** What is known about a session when a batch or a problem names it. */
export interface Owner {
  install: string; user_id: string | null; platform: string; os: string | null; model: string | null; memory_mb: number | null;
  graphics: string | null; app_version: string; build: string | null; update_id: string | null; test: boolean; last_seq: number;
}

/**
 * A problem belongs to the session it happened in: its phone and its player come from there. A session nobody has heard
 * of is reported by the same phone, but maybe not by the same player; one of another phone is not touched at all.
 */
export function attributeProblem(problem: ProblemRow, reporter: string, owner: Owner | undefined): ProblemRow {
  if (!problem.session_id || !owner) return problem;
  if (owner.install !== problem.install) return { ...problem, session_id: null };
  if (problem.session_id === reporter) return { ...problem, user_id: owner.user_id };
  return {
    ...problem, user_id: owner.user_id, platform: owner.platform, os: owner.os, model: owner.model, memory_mb: owner.memory_mb,
    graphics: owner.graphics, test: owner.test,
    ...(problem.app_version === UNKNOWN_VERSION && { app_version: owner.app_version, build: owner.build, update_id: owner.update_id }),
  };
}

/** What a problem adds to its session, or all there is when nothing else has been heard of it. */
export function sessionOfProblem(problem: ProblemRow, reporter: SessionRow): SessionRow {
  return {
    ...reporter,
    id: problem.session_id!, user_id: problem.user_id, test: problem.test, app_version: problem.app_version, build: problem.build, update_id: problem.update_id,
    started_at: problem.happened_at, last_at: problem.happened_at, last_seq: -1,
    screens: 0, taps: 0, dead_taps: 0, angry_taps: 0, events: 0, problems: 1, crashed: problem.fatal,
  };
}

/** Adds `next` to what the same flush already holds for that session; the newest batch describes the phone. */
export function mergeSession(held: SessionRow | undefined, next: SessionRow): SessionRow {
  if (!held) return { ...next };
  const [newer, older] = next.last_seq >= held.last_seq ? [next, held] : [held, next];
  return {
    ...newer,
    user_id: older.user_id ?? newer.user_id,
    country: newer.country ?? older.country,
    test: held.last_seq < 0 ? next.test : next.last_seq < 0 ? held.test : held.test || next.test,
    started_at: held.started_at < next.started_at ? held.started_at : next.started_at,
    last_at: held.last_at > next.last_at ? held.last_at : next.last_at,
    screens: held.screens + next.screens, taps: held.taps + next.taps, dead_taps: held.dead_taps + next.dead_taps,
    angry_taps: held.angry_taps + next.angry_taps, events: held.events + next.events, problems: held.problems + next.problems,
    crashed: held.crashed || next.crashed,
  };
}

const hourOf = (ms: number) => Math.floor(ms / HOUR_MS) * HOUR_MS;
/** Midnight in Georgia (UTC+4 all year). */
export const georgiaDayOf = (ms: number) => Math.floor((ms + GEORGIA_MS) / DAY_MS) * DAY_MS - GEORGIA_MS;

const COUNTED: ReadonlySet<StepKind> = new Set(['s', 't', 'd', 'r', 'n']);

/** The names a process has counted today, so that made-up ones cannot fill the table. */
export class DailyNames {
  private day = 0;
  private readonly names = new Set<string>();
  private readonly versions = new Set<string>();
  private readonly rows = new Set<string>();

  private allow(held: Set<string>, value: string, max: number, now: number): boolean {
    const day = georgiaDayOf(now);
    if (day !== this.day) {
      this.day = day;
      this.names.clear();
      this.versions.clear();
      this.rows.clear();
    }
    if (held.has(value)) return true;
    if (held.size >= max) return false;
    held.add(value);
    return true;
  }

  name(screen: string, name: string, now = Date.now()): boolean {
    return this.allow(this.names, `${screen}\u0001${name}`, MAX_NAMES_PER_DAY, now);
  }

  row(key: string, now = Date.now()): boolean {
    return this.allow(this.rows, key, MAX_COUNT_ROWS_PER_DAY, now);
  }

  version(version: string, now = Date.now()): boolean {
    return this.allow(this.versions, version, MAX_VERSIONS_PER_DAY, now);
  }
}

/** What the overview shows, added up per Georgia day and, except for the many names of buttons, per hour. */
export class Counts {
  private readonly rows = new Map<string, CountRow>();

  constructor(private readonly names = new DailyNames()) {}

  private add(kind: string, ms: number, session: Pick<SessionRow, 'platform' | 'app_version' | 'test'>, screenName: string, label: string): void {
    const rest = [OTHER, kind === 't' ? OTHER : ''] as const;
    const wanted = this.names.name(screenName, label) ? [screenName, label] as const : rest;
    const known = this.names.version(session.app_version) ? session.app_version : OTHER;
    for (const bucket of kind === 't' ? ['d'] as const : ['d', 'h'] as const) {
      const at = new Date(bucket === 'h' ? hourOf(ms) : georgiaDayOf(ms)).toISOString();
      const keyOf = (version: string, [screen, name]: readonly [string, string]) => [bucket, kind, at, session.platform, version, session.test, screen, name].join('\u0001');
      const [version, [screen, name]] = this.names.row(keyOf(known, wanted)) ? [known, wanted] : [OTHER, rest];
      const key = keyOf(version, [screen, name]);
      const row = this.rows.get(key);
      if (row) row.n += 1;
      else this.rows.set(key, { bucket, kind, at, platform: session.platform, app_version: version, test: session.test, screen, name, n: 1 });
    }
  }

  /** A batch covers about a minute: all of it counts at the time of its last step. */
  addSteps(batch: BatchRow, screenBefore: string | null): void {
    const at = Date.parse(batch.session.last_at);
    const names = new Set<string>();
    let screen = screenBefore ?? '';
    for (const [, kind, name] of batch.steps) {
      if (kind === 's') screen = name;
      if (!COUNTED.has(kind)) continue;
      // Digits in a label (a price, a level, a clock) would make a new button of every value.
      const label = kind === 't' ? name.replace(/\d+/g, '#') : '';
      const key = [kind, screen, label].join('\u0001');
      if (names.size < MAX_NAMES_PER_BATCH) names.add(key);
      if (names.has(key)) this.add(kind, at, batch.session, screen, label);
      else this.add(kind, at, batch.session, OTHER, kind === 't' ? OTHER : '');
    }
  }

  addProblem(problem: ProblemRow): void {
    this.add('p', Date.parse(problem.happened_at), problem, problem.screen, '');
  }

  list(): CountRow[] {
    return [...this.rows.values()];
  }
}
