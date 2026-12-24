/**
 * Writes batches in one short transaction. A batch or problem already stored changes nothing: every count is taken only
 * from rows this transaction inserted. Rows are always locked in the same order (sessions, steps, problems, groups,
 * counts, each sorted), so two replicas never wait for each other in a circle.
 */
import { sql, withStatementTimeout } from '../../db/index.js';
import {
  attributeProblem, Counts, DailyNames, lastScreen, mergeSession, sessionOfProblem, type BatchRow, type Owner, type ProblemRow, type SessionRow,
} from './app-telemetry.rows.js';
import { isNewer, type SeenIn } from './app-telemetry.versions.js';

/** For the whole transaction: every statement gets what the ones before it left. */
const TRANSACTION_MS = 4_000;
const IDLE_MS = 2_000;
type Db = typeof sql;
const dailyNames = new DailyNames();

export class TelemetryWriteTimeout extends Error {
  constructor() { super('App telemetry write took too long'); }
}

const loginKey = (login: { provider: string; subject: string }) => `${login.provider}:${login.subject}`;

/** The existing accounts behind the logins of these batches. None is ever made here. */
async function accounts(tx: Db, batches: BatchRow[]): Promise<Map<string, string>> {
  const logins = [...new Map(batches.flatMap((b) => (b.login ? [[loginKey(b.login), b.login] as const] : []))).values()];
  if (logins.length === 0) return new Map();
  // The deletion of an account takes this lock alone and then clears what is stored (app_telemetry_on_account_deleted):
  // with the lock, what is written here is seen by it; without it, the account is going and gets nothing more.
  const rows = await tx<{ provider: string; subject: string; user_id: string; held: boolean }[]>`
    SELECT i.provider, i.subject, i.user_id, pg_try_advisory_xact_lock_shared(hashtextextended('app-telemetry-user:' || i.user_id, 0)) AS held
      FROM jsonb_to_recordset(${tx.json(logins as never)}) AS l(provider text, subject text)
      JOIN user_identities i ON i.provider = l.provider AND i.subject = l.subject`;
  if (rows.length === 0) return new Map();
  const live = new Set((await tx<{ id: string }[]>`
    SELECT id FROM users WHERE id = ANY(${rows.filter((r) => r.held).map((r) => r.user_id)}::uuid[]) AND NOT is_deleted`).map((r) => r.id));
  return new Map(rows.filter((r) => live.has(r.user_id)).map((r) => [loginKey(r), r.user_id]));
}

/**
 * Before anything else is written: sessions nobody has heard of get their row, so of two phones that name the same one
 * at the same time only one owns it, and every row stays locked to the end. Gives the ids of the rows made here.
 */
async function claimSessions(tx: Db, sessions: SessionRow[]): Promise<Set<string>> {
  const rows = await tx<{ id: string }[]>`
    INSERT INTO analytics.app_sessions
      (id, install, platform, os, model, memory_mb, graphics, app_version, build, update_id, test, started_at, last_at, last_seq)
    SELECT t.id, t.install, t.platform, t.os, t.model, t.memory_mb, t.graphics, t.app_version, t.build, t.update_id, t.test,
           t.started_at, t.last_at, -1
      FROM jsonb_to_recordset(${tx.json(sessions as never)}) AS t(
        id uuid, install uuid, platform text, os text, model text, memory_mb int, graphics text, app_version text, build text,
        update_id text, test boolean, started_at timestamptz, last_at timestamptz)
     ORDER BY t.id
    ON CONFLICT (id) DO NOTHING
    RETURNING id`;
  return new Set(rows.map((r) => r.id));
}

async function ownersOf(tx: Db, ids: string[]): Promise<Map<string, Owner>> {
  const rows = await tx<(Owner & { id: string })[]>`
    SELECT id, install, user_id, platform, os, model, memory_mb, graphics, app_version, build, update_id, test, last_seq
      FROM analytics.app_sessions WHERE id = ANY(${ids}::uuid[]) ORDER BY id FOR UPDATE`;
  return new Map(rows.map(({ id, ...owner }) => [id, owner]));
}

interface ScreenAt { seq: number; screen: string }

