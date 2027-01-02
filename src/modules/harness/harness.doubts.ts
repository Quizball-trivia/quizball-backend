import { createHash } from 'node:crypto';
import type postgres from 'postgres';
import { ConflictError, NotFoundError } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { z } from 'zod';
import { normalizeAnswer } from '../name-reader/name-text.js';
import { pairTrouble, standsIn } from './harness.content-care.js';
import { carryOut, FIXED_PER_DAY, undoFix, within, type Check, type Outcome } from './harness.doubts.fix.js';
import { checkItem, closeFact, evidenceOn, reportedFacts, stillReported } from './harness.report-evidence.js';
import { MOST, wholeText } from './harness.doubts.items.js';
import { checksOn, dayOfItem, hasBegun, isOpen, lastCheck, typeOf, whyPerson, wordOf, type CheckRow, type DoubtWord, type Opinion } from './harness.doubts.words.js';
import { TYPE_NAMES } from './harness.game-shelves.js';
import { OFF_PLAY, READ_PLACES, type ReadPlace } from './harness.quality-rules.js';

// The Doubt Checker: what the Quality Reader found untrue is looked up on the web by two AIs of different makers, each
// with the whole item and without the other's word (agents `doubt-checker-claude` and `doubt-checker-codex`, job
// `doubt_check`; quizball-agents, src/harness/doubt-check.ts). The cheaper one goes first and reads the whole item; when it
// finds nothing wrong, the second looks up the point of the doubt alone. Both "fine": the doubt is closed. Both name the
// same mistake, and a program found what is right on a page each of them gave: the item is repaired or taken out
// (harness.doubts.fix.ts). Else both are asked once more, more strictly, and then a person.

type Db = typeof sql;
/** In the order they are asked. */
const AGENTS = [{ slug: 'doubt-checker-claude', checker: 'claude' }, { slug: 'doubt-checker-codex', checker: 'codex' }] as const;
/** Behind everything that fills games. */
const PRIORITY = 8;
const AT_ONCE = 6;
const GIVE_UP_HOURS = 72;
/** A check that came to nothing is tried again after this long, and so often. */
const REST_HOURS = 20;
const DROPS = 3;
const KEEP_DAYS = 400;
const SHOWN = 100;
/** What was changed stays in sight longer: it can be undone there. */
const KEPT_IN_SIGHT = 500;

const hash = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 32);
/** Pure: whether a doubt was put before in the same words. Another one, however near, is looked up again. */
export const sameDoubt = (a: string, b: string): boolean => oneSpace(a) === oneSpace(b);
const oneSpace = (s: string) => s.normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim();

/** "36,412" and "36 412" as one number; a year beside another number stays two. */
const wordsOf = (s: string) => normalizeAnswer(s.replace(/(?<!\d)\d{1,3}(?:[.,\u00a0\u202f ]\d{3})+(?!\d)/g, (n) => n.replace(/\D/g, ''))).split(' ').filter(Boolean);
const FULL_DATE = /^(\d{1,2} \p{L}+|\p{L}+ \d{1,2}) \d{4}$/u;
/** Pure: whether two texts name one thing: a name that holds the other ("Vantorre" and "Emil Vantorre"), or with a number in it the same words and numbers. What cannot be compared is not the same. */
export function sameValue(a: string, b: string): boolean {
  const [x, y] = [wordsOf(a), wordsOf(b)];
  if (x.length === 0 || y.length === 0) return false;
  // Only a date may turn its words round.
  if (/\d/.test(a + b)) return x.join(' ') === y.join(' ') || ([x, y].every((w) => FULL_DATE.test(w.join(' '))) && [...x].sort().join(' ') === [...y].sort().join(' '));
  const within = (one: string[], other: string[]) => one.every((w) => other.includes(w));
  return within(x, y) || within(y, x);
}
/** Pure: a number under a thousand, one with a sign, or a score stands on every page, so no page proves it. The day of a full date is no such number. The worker has the same rule (doubt-check.ts, `provable`). */
export function smallNumber(value = ''): boolean {
  const words = wordsOf(value).join(' ');
  return /(^|\s)[+\-−–]\d/.test(value) || (/(^| )\d{1,3}( |$)/.test(words) && !FULL_DATE.test(words));
}
type Said = Pick<Opinion, 'agent' | 'model' | 'verdict'> & Partial<Pick<Opinion, 'fault' | 'was' | 'now' | 'out' | 'add' | 'links'>>;
/** Pure: whether two who say "wrong" mean one mistake: they give one name that is missing or does not belong, or one right value in place of what stands there. */
export function sameFault(a: Said, b: Said): boolean {
  if (a.now && b.now && !sameValue(a.now, b.now)) return false;
  const common = (x: string[] = [], y: string[] = []) => x.some((n) => y.some((m) => sameValue(n, m)));
  if (common(a.out, b.out) || common(a.add, b.add)) return true;
  if (a.fault === 'missing' || b.fault === 'missing' || (a.out?.length && b.out?.length)) return false;
  const numbers = (s = '') => wordsOf(s).filter((w) => /\d/.test(w)).join(' ');
  const [was, other] = [numbers(a.was), numbers(b.was)];
  return sameValue(a.now ?? '', b.now ?? '') && !(was && other && was !== other);
}
/** Pure: whether a program opened a page of his and found there what he says is right. */
export const proven = (o: Said): boolean => (o.links ?? []).some((l) => l.proves);

