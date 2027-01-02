import type { sql } from '../../db/index.js';
import { AI_NAME, type SeatRow } from './harness.output.seats.js';

// Work of the agents that waits, as the output alarm sees it: per kind of job, not per agent. Somebody has to hear within the
// hour that nothing of a kind gets done, and why: an AI account that is used up is one reason for all of them and is said once,
// a queue behind more urgent work is none, and everything else has to be looked at.

type Db = typeof sql;
const HOUR = 3_600_000;
const WEEK = 7 * 24 * HOUR;
/** Work is there and none of its kind was done for this long: said. */
const QUIET_MS = HOUR;
/** All agents are at work and more urgent work goes first: an ordinary evening, or the hours after an account came back. Said only when it lasts, counted from when it began. */
const TURN_MS = 4 * HOUR;
/** One job waits so long while others of its kind get done. */
const OLD_MS = 24 * HOUR;
/** The worker writes down every ten minutes that it is there. */
const GONE_MS = HOUR / 2;
/** So long the worker's word on an account counts. It asks again every hour at the latest, and a moment more until it gets to it. */
export const WORD_MINUTES = 75;
/** Work nobody waits for in a game: a report or an email may lie. */
export const NOT_CONTENT = '^(report|outreach|idea|feedback|game_|ask|wish)';
/** What the worker writes on a job that no account could take (it goes back to the queue). */
export const PUT_OFF = (tx: Db) => tx`coalesce(error ILIKE 'waiting for an account%', false)`;

/** The kinds of jobs that are one thing to a person. A kind that is not here is said by its own name. */
const LINES: ReadonlyArray<{ key: string; name: string; kinds: readonly string[] }> = [
  { key: 'new-questions', name: 'New questions', kinds: ['plan', 'make', 'quality_judge', 'fact_check', 'localize', 'locale_check'] },
  { key: 'quality-reader', name: 'Quality Reader', kinds: ['quality_read'] },
  { key: 'day-judge', name: 'Day Judge', kinds: ['day_judge'] },
  { key: 'refused-answers', name: 'Refused answers', kinds: ['refusal_read'] },
  { key: 'daily-types', name: 'Daily Challenges', kinds: ['types_judge', 'types_answer', 'types_facts', 'types_write', 'types_read'] },
  { key: 'transfers', name: 'Transfer news', kinds: ['transfer_news', 'transfer_played'] },
  { key: 'day-builder', name: 'Day Builder', kinds: ['round_plan', 'round_write', 'round_check', 'round_localize', 'round_locale_check'] },
  { key: 'goals', name: 'Guess the Goal', kinds: ['goal_draw', 'goal_check', 'goal_facts', 'goal_read', 'goal_look'] },
  { key: 'live-checks', name: 'Checks of live questions', kinds: ['content_check', 'content_repair', 'doubt_check'] },
  { key: 'repeat-sample', name: 'Weekly reading for repeats', kinds: ['repeat_sample'] },
  { key: 'answer-tester', name: 'Answer Tester', kinds: ['answer_hunt'] },
  { key: 'monday-show', name: 'Monday show', kinds: ['show_check'] },
];
const lineOf = (kind: string) => LINES.find((l) => l.kinds.includes(kind)) ?? { key: kind, name: `${kind[0]!.toUpperCase()}${kind.slice(1).replaceAll('_', ' ')}` };

/** One kind of job. `words`: what the worker wrote lately on those no account could take. `plain`: the oldest of the others. `running`: those an agent really works on: its hold on the job is alive, and it began within the hour. */
export interface KindRow { kind: string; waiting: number; oldest: Date; words: string[] | null; plain: Date | null; done: Date | null; running: number; failed: number; agents: string[]; /** The same jobs by what keeps them: the worker's word on those it has put off (null: none holds now), and since when the first could have started. */ groups: Array<{ word: string | null; n: number; since: string }> }
/** `atWork`: how many agents were at work in the last hour, on average, of `places`. `seen`: when the worker last said that it is there. */
/**
 * `started`: the last start of a worker within the hour. `settingsAt`: when HQ was last paused, unpaused or set. `held`, `heldSince`: the
 * jobs a worker holds by a live lease, however long ago they began. `doneKinds`: of which a job ended well in the last hour.
 */