async function screensBefore(tx: Db, batches: BatchRow[]): Promise<Map<string, ScreenAt>> {
  const keys = batches.filter((b) => b.seq > 0).map((b) => ({ session_id: b.session.id, seq: b.seq }));
  if (keys.length === 0) return new Map();
  const rows = await tx<{ session_id: string; seq: number; last_screen: string; last_seq: number }[]>`
    SELECT b.session_id, b.seq, p.last_screen, p.last_seq
      FROM jsonb_to_recordset(${tx.json(keys)}) AS b(session_id uuid, seq int)
      CROSS JOIN LATERAL (
        SELECT s.last_screen, s.seq AS last_seq FROM analytics.app_steps s
         WHERE s.session_id = b.session_id AND s.seq < b.seq AND s.last_screen IS NOT NULL
         ORDER BY s.seq DESC LIMIT 1) p`;
  return new Map(rows.map((r) => [`${r.session_id}:${r.seq}`, { seq: r.last_seq, screen: r.last_screen }]));
}

async function insertProblems(tx: Db, problems: ProblemRow[]): Promise<Set<string>> {
  if (problems.length === 0) return new Set();
  const rows = await tx<{ id: string }[]>`
    INSERT INTO analytics.app_problems
      (id, fingerprint, kind, fatal, name, message, stack, screen, trail, info, session_id, install, user_id, platform, os,
       model, memory_mb, graphics, app_version, build, update_id, test, happened_at)
    SELECT t.id, t.fingerprint, t.kind, t.fatal, t.name, t.message, t.stack, t.screen, t.trail, t.info, t.session_id, t.install,
           t.user_id, t.platform, t.os, t.model, t.memory_mb, t.graphics, t.app_version, t.build, t.update_id, t.test, t.happened_at
      FROM jsonb_to_recordset(${tx.json(problems as never)}) AS t(
        id uuid, fingerprint text, kind text, fatal boolean, name text, message text, stack text, screen text, trail jsonb,
        info jsonb, session_id uuid, install uuid, user_id uuid, platform text, os text, model text, memory_mb int,
        graphics text, app_version text, build text, update_id text, test boolean, happened_at timestamptz)
     ORDER BY t.id
    ON CONFLICT (id) DO NOTHING
    RETURNING id`;
  return new Set(rows.map((r) => r.id));
}

async function upsertSessions(tx: Db, sessions: SessionRow[]): Promise<void> {
  if (sessions.length === 0) return;
  await tx`
    INSERT INTO analytics.app_sessions AS s
      (id, install, user_id, platform, os, model, memory_mb, app_version, build, update_id, locale, graphics, test, country,
       started_at, last_at, last_seq, screens, taps, dead_taps, angry_taps, events, problems, crashed)
    SELECT t.id, t.install, t.user_id, t.platform, t.os, t.model, t.memory_mb, t.app_version, t.build, t.update_id, t.locale,
           t.graphics, t.test, t.country, t.started_at, t.last_at, t.last_seq, t.screens, t.taps, t.dead_taps, t.angry_taps,
           t.events, t.problems, t.crashed
      FROM jsonb_to_recordset(${tx.json(sessions as never)}) AS t(
        id uuid, install uuid, user_id uuid, platform text, os text, model text, memory_mb int, app_version text, build text,
        update_id text, locale text, graphics text, test boolean, country char(2), started_at timestamptz,
        last_at timestamptz, last_seq int, screens int, taps int, dead_taps int, angry_taps int, events int, problems int,
        crashed boolean)
     ORDER BY t.id
    ON CONFLICT (id) DO UPDATE SET
      user_id     = COALESCE(s.user_id, excluded.user_id),
      os          = CASE WHEN excluded.last_seq >= s.last_seq THEN excluded.os ELSE s.os END,
      app_version = CASE WHEN excluded.last_seq >= s.last_seq THEN excluded.app_version ELSE s.app_version END,
      build       = CASE WHEN excluded.last_seq >= s.last_seq THEN excluded.build ELSE s.build END,
      update_id   = CASE WHEN excluded.last_seq >= s.last_seq THEN excluded.update_id ELSE s.update_id END,
      locale      = CASE WHEN excluded.last_seq >= s.last_seq THEN excluded.locale ELSE s.locale END,
      graphics    = CASE WHEN excluded.last_seq >= s.last_seq THEN excluded.graphics ELSE s.graphics END,
      -- What a later run reported (-1) does not know whether this one was a test; its own batches do.
      test        = CASE WHEN s.last_seq < 0 THEN excluded.test WHEN excluded.last_seq < 0 THEN s.test ELSE s.test OR excluded.test END,
      country     = COALESCE(s.country, excluded.country),
      started_at  = LEAST(s.started_at, excluded.started_at),
      last_at     = GREATEST(s.last_at, excluded.last_at),
      last_seq    = GREATEST(s.last_seq, excluded.last_seq),
      screens     = s.screens + excluded.screens,
      taps        = s.taps + excluded.taps,
      dead_taps   = s.dead_taps + excluded.dead_taps,
      angry_taps  = s.angry_taps + excluded.angry_taps,
      events      = s.events + excluded.events,
      problems    = s.problems + excluded.problems,
      crashed     = s.crashed OR excluded.crashed
    WHERE s.install = excluded.install`;
}