export type Decision = { to: 'fine' | 'wrong' | 'again' | 'person' | 'retry'; note: string };
/** Pure: what follows from what the two said in one round. */
export function decideDoubt(said: readonly Said[], round: number): Decision {
  if (round === 1 && said.length === 1 && said[0]!.verdict === 'unsure') return { to: 'again', note: '' };
  const pair = AGENTS.map((a) => ({ checker: a.checker, model: said.find((o) => o.agent === a.slug)?.model ?? null }));
  const family = pairTrouble(pair);
  if (family) return { to: 'retry', note: 'One AI answered for both, so its word does not count twice.' };
  const all = (v: Opinion['verdict']) => said.every((o) => o.verdict === v);
  if (all('fine')) return { to: 'fine', note: 'Both AIs looked it up and found nothing wrong.' };
  // Two models of one maker can share a mistake: enough to leave a question alone, not to take it out.
  const same = all('wrong') && said.length === AGENTS.length && sameFault(said[0]!, said[1]!);
  if (same && said.some((o) => smallNumber(o.now))) return { to: 'person', note: 'Both AIs name the same mistake, but a small number is part of what is right, and no program can check one on a page.' };
  if (same && said.every(proven)) return standsIn(pair) ? { to: 'retry', note: 'Two models of one maker call it wrong. It is asked again when the other maker can answer.' } : { to: 'wrong', note: 'Both AIs found a mistake.' };
  if (round === 1) return { to: 'again', note: '' };
  if (same) return { to: 'person', note: 'Both AIs name the same mistake, but no program could open a page that says so for each of them.' };
  if (all('wrong')) return { to: 'person', note: 'Asked twice, both AIs call it wrong, but they do not name the same mistake.' };
  return { to: 'person', note: said.some((o) => o.verdict === 'wrong') && said.some((o) => o.verdict === 'fine') ? 'Asked twice, one AI calls it wrong and the other fine.' : 'Asked twice, the AIs could not find out.' };
}

const plain = (s: string) => s.toLowerCase().replace(/\bor\b/g, '').replace(/[^a-z]/g, '');
/** Pure: what the readers are told about the game an item belongs to. */
export function placeOf(r: { game: string; shelf: string; item_id: string; tags: string[] }): Pick<ReadPlace, 'name' | 'about'> {
  const places = READ_PLACES.filter((p) => p.game === r.game && p.shelf === r.shelf);
  const mine = places.find((p) => !p.group || r.item_id.startsWith(`${p.group}:`) || r.tags.some((t) => t === TYPE_NAMES[p.group!] || plain(t) === plain(p.group!)));
  return mine ? { name: mine.name, about: mine.about } : { name: places[0]?.name ?? r.game, about: '' };
}

const say = (db: Db, message: string, level: 'info' | 'warn' = 'info') => db`INSERT INTO harness.events (type, level, message) VALUES ('doubt_check', ${level}, ${message.slice(0, 1000)})`;
const nameOf = (r: { game: string; shelf: string; item_id: string }) => placeOf({ ...r, tags: [] }).name;
/** The day, or nothing: what HQ's log says of an item never tells an answer. */
const whereOf = (r: { game: string; shelf: string; item_id: string }) => { const day = dayOfItem(r.shelf, r.item_id); return `${nameOf(r)}${day ? `, ${day}` : ''}`; };