export interface Machine { places: number; limit: number; claimed: number; atWork: number; lastRun: Date | null; seen: Date | null; started: Date | null; settingsAt: Date; held: number; heldSince: Date | null; doneKinds: string[] }

export async function readKinds(tx: Db, now: Date): Promise<{ kinds: KindRow[]; machine: Machine }> {
  // A job planned for later counts from its time on, one that an account put off since it was made. One whose question has moved on since is given to nobody.
  const kinds = await tx<KindRow[]>`
    WITH due AS (
      SELECT j.kind, j.agent_slug, j.error, j.error_at, coalesce(j.first_due, greatest(j.created_at, j.not_before)) AS since, j.not_before, CASE WHEN ${PUT_OFF(tx)} THEN j.created_at ELSE greatest(j.created_at, j.not_before) END AS at,
             ${PUT_OFF(tx)} AND j.error_at > ${now}::timestamptz - make_interval(mins => ${WORD_MINUTES}) AS said
        FROM harness.jobs j JOIN harness.agents a ON a.slug = j.agent_slug AND a.status = 'active'
       WHERE j.status = 'queued' AND j.kind !~ ${NOT_CONTENT} AND (j.not_before <= ${now} OR ${PUT_OFF(tx)})
         AND (j.item_id IS NULL OR EXISTS (SELECT 1 FROM harness.items i WHERE i.id = j.item_id AND i.version = j.item_version))),
    kinds AS (SELECT kind, min(at) AS oldest FROM due GROUP BY 1),
    -- A word holds while it is fresh, and however old while the job is still put off by it: GPT's week is waited for, days.
    grouped AS (
      SELECT kind, jsonb_agg(jsonb_build_object('word', word, 'n', n, 'since', since)) AS groups FROM (
        SELECT kind, CASE WHEN said OR (not_before > ${now} AND coalesce(error ILIKE 'waiting for an account%', false)) THEN error END AS word, count(*)::int AS n, min(since) AS since FROM due GROUP BY 1, 2) g GROUP BY kind),
    -- Only the kinds that wait, agent by agent along (agent_slug, finished_at): the last one done since the oldest began to wait is enough.
    past AS (
      SELECT k.kind, max(d.finished_at) AS done, coalesce(sum(f.n), 0)::int AS failed,
             (SELECT count(*)::int FROM harness.jobs r WHERE r.status = 'running' AND r.kind = k.kind AND r.lease_until > ${now} AND r.started_at > ${now}::timestamptz - interval '1 hour') AS running
        FROM kinds k CROSS JOIN harness.agents a
        LEFT JOIN LATERAL (SELECT finished_at FROM harness.jobs WHERE agent_slug = a.slug AND finished_at > greatest(k.oldest, ${now}::timestamptz - interval '7 days') AND finished_at <= ${now} AND kind = k.kind AND status = 'done' ORDER BY finished_at DESC LIMIT 1) d ON true
        LEFT JOIN LATERAL (SELECT count(*) AS n FROM harness.jobs WHERE agent_slug = a.slug AND finished_at > ${now}::timestamptz - interval '1 hour' AND finished_at <= ${now} AND kind = k.kind AND status = 'failed') f ON true GROUP BY k.kind)
    SELECT d.kind, count(*)::int AS waiting, min(d.at) AS oldest, (array_agg(d.error ORDER BY d.error_at DESC) FILTER (WHERE d.said))[1:20] AS words, min(d.at) FILTER (WHERE d.said IS NOT TRUE) AS plain,
           p.done, coalesce(p.running, 0) AS running, coalesce(p.failed, 0) AS failed, array_agg(DISTINCT d.agent_slug) AS agents,
           (SELECT groups FROM grouped g WHERE g.kind = d.kind) AS groups
      FROM due d LEFT JOIN past p ON p.kind = d.kind GROUP BY d.kind, p.done, p.running, p.failed ORDER BY d.kind`;
  const [machine] = await tx<Machine[]>`
    SELECT s.max_concurrent_runs AS places, s.daily_run_limit AS limit, coalesce((SELECT n FROM harness.daily_claims WHERE day = (${now}::timestamptz AT TIME ZONE 'Asia/Tbilisi')::date), 0)::int AS claimed,
           (SELECT coalesce(sum(extract(epoch FROM least(coalesce(r.ended_at, r.started_at + interval '15 minutes'), ${now}) - greatest(r.started_at, ${now}::timestamptz - interval '1 hour'))) / 3600, 0)::float8
              FROM harness.runs r WHERE r.started_at > ${now}::timestamptz - interval '2 hours' AND r.started_at <= ${now} AND coalesce(r.ended_at, r.started_at + interval '15 minutes') > ${now}::timestamptz - interval '1 hour') AS "atWork",
           (SELECT max(started_at) FROM harness.runs) AS "lastRun", (SELECT max(seen_at) FROM harness.worker_skills) AS seen,
           up.started, s.updated_at AS "settingsAt", held.held, held."heldSince",
           ARRAY(SELECT DISTINCT d.kind FROM harness.agents a CROSS JOIN LATERAL (SELECT kind FROM harness.jobs WHERE agent_slug = a.slug AND finished_at > ${now}::timestamptz - interval '1 hour' AND finished_at <= ${now} AND status = 'done') d) AS "doneKinds"
      FROM (SELECT max(created_at) AS started FROM harness.events WHERE created_at > ${now}::timestamptz - interval '1 hour' AND created_at <= ${now} AND type = 'worker' AND message LIKE 'worker % started') up,
           (SELECT count(*)::int AS held, min(started_at) AS "heldSince" FROM harness.jobs WHERE status = 'running' AND lease_until > ${now}) held,
           harness.settings s WHERE s.id`;
  return { kinds, machine: machine! };
}