/** Remembers when a group was first seen, and reopens a fixed one that happens in something newer. */
async function touchGroups(tx: Db, problems: ProblemRow[]): Promise<void> {
  const real = problems.filter((p) => !p.test);
  if (real.length === 0) return;
  const first = new Map<string, string>();
  for (const p of real) {
    const held = first.get(p.fingerprint);
    if (!held || p.happened_at < held) first.set(p.fingerprint, p.happened_at);
  }
  const rows = [...first].map(([fingerprint, first_seen]) => ({ fingerprint, first_seen }));
  await tx`
    INSERT INTO analytics.app_problem_groups AS g (fingerprint, first_seen)
    SELECT t.fingerprint, t.first_seen
      FROM jsonb_to_recordset(${tx.json(rows)}) AS t(fingerprint text, first_seen timestamptz)
     ORDER BY t.fingerprint
    ON CONFLICT (fingerprint) DO UPDATE SET first_seen = excluded.first_seen WHERE excluded.first_seen < g.first_seen`;
  const fixed = await tx<{ fingerprint: string; fixed_in: SeenIn | null; state_at: Date }[]>`
    SELECT fingerprint, fixed_in, state_at FROM analytics.app_problem_groups
     WHERE fingerprint = ANY(${rows.map((r) => r.fingerprint)}) AND state = 'fixed'`;
  const back = fixed
    .filter((g) => real.some((p) => p.fingerprint === g.fingerprint && Date.parse(p.happened_at) > g.state_at.getTime()
      && p.info.unmatched !== true && isNewer(p, g.fixed_in ?? { versions: {}, updates: [] })))
    .map((g) => g.fingerprint)
    .sort();
  if (back.length === 0) return;
  await tx`
    UPDATE analytics.app_problem_groups SET state = 'came_back', state_at = now(), state_by = NULL
     WHERE fingerprint = ANY(${back}) AND state = 'fixed'`;
}

async function addCounts(tx: Db, counts: Counts): Promise<void> {
  const rows = counts.list();
  if (rows.length === 0) return;
  await tx`
    INSERT INTO analytics.app_counts AS c (bucket, kind, at, platform, app_version, test, screen, name, n)
    SELECT t.bucket, t.kind, t.at, t.platform, t.app_version, t.test, t.screen, t.name, t.n
      FROM jsonb_to_recordset(${tx.json(rows as never)}) AS t(
        bucket text, kind text, at timestamptz, platform text, app_version text, test boolean, screen text, name text, n int)
     ORDER BY t.bucket, t.kind, t.at, t.platform, t.app_version, t.test, t.screen, t.name
    ON CONFLICT (bucket, kind, at, platform, app_version, test, screen, name) DO UPDATE SET n = c.n + excluded.n`;
}