/** A check counts for the day in which an AI began with it, not for the one in which it was asked. */
const noteBegin = (tx: Db, id: string) => tx`
  UPDATE harness.doubt_checks c SET asked_at = (SELECT min(j.started_at) FROM harness.jobs j WHERE j.id = ANY(c.jobs)) WHERE c.id = ${id} AND c.asked_at IS NULL`;
const cancelJobs = async (tx: Db, c: { id: string; jobs: string[] }, why: string): Promise<void> => {
  await tx`UPDATE harness.jobs SET status = 'cancelled', finished_at = now(), error = ${why}, lease_owner = NULL, lease_token = NULL, lease_until = NULL
     WHERE id = ANY(${c.jobs}::uuid[]) AND status IN ('queued', 'running')`;
  // After it: a worker may have taken one a moment before.
  await noteBegin(tx, c.id);
};
const setState = (tx: Db, id: string, state: string, note: string) => tx`UPDATE harness.doubt_checks SET state = ${state}, note = ${note.slice(0, 1000)}, updated_at = now() WHERE id = ${id}`;

interface Row extends Check { doubt: string; title: string; read_at: string; tags: string[]; old: boolean; jobs: string[] }
const columns = sql`c.*, c.read_at::text AS read_at, md5(coalesce(c.fix::text, '')) AS mark`;
/** `point`: only what the doubt says, not the rest of the item. */
async function ask(tx: Db, c: Pick<Row, 'id' | 'game' | 'shelf' | 'item_id' | 'item' | 'doubt' | 'round' | 'tags'>, who: ReadonlyArray<(typeof AGENTS)[number]>, point = false): Promise<void> {
  const { name, about } = placeOf(c);
  for (const a of who) await tx`WITH j AS (INSERT INTO harness.jobs (kind, agent_slug, priority, max_attempts, input)
    VALUES ('doubt_check', ${a.slug}, ${PRIORITY}, 2, ${tx.json({ check: c.id, round: c.round, agent: a.slug, game: c.game, name, about, item: c.item, doubt: c.doubt, strict: c.round > 1, point } as never)}) RETURNING id)
    UPDATE harness.doubt_checks d SET jobs = d.jobs || j.id FROM j WHERE d.id = ${c.id}`;
}
/** The doubt is settled: the reader's word stays, without it. (By way of text: a date sent as one loses its last digits.) */
const closeDoubt = (tx: Db, c: Pick<Row, 'game' | 'shelf' | 'item_id' | 'read_at'>) => tx`
  UPDATE harness.quality_readings SET doubt = '' WHERE game = ${c.game} AND shelf = ${c.shelf} AND item_id = ${c.item_id} AND read_at = ${c.read_at}::text::timestamptz`;