/**
 * accounts: the AI accounts are used up, or have used the share this work may have. login: one has to log in again (the account's own
 * alarm says it). turn: more urgent work goes first. nobody: none of its accounts may ever take it. fails: it is tried, and fails.
 * stands: nothing explains it. worker, limit: nothing at all is done.
 */
export type StuckCause = 'accounts' | 'login' | 'turn' | 'nobody' | 'fails' | 'stands' | 'worker' | 'limit';
export interface StuckLine { key: string; name: string; kinds: string[]; waiting: number; since: Date; cause: StuckCause; /** When an account can take it again, as near as can be told. */ backAt: Date | null; why: string }

/** Of two causes under one name the one that is said. */
const URGENT: readonly StuckCause[] = ['worker', 'limit', 'fails', 'stands', 'nobody', 'login', 'accounts', 'turn'];
/** The account has room, only not for this. */
const NOT_FOR_THIS = /would run on the writer's own model|of the writer's own make|: an? (codex|claude) account$/;
const IS_BUSY = /: busy \(|is only busy/;

/** Pure: when an account has room again for work the worker put off with these words. A share of the week grows by a hundredth in a hundredth of a week. */
export function roomAt(part: string, seat: SeatRow | undefined, now: Date): Date | null {
  const at = (iso: string | undefined | null) => { const ms = iso ? Date.parse(iso) : NaN; return Number.isFinite(ms) && ms > now.getTime() ? new Date(ms) : null; };
  const blocked = /blocked until (\S+)/.exec(part);
  if (blocked) return at(blocked[1]);
  const window = /: (\w+) (?:limit reached|window at)/.exec(part);
  if (window) return at(seat?.windows?.[window[1]!]?.resets_at);
  const reset = at(seat?.windows?.seven_day?.resets_at);
  const share = /share of the week is used \((\d+)% of (\d+)%\)/.exec(part);
  if (!share || !seat || !reset) return reset;
  const [used, may] = [Number(share[1]), Number(share[2])];
  // Near the end of what the account may use at all the share grows no more: Claude's opens for the last day, GPT's with the new week.
  const opens = seat.provider === 'claude' ? Math.max(now.getTime(), reset.getTime() - 24 * HOUR) : reset.getTime();
  const grown = may >= seat.soft_pct - (seat.provider === 'claude' ? 10 : 15) ? opens : now.getTime() + ((Math.max(0, used - may) + 0.5) * WEEK) / 100;
  return new Date(Math.min(grown, opens));
}

/** Pure: what the worker's words say of one job: why no account took it, whose accounts they are, and when the first has room again. */
function readWord(word: string, seats: ReadonlyMap<string, SeatRow>, now: Date): { cause: 'accounts' | 'login' | 'turn' | 'nobody'; back: Date | null; makers: string[] } {
  const parts = word.replace(/^waiting for an account(?: \(busy\))?:?\s*/i, '').split('; ').filter(Boolean);
  if (parts.some((p) => IS_BUSY.test(p)) || /^waiting for an account \(busy\)/i.test(word)) return { cause: 'turn', back: null, makers: [] };
  const seatOf = (part: string) => seats.get(part.split(': ')[0]!);
  const full = parts.filter((p) => !NOT_FOR_THIS.test(p) && /share of the week|limit reached|window at|blocked until|reserved for Tato/.test(p));
  const makers = [...new Set(full.flatMap((p) => { const s = seatOf(p); return s ? [AI_NAME[s.provider] ?? 'AI'] : []; }))].sort();
  if (full.length && full.every((p) => seatOf(p)?.state === 'auth')) return { cause: 'login', back: null, makers };
  // Without a reason for each account it is still an account it waits for.
  if (full.length || !parts.length || parts.every((p) => p === 'no reading')) {
    const backs = full.filter((p) => seatOf(p)?.state !== 'auth').flatMap((p) => roomAt(p, seatOf(p), now) ?? []);
    return { cause: 'accounts', back: backs.length ? new Date(Math.min(...backs.map((b) => b.getTime()))) : null, makers };
  }
  return { cause: 'nobody', back: null, makers };
}

const forHours = (ms: number): string => { const h = Math.floor(ms / HOUR); return h === 1 ? 'for an hour' : `for ${h} hours`; };
const jobs = (n: number): string => `${n} ${n === 1 ? 'job' : 'jobs'}`;

/** Pure: the work that waits and does not get done, one line for each thing a person knows by name. Nothing while HQ is paused: the caller says that. */
export function stuckLines(kinds: readonly KindRow[], m: Machine, seatRows: readonly SeatRow[], now: Date): StuckLine[] {
  const since = (at: Date | null) => (at ? now.getTime() - at.getTime() : Infinity);
  if (!kinds.length) return [];
  const all = (cause: 'worker' | 'limit' | 'stands', why: string): StuckLine[] => [{
    key: 'all', name: 'All agents', kinds: kinds.map((k) => k.kind), waiting: kinds.reduce((n, k) => n + k.waiting, 0), since: new Date(Math.min(...kinds.map((k) => k.oldest.getTime()))), cause, backAt: null, why,
  }];
  const waited = Math.max(...kinds.map((k) => since(k.oldest)));
  if (m.claimed >= m.limit && waited > GONE_MS) return all('limit', `The agents have used all ${m.limit.toLocaleString('en-US')} runs of today and go on at 00:00. How many they may use is set in HQ`);
  if (m.seen && since(m.seen) > GONE_MS && since(m.lastRun) > GONE_MS && waited > GONE_MS) return all('worker', `The worker has not been heard of ${since(m.seen) < HOUR ? 'for half an hour' : forHours(since(m.seen))}. Start it again on the HQ server`);

  const seats = new Map(seatRows.map((s) => [s.id, s]));
  const busy = m.atWork >= m.places / 2;
  const found = kinds.flatMap((k): Array<{ k: KindRow; cause: StuckCause; back: Date | null; why: string }> => {
    const quiet = k.running > 0 ? 0 : Math.min(since(k.oldest), since(k.done));
    const old = since(k.oldest) > OLD_MS;
    if (quiet <= QUIET_MS && !old) return [];
    const words = (k.words ?? []).map((w) => readWord(w, seats, now));
    const said = (cause: string) => words.filter((w) => w.cause === cause);
    const names = [...new Set(words.flatMap((w) => w.makers))].sort().join(' and ') || 'an AI';
    const nothing = quiet > QUIET_MS ? `Nothing was done ${forHours(quiet)}` : 'Others of its kind get done, the oldest does not';
    const of = (cause: StuckCause, why: string, back: Date | null = null) => [{ k, cause, back, why }];
    // Those no account was asked for yet, and all hands are full: they wait behind the others, whatever an account says of the rest.
    const inLine = busy && k.plain !== null && since(k.plain) > QUIET_MS;
    // It was tried and it fails: that is no queue, however busy the others are.
    const fails = k.failed > 0 && quiet > QUIET_MS;
    if (said('accounts').length && !inLine) {
      const backs = said('accounts').flatMap((w) => (w.back ? [w.back.getTime()] : []));
      return of('accounts', `${nothing}, it waits for ${names}`, backs.length ? new Date(Math.min(...backs)) : null);
    }
    if (said('login').length && !inLine) return of('login', `${nothing}, its ${names} account has to log in again`);
    if (fails) return of('fails', `${nothing}: ${jobs(k.failed)} failed in the last hour. HQ → Agents shows the error`);
    if (inLine || said('turn').length) return of('turn', `${nothing}: more urgent work goes first. If it stays so, let more agents work at once or give them another account`);
    if (words.length && !k.plain) return of('nobody', `${nothing}: none of its accounts may take it, or they are missing on the worker. Give its agent another account in HQ`);
    return of('stands', `${nothing}, although nothing keeps it. If it stays so, start the worker again on the HQ server`);
  });

  // The worker is there, and nobody started or was put off for an hour: one stop, not one for each kind.
  if (since(m.lastRun) > QUIET_MS && !kinds.some((k) => k.words?.length) && found.some((f) => f.cause === 'stands')) return all('stands', 'No agent has started a job for an hour. Start the worker again on the HQ server');

  const lines = new Map<string, StuckLine>();
  /** Since when that waits which a line gives as its reason: not always the oldest of the line. */
  const told = new Map<string, Date>();
  for (const { k, cause, back, why } of found) {
    const line = lineOf(k.kind);
    // An account is said for all lines together, so it never hides what else is wrong with one.
    const at = `${line.key}|${cause === 'accounts' ? 'accounts' : ''}`;
    const had = lines.get(at);
    if (!had) { told.set(at, k.oldest); lines.set(at, { key: line.key, name: line.name, kinds: [k.kind], waiting: k.waiting, since: k.oldest, cause, backAt: back, why }); continue; }
    // What is broken is said before what only waits its turn, and of two alike the older.
    const first = k.oldest < had.since, says = URGENT.indexOf(cause) - URGENT.indexOf(had.cause) || (k.oldest < told.get(at)! ? -1 : 1);
    if (says < 0) told.set(at, k.oldest);
    lines.set(at, { ...had, kinds: [...had.kinds, k.kind], waiting: had.waiting + k.waiting, since: first ? k.oldest : had.since, ...(says < 0 && { cause, why }), backAt: back && (!had.backAt || back < had.backAt) ? back : had.backAt });
  }
  return [...lines.values()].sort((a, b) => a.since.getTime() - b.since.getTime());
}

/** Work of one name that waits. `paced`: held back on purpose until GPT's week allows it; else it is the red alarm's. */
export interface Halt { name: string; waiting: number; since: Date; why: string; paced?: true }

type Reason = 'accounts' | 'gpt' | null;
/** Pure: why a job the worker put off waits, when that is a reason with a line of its own. A busy account or a wrong one is none. */
function reasonOf(word: string, seats: ReadonlyMap<string, SeatRow>, now: Date): Reason {
  const { cause } = readWord(word, seats, now);
  if (cause !== 'accounts' && cause !== 'login') return null;
  const parts = word.replace(/^waiting for an account[^:]*:\s*/i, '').split('; ').filter((p) => !NOT_FOR_THIS.test(p));
  return cause === 'accounts' && parts.length > 0 && parts.every((p) => p.includes('share of the week is used') && seats.get(p.split(': ')[0]!)?.provider === 'codex') ? 'gpt' : 'accounts';
}

/**
 * Pure: work that has waited for an hour and of which nothing ended well in it. Jobs whose wait has a reason with a line of its own (the
 * accounts at their limit, GPT's week, the runs of the day used) are not red. Nothing in the first hour after a worker start or after HQ
 * was paused or set; the caller sees to it that nothing is said while it is paused.
 */
export function haltedLines(kinds: readonly KindRow[], m: Machine, seatRows: readonly SeatRow[], now: Date, noAccount: ReadonlySet<string>, at: (when: Date) => string): Halt[] {
  const ago = (when: Date) => now.getTime() - when.getTime();
  if ((m.started && ago(m.started) < HOUR) || ago(m.settingsAt) < HOUR || m.claimed >= m.limit) return [];
  const seats = new Map(seatRows.map((s) => [s.id, s]));
  const done = new Set(m.doneKinds.map((kind) => lineOf(kind).key));
  const sees = m.heldSince && ago(m.heldSince) > HOUR ? `The worker hangs: it holds a job since ${at(m.heldSince)}, ${m.held} of ${m.places} places are held. Start it again on the HQ server`
    : m.held >= m.places ? `All ${m.places} places are held, the oldest since ${at(m.heldSince ?? now)}`
      : `${m.places - m.held} of ${m.places} places are free. Start the worker again on the HQ server`;
  const lines = new Map<string, { name: string; jobs: Array<{ reason: Reason; n: number; since: Date }> }>();
  for (const k of kinds) {
    const line = lineOf(k.kind);
    if (done.has(line.key)) continue;
    const without = k.agents.every((a) => noAccount.has(a));
    const jobs = k.groups.map((g) => ({ reason: g.word === null ? (without ? 'accounts' as const : null) : reasonOf(g.word, seats, now), n: g.n, since: new Date(g.since) }));
    lines.set(line.key, { name: line.name, jobs: [...(lines.get(line.key)?.jobs ?? []), ...jobs] });
  }
  return [...lines.values()].flatMap(({ name, jobs }): Halt[] => {
    const free = jobs.filter((j) => j.reason === null);
    // With nothing free, work GPT holds back is said; what waits for accounts at their limit has its alarm already.
    const of = free.length ? free : jobs.filter((j) => j.reason === 'gpt');
    const since = new Date(Math.min(...of.map((j) => j.since.getTime())));
    if (!of.length || ago(since) < HOUR) return [];
    const waiting = of.reduce((n, j) => n + j.n, 0);
    return [free.length ? { name, waiting, since, why: sees } : { name, waiting, since, why: 'It waits for GPT’s week', paced: true }];
  }).sort((a, b) => a.since.getTime() - b.since.getTime());
}

/** An account that has room for a moment and is full again is one story: the alarm ends when an hour went by without it. */
const EASED_MS = HOUR;
export interface Steady { shown: StuckLine[]; /** Since when no account is the reason any more, while the alarm still stands. */ eased: Date | null; /** What is so now, to be noted for the next look (harness.since.ts). */ keys: string[] }
/** Pure: what is said of the lines now, given since when each thing was so. `also`: a game gets nothing for want of an account. */
export function steady(lines: readonly StuckLine[], kept: ReadonlyMap<string, Date>, also: boolean, now: Date): Steady {
  const since = (key: string) => now.getTime() - (kept.get(key) ?? now).getTime();
  const turn = (l: StuckLine) => `turn ${l.key}`;
  const empty = also || lines.some((l) => l.cause === 'accounts');
  const eased = !empty && kept.has('accounts') && since('eased') <= EASED_MS ? kept.get('eased') ?? now : null;
  return {
    shown: lines.filter((l) => l.cause !== 'turn' || since(turn(l)) > TURN_MS), eased,
    keys: [...lines.filter((l) => l.cause === 'turn').map(turn), ...(empty || eased ? ['accounts'] : []), ...(eased ? ['eased'] : [])],
  };
}