export async function storeBatches(input: BatchRow[]): Promise<void> {
  if (input.length === 0) return;
  const deadline = Date.now() + TRANSACTION_MS;
  await withStatementTimeout(async (raw) => {
    const tx = raw as unknown as Db;
    await tx.unsafe(`SET LOCAL idle_in_transaction_session_timeout = ${IDLE_MS}`);
    const step = async <T>(work: () => Promise<T>): Promise<T> => {
      const left = deadline - Date.now();
      if (left <= 0) throw new TelemetryWriteTimeout();
      await tx.unsafe(`SET LOCAL statement_timeout = ${left}`);
      return work();
    };

    const userOf = await step(() => accounts(tx, input));
    // A session's own batches describe it better than a problem reported by a later one.
    const named = new Map<string, SessionRow>();
    for (const { session } of input) if (!named.has(session.id)) named.set(session.id, session);
    for (const { session, problems } of input) {
      for (const p of problems) if (p.session_id && !named.has(p.session_id)) named.set(p.session_id, sessionOfProblem(p, session));
    }
    const claimed = await step(() => claimSessions(tx, [...named.values()]));
    const owners = await step(() => ownersOf(tx, [...named.keys()]));
    // The first phone and the first account a session is seen with keep it: whoever is signed in when the rest arrives may be someone else.
    for (const { session, login } of input) {
      const owner = owners.get(session.id)!;
      if (owner.install !== session.install) continue;
      owner.user_id ??= login ? userOf.get(loginKey(login)) ?? null : null;
      if (owner.last_seq < 0) Object.assign(owner, { test: session.test, last_seq: session.last_seq });
    }
    const mine = (b: BatchRow) => owners.get(b.session.id)!.install === b.session.install;
    const batches = input.filter(mine)
      .map((b): BatchRow => ({ ...b, session: { ...b.session, user_id: owners.get(b.session.id)!.user_id } }))
      .sort((a, b) => (a.session.id < b.session.id ? -1 : a.session.id > b.session.id ? 1 : a.seq - b.seq));

    const known = await step(() => screensBefore(tx, batches));
    const screenBefore = new Map<BatchRow, string | null>();
    let previous: { session: string; at: ScreenAt } | null = null;
    const steps = batches.map((batch) => {
      // The nearest batch before this one, be it in this flush or stored already.
      const stored = known.get(`${batch.session.id}:${batch.seq}`);
      const here: ScreenAt | null = previous?.session === batch.session.id ? previous.at : null;
      const start = (here && here.seq >= (stored?.seq ?? -1) ? here : stored)?.screen ?? null;
      screenBefore.set(batch, start);
      const end = lastScreen(batch.steps, start);
      if (end !== null) previous = { session: batch.session.id, at: { seq: batch.seq, screen: end } };
      return { session_id: batch.session.id, seq: batch.seq, steps: batch.steps, step_count: batch.steps.length, last_screen: end };
    });
    const inserted = steps.length === 0 ? [] : await step(() => tx<{ session_id: string; seq: number }[]>`
      INSERT INTO analytics.app_steps (session_id, seq, steps, step_count, last_screen)
      SELECT t.session_id, t.seq, t.steps, t.step_count, t.last_screen
        FROM jsonb_to_recordset(${tx.json(steps as never)}) AS t(session_id uuid, seq int, steps jsonb, step_count int, last_screen text)
       ORDER BY t.session_id, t.seq
      ON CONFLICT (session_id, seq) DO NOTHING
      RETURNING session_id, seq`);
    const fresh = new Set(inserted.map((r) => `${r.session_id}:${r.seq}`));
    const problems = input.map((batch) => ({
      reporter: batch.session, rows: batch.problems.map((p) => attributeProblem(p, batch.session.id, owners.get(p.session_id ?? ''))),
    }));
    const newProblems = await step(() => insertProblems(tx, problems.flatMap((p) => p.rows)));

    const sessions = new Map<string, SessionRow>();
    const add = (row: SessionRow) => sessions.set(row.id, mergeSession(sessions.get(row.id), row));
    const counts = new Counts(dailyNames);
    const happened: ProblemRow[] = [];
    for (const batch of batches) {
      // Deleting as we go: the same batch twice in one flush counts once.
      if (!fresh.delete(`${batch.session.id}:${batch.seq}`)) continue;
      add(batch.session);
      counts.addSteps(batch, screenBefore.get(batch)!);
    }
    for (const { reporter, rows } of problems) {
      for (const problem of rows) {
        if (!newProblems.delete(problem.id)) continue;
        happened.push(problem);
        counts.addProblem(problem);
        if (problem.session_id) add(sessionOfProblem(problem, reporter));
      }
    }
    await step(() => upsertSessions(tx, [...sessions.values()]));
    // Claimed for a problem that turned out to be stored already.
    const unused = [...claimed].filter((id) => !sessions.has(id));
    if (unused.length > 0) await step(() => tx`DELETE FROM analytics.app_sessions WHERE id = ANY(${unused}::uuid[])`);
    await step(() => touchGroups(tx, happened));
    await step(() => addCounts(tx, counts));
  }, TRANSACTION_MS);
}