/** Compares what the two said, when both are there. */
async function settle(id: string, now: Date): Promise<void> {
  await sql.begin(async (t) => {
    const tx = t as unknown as Db;
    if (!(await checksOn(tx))) return;
    const [c] = await tx<Row[]>`
      SELECT ${columns}, coalesce((SELECT q.tags FROM harness.quality_readings q WHERE q.game = c.game AND q.shelf = c.shelf AND q.item_id = c.item_id), '{}') AS tags,
             c.round_at < now() - make_interval(hours => ${GIVE_UP_HOURS}) AS old
        FROM harness.doubt_checks c WHERE c.id = ${id} AND c.state = 'checking' FOR UPDATE OF c SKIP LOCKED`;
    if (!c) return;
    await noteBegin(tx, id);
    const drop = async (note: string) => { await cancelJobs(tx, c, 'the check was given up'); await setState(tx, id, 'dropped', note); };
    if (c.report_complaint_id && (!await evidenceOn(tx) || !await stillReported(tx, c))) return drop('Report closed or report checking disabled.');
    const day = dayOfItem(c.shelf, c.item_id);
    // A day that began cannot be changed any more, but a player's report of it is still judged: only the fix waits (carryOut leaves a begun day alone).
    if (day && hasBegun(day, now) && !c.report_complaint_id) { await cancelJobs(tx, c, 'its day has begun'); await setState(tx, id, 'late', 'Its day began before it could be settled.'); return; }
    const said = c.opinions.filter((o) => o.round === c.round);
    const second = AGENTS.filter((a) => !said.some((o) => o.agent === a.slug));
    // The first of the first round is here, and the second was not asked yet. One who cannot say needs no second: both are asked again.
    if (c.round === 1 && said.length === 1 && second.length === 1 && said[0]!.verdict !== 'unsure') {
      const [asked] = await tx`SELECT 1 FROM harness.jobs WHERE id = ANY(${c.jobs}::uuid[]) AND agent_slug = ${second[0]!.slug}`;
      if (!asked) return void (await ask(tx, c, second, said[0]!.verdict === 'fine'));
    }
    if (said.length < AGENTS.length && !(c.round === 1 && said[0]?.verdict === 'unsure')) {
      const [dead] = await tx`SELECT 1 FROM harness.jobs j WHERE j.id = ANY(${c.jobs}::uuid[]) AND (j.input ->> 'round')::int = ${c.round} AND j.status IN ('failed', 'cancelled')`;
      if (dead || c.old) await drop(dead ? 'One of the two AIs could not answer. It is asked again later.' : 'The AIs had no time for it. It is asked again later.');
      return;
    }
    const whole = await checkItem(tx, c);
    if (!whole || wholeText(whole) !== c.item) return drop('It was changed while it was being checked.');
    if (c.report_complaint_id && said.length >= 2 && (said.length !== 2 || standsIn(AGENTS.map((a) => ({ checker: a.checker, model: said.find((o) => o.agent === a.slug)?.model ?? null }))))) return drop('The report needs two different makers.');
    const { to, note } = decideDoubt(said, c.round);
    if (to === 'retry') return drop(note);
    if (to === 'again') {
      await tx`UPDATE harness.doubt_checks SET round = 2, round_at = now(), updated_at = now() WHERE id = ${id}`;
      await ask(tx, { ...c, round: 2 }, AGENTS);
      return;
    }
    await setState(tx, id, to, note);
    if (to === 'fine') await (c.report_complaint_id ? closeFact(tx, c, false) : closeDoubt(tx, c));
    if (to === 'person') await say(tx, `Doubt Checker: the two AIs do not agree about something in ${whereOf(c)}. A person has to look.`, 'warn');
  });
}

/** What HQ's log says of an item both call wrong, never an answer. */
const tell = (c: { game: string; shelf: string; item_id: string }) => (tx: Db, o: Outcome) => say(tx, `Doubt Checker: ${whereOf(c)}. ${o.state === 'fixed' ? (o.fix?.startsWith('{"way":"answers"') ? 'A name was taken off a list of right answers.' : o.note)
  : o.state === 'late' ? o.note : 'Something is wrong there, and a person has to correct it.'}`, o.state === 'fixed' ? 'info' : 'warn');
async function fix(id: string, now?: Date, outer?: Db): Promise<Outcome | null> {
  const [c] = await (outer ?? sql)<Row[]>`SELECT ${columns} FROM harness.doubt_checks c WHERE id = ${id} AND state = 'wrong'`;
  return c ? carryOut(c, now, tell(c), outer) : null;
}

/** Gives the next doubts to the two, when there is room. */
async function start(): Promise<number> {
  return sql.begin(async (t) => {
    const tx = t as unknown as Db;
    await tx`SELECT pg_advisory_xact_lock(hashtext('harness_doubts'))`;
    if (!(await checksOn(tx))) return 0;
    const [{ active }] = await tx<[{ active: number }]>`SELECT count(*)::int AS active FROM harness.agents WHERE slug = ANY(${AGENTS.map((a) => a.slug)}::text[]) AND status = 'active'`;
    if (active < AGENTS.length) return 0;
    const [used] = await tx<[{ perDay: number; day: number; open: number }]>`
      SELECT coalesce((SELECT (value #>> '{}')::int FROM harness.policies WHERE key = 'doubts.per_day'), 0) AS "perDay",
             (SELECT count(*)::int FROM harness.doubt_checks WHERE asked_at > now() - interval '24 hours' OR (state = 'checking' AND asked_at IS NULL)) AS day, (SELECT count(*)::int FROM harness.doubt_checks WHERE state = 'checking') AS open`;
    let room = Math.min(used.perDay - used.day, AT_ONCE - used.open);
    if (room <= 0) return 0;
    const rows = await tx<Array<{ game: string; shelf: string; item_id: string; title: string; tags: string[]; doubt: string; read_at: string }>>`
      SELECT r.game, r.shelf, r.item_id, r.title, r.tags, r.doubt, r.read_at::text AS read_at FROM harness.quality_readings r ${lastCheck(true, true)}
       WHERE ${isOpen(true)} AND (c.id IS NULL OR (c.state = 'dropped' AND c.updated_at < now() - make_interval(hours => ${REST_HOURS})))
         AND NOT EXISTS (SELECT 1 FROM harness.doubt_checks o WHERE o.game = r.game AND o.shelf = r.shelf AND o.item_id = r.item_id AND o.state IN ('checking', 'wrong'))
       ORDER BY CASE WHEN r.shelf IN ('days', 'show') THEN left(r.item_id, 10) ELSE '9' END, r.read_at, r.item_id LIMIT ${room * 3}`;
    let started = 0;
    const reports = await reportedFacts(tx, room);
    for (const r of [...reports, ...rows]) {
      if (room <= 0) break;
      const complaint = 'report_complaint_id' in r && typeof r.report_complaint_id === 'string' ? r.report_complaint_id : null;
      const whole = await checkItem(tx, r).catch((err: unknown) => { logger.warn({ err, game: r.game, shelf: r.shelf }, 'Doubt Checker: an item could not be read'); return null; });
      const item = whole ? wholeText(whole) : '';
      const words = hash(item);
      const before = complaint ? [] : (await tx<Array<{ id: string; state: string; doubt: string }>>`SELECT id, state, doubt FROM harness.doubt_checks WHERE report_complaint_id IS NULL AND game = ${r.game} AND shelf = ${r.shelf} AND item_id = ${r.item_id} AND words = ${words} ORDER BY created_at DESC`).filter((b) => sameDoubt(b.doubt, r.doubt));
      // What nobody could read has no words of its own, so a "fine" about it says nothing about the item now.
      const known = before.find((b) => (b.state === 'fine' && item !== '') || b.state === 'person');
      if (known) {
        // Looked up already, and not a word of the item or of the doubt changed since: what was found then still holds.
        await tx`UPDATE harness.doubt_checks SET read_at = ${r.read_at}::text::timestamptz, updated_at = now() WHERE id = ${known.id}`;
        if (known.state === 'fine') await closeDoubt(tx, r);
        continue;
      }
      const tired = before.filter((b) => b.state === 'dropped').length >= DROPS;
      const long = item.length > MOST;
      const state = tired || long ? 'person' : item ? 'checking' : 'dropped';
      const note = long ? 'It is longer than an AI is given to read, and none is asked about half of it. A person has to look.'
        : tired ? (item ? 'The AIs were asked several times and never came to an answer.' : 'HQ tried several times and could not read it whole, so no AI was asked. A person has to look.')
        : item ? '' : 'It could not be read. It is tried again later.';
      const [made] = await tx<Array<{ id: string }>>`
        INSERT INTO harness.doubt_checks (game, shelf, item_id, title, doubt, read_at, words, item, state, note, report_complaint_id)
        VALUES (${r.game}, ${r.shelf}, ${r.item_id}, ${r.title}, ${r.doubt}, ${r.read_at}::text::timestamptz, ${words}, ${item}, ${state}, ${note}, ${complaint})
        ON CONFLICT DO NOTHING RETURNING id`;
      if (!made || state !== 'checking') continue;
      await ask(tx, { ...r, id: made.id, item, round: 1 }, AGENTS.slice(0, 1));
      room -= 1;
      started += 1;
    }
    return started;
  }) as Promise<number>;
}

const each = async (rows: ReadonlyArray<{ id: string }>, work: (id: string) => PromiseLike<unknown>, what: string) => {
  for (const { id } of rows) {
    try { await work(id); } catch (err) { logger.warn({ err, check: id }, `Doubt Checker: ${what}`); }
  }
};

export const decideDoubtBodySchema = z.object({ action: z.enum(['fine', 'out', 'undo']) }).strict();
export const doubtParamSchema = z.object({ id: z.string().uuid() });
export type DecideDoubt = z.infer<typeof decideDoubtBodySchema>;
const rowOf = (r: CheckRow & { title: string }) => ({ ...wordOf(r), game: r.game, name: nameOf(r), shelf: r.shelf, item: r.item_id, title: r.title });
export type DoubtRow = ReturnType<typeof rowOf>;

const rowsOf = (where: postgres.PendingQuery<postgres.Row[]>, most = SHOWN, db: Db = sql) => db<Array<CheckRow & { title: string }>>`
  SELECT c.id, c.state, c.round, c.doubt, c.note, c.opinions, c.decided_by, c.updated_at, c.game, c.shelf, c.item_id, c.title, ${typeOf()} AS type FROM harness.doubt_checks c WHERE ${where} ORDER BY c.updated_at DESC LIMIT ${most}`;
/** Of `c`: a person's list holds what is still so: an item corrected or taken out since has left it. */
const stillSo = () => sql`EXISTS (SELECT 1 FROM harness.quality_readings r WHERE r.game = c.game AND r.shelf = c.shelf AND r.item_id = c.item_id AND r.read_at = c.read_at AND ${isOpen(false)} AND NOT r.gone)`;

export const doubtChecker = {
  /** `at`: only for tests; what allows a change is asked by the clock of that moment. */
  async runDue(at?: Date): Promise<void> {
    const now = at ?? new Date();
    if (!(await checksOn())) {
      // Switched off: what is being looked up is given up and nothing changes. What both called wrong waits for the switch.
      const open = await sql<Array<{ id: string }>>`SELECT id FROM harness.doubt_checks WHERE state = 'checking'`;
      await each(open, (id) => sql.begin(async (t): Promise<void> => {
        const tx = t as unknown as Db;
        const [mine] = await tx<Array<{ id: string; jobs: string[] }>>`SELECT id, jobs FROM harness.doubt_checks WHERE id = ${id} AND state = 'checking' FOR UPDATE`;
        if (!mine) return;
        await cancelJobs(tx, mine, 'the Doubt Checker was switched off');
        // As if it had never been asked: with the switch on again it is, at once.
        await tx`UPDATE harness.doubt_checks SET state = 'dropped', words = 'off', note = 'The Doubt Checker was switched off.', updated_at = now() - make_interval(hours => ${REST_HOURS}) WHERE id = ${id}`;
      }), 'a check was not given up');
    }
    await each(await sql<Array<{ id: string }>>`SELECT id FROM harness.doubt_checks WHERE state = 'checking' ORDER BY created_at`, (id) => settle(id, now), 'a check was not settled');
    // What a person decided is done whatever the switch says; the rest only up to the day's limit.
    // Counted here only to spare the work: what counts is read again under the lock of the change.
    const [{ n }] = await sql<[{ n: number }]>`SELECT count(*)::int AS n FROM harness.doubt_checks WHERE repaired_at > now() - interval '24 hours'`;
    const wrong = await sql<Array<{ id: string; decided_by: string | null }>>`SELECT id, decided_by FROM harness.doubt_checks WHERE state = 'wrong' ORDER BY CASE WHEN shelf = 'days' THEN left(item_id, 10) ELSE '9' END, created_at`;
    const mine = wrong.filter((w) => w.decided_by === null);
    await each([...wrong.filter((w) => w.decided_by !== null), ...((await checksOn()) ? (n < FIXED_PER_DAY ? mine : []) : [])], (id) => fix(id, at), 'an item both call wrong was not put right');
    // Nobody can change a day that has begun.
    const waiting = await sql<Array<{ id: string; shelf: string; item_id: string }>>`SELECT id, shelf, item_id FROM harness.doubt_checks WHERE state IN ('person', 'maker') AND shelf IN ('days', 'show')`;
    await each(waiting.filter((w) => hasBegun(dayOfItem(w.shelf, w.item_id), now)), (id) => sql`UPDATE harness.doubt_checks SET state = 'late', note = 'Its day began before somebody looked at it. ' || note, updated_at = now() WHERE id = ${id} AND state IN ('person', 'maker')`, 'a day that began still waits');
    // An older version left Darts boards to their maker, which never touches a day that has a board.
    const left = await sql<Array<{ id: string; game: string; shelf: string; item_id: string }>>`SELECT id, game, shelf, item_id FROM harness.doubt_checks WHERE state = 'maker'`;
    await each(left, (id) => sql.begin(async (t): Promise<void> => {
      const tx = t as unknown as Db;
      const note = whyPerson('darts501', 'days') ?? '';
      const moved = await tx`UPDATE harness.doubt_checks SET state = 'person', note = ${note}, updated_at = now() WHERE id = ${id} AND state = 'maker' RETURNING 1`;
      if (moved.length) await tell(left.find((c) => c.id === id)!)(tx, { state: 'person', note });
    }), 'a board an older version left to the maker still waits');
    await start();
    await sql`DELETE FROM harness.doubt_checks WHERE state IN ('dropped', 'late') AND created_at < now() - make_interval(days => ${KEEP_DAYS})`;
  },

  /** For HQ: whether it works, what waits for a person, and what it did, the newest first. */
  async status(): Promise<{ on: boolean; perDay: number; agents: number; counts: { waiting: number; checking: number; person: number; maker: number; fine: number; fixed: number; late: number }; person: DoubtRow[]; maker: DoubtRow[]; done: DoubtRow[]; leftOut: string[] }> {
    const [on, [run], [open], person, maker, fixed, closed] = await Promise.all([
      checksOn(),
      sql<[{ perDay: number; agents: number; fine: number; fixed: number; late: number }]>`
        SELECT coalesce((SELECT (value #>> '{}')::int FROM harness.policies WHERE key = 'doubts.per_day'), 0) AS "perDay", (SELECT count(*)::int FROM harness.agents WHERE slug = ANY(${AGENTS.map((a) => a.slug)}::text[]) AND status = 'active') AS agents,
               count(*) FILTER (WHERE state = 'fine')::int AS fine, count(*) FILTER (WHERE state = 'fixed')::int AS fixed, count(*) FILTER (WHERE state = 'late')::int AS late FROM harness.doubt_checks`,
      sql<[{ all: number; checking: number; person: number; maker: number }]>`
        SELECT count(*)::int AS all, count(*) FILTER (WHERE c.state IN ('checking', 'wrong'))::int AS checking, count(*) FILTER (WHERE c.state = 'person')::int AS person, count(*) FILTER (WHERE c.state = 'maker')::int AS maker FROM harness.quality_readings r ${lastCheck(true, true)} WHERE ${isOpen(true)}`,
      rowsOf(sql`c.state = 'person' AND ${stillSo()}`), rowsOf(sql`c.state = 'maker' AND ${stillSo()}`), rowsOf(sql`c.state = 'fixed'`, KEPT_IN_SIGHT), rowsOf(sql`c.state IN ('fine', 'late')`),
    ]);
    return {
      on, perDay: run.perDay, agents: run.agents, counts: { waiting: open.all - open.checking - open.person - open.maker, checking: open.checking, person: open.person, maker: open.maker, fine: run.fine, fixed: run.fixed, late: run.late },
      person: person.map(rowOf), maker: maker.map(rowOf), done: [...fixed, ...closed].map(rowOf).sort((a, b) => b.at.localeCompare(a.at)),
      leftOut: Object.keys(OFF_PLAY),
    };
  },

  /** What waits for a person, for a page of its own (harness.editor-pages.ts). `and`: more that has to hold, of `c`. */
  waiting: async (and: postgres.PendingQuery<postgres.Row[]>): Promise<DoubtRow[]> => (await rowsOf(sql`c.state = 'person' AND ${stillSo()} ${and}`)).map(rowOf),
  waitingCount: async (and: postgres.PendingQuery<postgres.Row[]>): Promise<number> => (await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM harness.doubt_checks c WHERE c.state = 'person' AND ${stillSo()} ${and}`)[0]!.n,
  async asItIs(id: string, db: Db): Promise<DoubtRow | null> { const [r] = await rowsOf(db`c.id = ${id}`, 1, db); return r ? rowOf(r) : null; },
  /** The item as it reads now, for whoever has to know whether it was changed. */
  async reads(db: Db, id: string): Promise<string> {
    const [c] = await db<Array<{ game: string; shelf: string; item_id: string; report_complaint_id: string | null }>>`SELECT game, shelf, item_id, report_complaint_id FROM harness.doubt_checks WHERE id = ${id}`;
    const whole = c ? await checkItem(db, c) : null;
    return hash(whole ? wholeText(whole) : '');
  },
  /** It keeps waiting for the team, with what somebody says of it in front. */
  async leave(tx: Db, id: string, says: string): Promise<{ note: string }> {
    const left = await tx`UPDATE harness.doubt_checks SET note = left(${says} || ' ' || note, 1000), updated_at = now() WHERE id = ${id} AND state = 'person'`;
    if (left.count === 0) throw new ConflictError('Somebody decided it meanwhile. Load the page again.');
    return { note: says };
  },
  /** Takes a word back that nobody has touched since: it waits for a person again. What was changed in the game is put back first. `was`: the row before it, as JSON. The caller holds the row, and `lockRepairs`. */
  async putBackIn(tx: Db, id: string, was: string, by: string): Promise<void> {
    const [c] = await tx<Array<{ state: string }>>`SELECT state FROM harness.doubt_checks WHERE id = ${id}`;
    if (c?.state === 'fixed') await doubtChecker.decide(id, { action: 'undo' }, by, undefined, tx);
    const [back] = await tx<Array<Pick<Row, 'game' | 'shelf' | 'item_id' | 'read_at' | 'doubt'>>>`
      UPDATE harness.doubt_checks c SET state = w.state, decided_by = w.decided_by, note = w.note, fix = w.fix, updated_at = now()
        FROM jsonb_populate_record(NULL::harness.doubt_checks, ${was}::text::jsonb) w WHERE c.id = ${id} RETURNING c.game, c.shelf, c.item_id, c.read_at::text AS read_at, c.doubt`;
    await tx`UPDATE harness.quality_readings SET doubt = ${back!.doubt} WHERE game = ${back!.game} AND shelf = ${back!.shelf} AND item_id = ${back!.item_id} AND read_at = ${back!.read_at}::text::timestamptz AND doubt = ''`;
  },

  /** A person has the last word: it is fine as it reads, it goes out, or what was changed is changed back. `outer`: all of it in a transaction from outside (see carryOut). */
  async decide(id: string, { action }: DecideDoubt, by: string, now?: Date, outer?: Db): Promise<{ state: string; note: string }> {
    const db = outer ?? sql;
    if (action === 'undo') {
      const [c] = await db<Row[]>`SELECT ${columns} FROM harness.doubt_checks c WHERE id = ${id} AND state = 'fixed'`;
      if (!c?.fix) throw new ConflictError('Nothing of it can be undone any more. Load the page again.');
      const note = `${by} put it back as it was.`;
      await undoFix(c, by, now, async (tx) => {
        await tx`UPDATE harness.doubt_checks SET state = 'fine', decided_by = ${by}, note = ${note}, updated_at = now() WHERE id = ${id}`;
        await closeDoubt(tx, c);
        // What was read meanwhile is about the list without the name, and that one is gone.
        if (c.fix?.way === 'answers') await tx`DELETE FROM harness.quality_readings WHERE game = ${c.game} AND shelf = ${c.shelf} AND item_id = ${c.item_id} AND read_at <> ${c.read_at}::text::timestamptz`;
        await say(tx, `Doubt Checker: ${by} put something in ${whereOf(c)} back as it was`);
      }, outer);
      return { state: 'fine', note };
    }
    const [c] = await db<Array<Pick<Row, 'game' | 'shelf' | 'item_id' | 'read_at'> & { type: string | null }>>`SELECT c.game, c.shelf, c.item_id, c.read_at::text AS read_at, ${typeOf()} AS type FROM harness.doubt_checks c WHERE c.id = ${id}`;
    if (!c) throw new NotFoundError('This doubt is no longer there');
    const byHand = whyPerson(c.game, c.shelf, c.type);
    if (action === 'out' && byHand) throw new ConflictError(byHand);
    await within(outer, async (tx) => {
      const moved = action === 'fine'
        ? await tx`UPDATE harness.doubt_checks SET state = 'fine', decided_by = ${by}, note = ${`${by} says it is fine.`}, updated_at = now() WHERE id = ${id} AND state IN ('person', 'maker') RETURNING 1`
        : await tx`UPDATE harness.doubt_checks SET state = 'wrong', decided_by = ${by}, note = ${`${by} says it is wrong.`}, fix = NULL, updated_at = now() WHERE id = ${id} AND state = 'person' RETURNING 1`;
      if (moved.length === 0) throw new ConflictError('Somebody decided it meanwhile. Load the page again.');
      if (action === 'fine') await closeDoubt(tx, c);
    });
    if (action === 'out') await fix(id, now, outer);
    const [after] = await db<[{ state: string; note: string }]>`SELECT state, note FROM harness.doubt_checks WHERE id = ${id}`;
    return { state: after.state, note: after.note };
  },
};
export type { DoubtWord };
