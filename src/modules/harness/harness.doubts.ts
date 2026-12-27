import { createHash } from 'node:crypto';
import type postgres from 'postgres';
import { ConflictError, NotFoundError } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { z } from 'zod';
import { pairTrouble, standsIn } from './harness.content-care.js';
import { carryOut, tooLateForMaker, undoFix, whyPerson, type Check, type Outcome } from './harness.doubts.fix.js';
import { dayOfItem, hasBegun, readWhole, wholeText } from './harness.doubts.items.js';
import { checksOn, isOpen, lastCheck, wordOf, type CheckRow, type DoubtWord, type Opinion } from './harness.doubts.words.js';
import { TYPE_NAMES, type ShelfItem } from './harness.game-shelves.js';
import { readWords } from './harness.quality.js';
import { READ_PLACES, type ReadPlace } from './harness.quality-rules.js';

// The Doubt Checker: what the Quality Reader found untrue is looked up on the web by two AIs of different makers, each
// with the whole item and without the other's word (agents `doubt-checker-claude` and `doubt-checker-codex`, job
// `doubt_check`; quizball-agents, src/harness/doubt-check.ts). The cheaper one goes first and reads the whole item; when it
// finds nothing wrong, the second looks up the point of the doubt alone. Both "fine": the doubt is closed. Both "wrong":
// the item is repaired or taken out (harness.doubts.fix.ts). Else both are asked once more, more strictly, and then a person.

type Db = typeof sql;
/** In the order they are asked. */
const AGENTS = [{ slug: 'doubt-checker-claude', checker: 'claude' }, { slug: 'doubt-checker-codex', checker: 'codex' }] as const;
/** Behind everything that fills games. */
const PRIORITY = 8;
const AT_ONCE = 6;
/** How many items one day takes out or makes again without a person. */
export const FIXED_PER_DAY = 20;
const GIVE_UP_HOURS = 72;
/** A check that came to nothing is tried again after this long, and so often. */
const REST_HOURS = 20;
const DROPS = 3;
const BUSY = '10 minutes';
const KEEP_DAYS = 400;
const SHOWN = 100;

const hash = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 32);
const bare = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '');
const wordsIn = (s: string) => new Set(bare(s).toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []);
/** Names and numbers: what a doubt is about, however it is put. */
const pointsIn = (s: string) => new Set((bare(s).match(/\p{Lu}[\p{L}]{2,}|\d+/gu) ?? []).map((w) => w.toLowerCase()));
/** Pure: whether two sentences about one item say the same thing against it. */
export function sameDoubt(a: string, b: string): boolean {
  const share = (x: Set<string>, y: Set<string>) => [...x].filter((w) => y.has(w)).length / Math.max(1, Math.min(x.size, y.size));
  const [one, two] = [wordsIn(a), wordsIn(b)];
  const [p, q] = [pointsIn(a), pointsIn(b)];
  const overlap = share(one, two);
  return bare(a).trim() === bare(b).trim() || (overlap >= 0.5 && share(p, q) >= 0.5) || (p.size > 1 && p.size === q.size && share(p, q) === 1 && overlap >= 0.25);
}

/** Pure: whether two names can be one: the words of the shorter one all stand in the other ("Vantorre" and "Emil Vantorre"). */
const sameName = (a: string, b: string): boolean => {
  const words = (s: string): string[] => bare(s).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const within = (x: string[], y: string[]) => x.length > 0 && x.every((w) => y.includes(w));
  return within(words(a), words(b)) || within(words(b), words(a));
};
type Said = Pick<Opinion, 'agent' | 'model' | 'verdict'> & Partial<Pick<Opinion, 'fault' | 'out' | 'add'>>;
/** Pure: whether two who say "wrong" mean one mistake. A name both give settles it; two lists without one in common are two mistakes. */
export function sameFault(a: Said, b: Said): boolean {
  const common = (x: string[] = [], y: string[] = []) => x.some((n) => y.some((m) => sameName(n, m)));
  if (common(a.out, b.out) || common(a.add, b.add)) return true;
  return a.fault !== 'missing' && a.fault === b.fault && !(a.out?.length && b.out?.length);
}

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
  const together = all('wrong') && said.length === AGENTS.length && sameFault(said[0]!, said[1]!);
  if (together) return standsIn(pair) ? { to: 'retry', note: 'Two models of one maker call it wrong. It is asked again when the other maker can answer.' } : { to: 'wrong', note: 'Both AIs found a mistake.' };
  if (round === 1) return { to: 'again', note: '' };
  if (all('wrong')) return { to: 'person', note: 'Asked twice, both AIs call it wrong, but each for another reason.' };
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

const cancelJobs = (tx: Db, id: string, why: string) => tx`
  UPDATE harness.jobs SET status = 'cancelled', finished_at = now(), error = ${why}, lease_owner = NULL, lease_token = NULL, lease_until = NULL
   WHERE kind = 'doubt_check' AND input ->> 'check' = ${id} AND status IN ('queued', 'running')`;
const setState = (tx: Db, id: string, state: string, note: string) => tx`UPDATE harness.doubt_checks SET state = ${state}, note = ${note.slice(0, 1000)}, updated_at = now() WHERE id = ${id}`;

interface Row extends Check { doubt: string; title: string; read_at: string; tags: string[]; old: boolean }
/** `point`: only what the doubt says, not the rest of the item. */
async function ask(tx: Db, c: Pick<Row, 'id' | 'game' | 'shelf' | 'item_id' | 'item' | 'doubt' | 'round' | 'tags'>, who: ReadonlyArray<(typeof AGENTS)[number]>, point = false): Promise<void> {
  const { name, about } = placeOf(c);
  for (const a of who) await tx`INSERT INTO harness.jobs (kind, agent_slug, priority, max_attempts, input)
    VALUES ('doubt_check', ${a.slug}, ${PRIORITY}, 2, ${tx.json({ check: c.id, round: c.round, agent: a.slug, game: c.game, name, about, item: c.item, doubt: c.doubt, strict: c.round > 1, point } as never)})`;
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
      SELECT c.*, c.read_at::text AS read_at, coalesce((SELECT q.tags FROM harness.quality_readings q WHERE q.game = c.game AND q.shelf = c.shelf AND q.item_id = c.item_id), '{}') AS tags,
             c.round_at < now() - make_interval(hours => ${GIVE_UP_HOURS}) AS old
        FROM harness.doubt_checks c WHERE c.id = ${id} AND c.state = 'checking' FOR UPDATE OF c SKIP LOCKED`;
    if (!c) return;
    const drop = async (note: string) => { await cancelJobs(tx, id, 'the check was given up'); await setState(tx, id, 'dropped', note); };
    const day = dayOfItem(c.shelf, c.item_id);
    if (day && hasBegun(day, now)) { await cancelJobs(tx, id, 'its day has begun'); await setState(tx, id, 'late', 'Its day began before it could be settled.'); return; }
    const said = c.opinions.filter((o) => o.round === c.round);
    const second = AGENTS.filter((a) => !said.some((o) => o.agent === a.slug));
    // The first of the first round is here, and the second was not asked yet. One who cannot say needs no second: both are asked again.
    if (c.round === 1 && said.length === 1 && second.length === 1 && said[0]!.verdict !== 'unsure') {
      const [asked] = await tx`SELECT 1 FROM harness.jobs WHERE kind = 'doubt_check' AND input ->> 'check' = ${id} AND agent_slug = ${second[0]!.slug}`;
      if (!asked) return void (await ask(tx, c, second, said[0]!.verdict === 'fine'));
    }
    if (said.length < AGENTS.length && !(c.round === 1 && said[0]?.verdict === 'unsure')) {
      const [dead] = await tx`SELECT 1 FROM harness.jobs j WHERE j.kind = 'doubt_check' AND j.input ->> 'check' = ${id} AND (j.input ->> 'round')::int = ${c.round} AND j.status IN ('failed', 'cancelled')`;
      if (dead || c.old) await drop(dead ? 'One of the two AIs could not answer. It is asked again later.' : 'The AIs had no time for it. It is asked again later.');
      return;
    }
    const whole = await readWhole(tx, c.game, c.shelf, c.item_id);
    if (!whole || wholeText(whole) !== c.item) return drop('It was changed while it was being checked.');
    const { to, note } = decideDoubt(said, c.round);
    if (to === 'retry') return drop(note);
    if (to === 'again') {
      await tx`UPDATE harness.doubt_checks SET round = 2, round_at = now(), updated_at = now() WHERE id = ${id}`;
      await ask(tx, { ...c, round: 2 }, AGENTS);
      return;
    }
    await setState(tx, id, to, note);
    if (to === 'fine') await closeDoubt(tx, c);
    if (to === 'person') await say(tx, `Doubt Checker: the two AIs do not agree about something in ${whereOf(c)}. A person has to look.`, 'warn');
  });
}

/** Takes one item both call wrong for this server alone. */
async function claim(id: string): Promise<Row | null> {
  const [c] = await sql<Row[]>`UPDATE harness.doubt_checks SET busy_until = now() + ${BUSY}::interval WHERE id = ${id} AND state = 'wrong' AND (busy_until IS NULL OR busy_until < now()) RETURNING *, read_at::text AS read_at`;
  return c ?? null;
}
async function fix(id: string, now: Date): Promise<Outcome | null> {
  const c = await claim(id);
  if (!c) return null;
  try {
    const o = await carryOut(c, now);
    if (o && o.state !== 'wrong' && o.state !== 'dropped') await say(sql, `Doubt Checker: ${whereOf(c)}. ${o.state === 'fixed' ? (o.fix?.way === 'answers' || o.fix?.way === 'sky' ? 'A list of answers or a question was corrected.' : o.note) : o.state === 'late' || o.state === 'maker' ? o.note : 'Something is wrong there, and a person has to correct it.'}`, o.state === 'fixed' || o.state === 'maker' ? 'info' : 'warn');
    return o;
  } finally {
    await sql`UPDATE harness.doubt_checks SET busy_until = NULL WHERE id = ${id}`;
  }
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
             (SELECT count(*)::int FROM harness.doubt_checks WHERE created_at > now() - interval '24 hours' AND item <> '') AS day, (SELECT count(*)::int FROM harness.doubt_checks WHERE state = 'checking') AS open`;
    let room = Math.min(used.perDay - used.day, AT_ONCE - used.open);
    if (room <= 0) return 0;
    const rows = await tx<Array<{ game: string; shelf: string; item_id: string; title: string; lines: ShelfItem['lines']; tags: string[]; doubt: string; read_at: string }>>`
      SELECT r.game, r.shelf, r.item_id, r.title, r.lines, r.tags, r.doubt, r.read_at::text AS read_at FROM harness.quality_readings r ${lastCheck()}
       WHERE ${isOpen()} AND (c.id IS NULL OR (c.state = 'dropped' AND c.updated_at < now() - make_interval(hours => ${REST_HOURS})))
         AND NOT EXISTS (SELECT 1 FROM harness.doubt_checks o WHERE o.game = r.game AND o.shelf = r.shelf AND o.item_id = r.item_id AND o.state IN ('checking', 'wrong'))
       ORDER BY CASE WHEN r.shelf IN ('days', 'show') THEN left(r.item_id, 10) ELSE '9' END, r.read_at, r.item_id LIMIT ${room * 3}`;
    let started = 0;
    for (const r of rows) {
      if (room <= 0) break;
      const words = hash(readWords(r));
      const before = await tx<Array<{ id: string; state: string; doubt: string }>>`SELECT id, state, doubt FROM harness.doubt_checks WHERE game = ${r.game} AND shelf = ${r.shelf} AND item_id = ${r.item_id} AND words = ${words} ORDER BY created_at DESC`;
      const known = before.find((b) => b.state === 'fine' && sameDoubt(b.doubt, r.doubt));
      if (known) {
        // Looked up already, and not a word of it changed since.
        await tx`UPDATE harness.doubt_checks SET read_at = ${r.read_at}::text::timestamptz, updated_at = now() WHERE id = ${known.id}`;
        await closeDoubt(tx, r);
        continue;
      }
      const whole = await readWhole(tx, r.game, r.shelf, r.item_id).catch((err: unknown) => { logger.warn({ err, game: r.game, shelf: r.shelf }, 'Doubt Checker: an item could not be read'); return null; });
      const item = whole ? wholeText(whole) : '';
      const tired = before.filter((b) => b.state === 'dropped' && sameDoubt(b.doubt, r.doubt)).length >= DROPS;
      const state = tired ? 'person' : item ? 'checking' : 'dropped';
      const [made] = await tx<Array<{ id: string }>>`
        INSERT INTO harness.doubt_checks (game, shelf, item_id, title, doubt, read_at, words, item, state, note)
        VALUES (${r.game}, ${r.shelf}, ${r.item_id}, ${r.title}, ${r.doubt}, ${r.read_at}::text::timestamptz, ${words}, ${item}, ${state}, ${tired ? 'The AIs were asked several times and never came to an answer.' : item ? '' : 'It could not be read. It is tried again later.'})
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
const rowOf = (r: CheckRow & { game: string; shelf: string; item_id: string; title: string }) => ({ ...wordOf({ ...r, canOut: whyPerson(r.game, r.shelf) === null }), game: r.game, name: nameOf(r), shelf: r.shelf, item: r.item_id, title: r.title });
export type DoubtRow = ReturnType<typeof rowOf>;

export const doubtChecker = {
  async runDue(now: Date = new Date()): Promise<void> {
    if (!(await checksOn())) {
      // Switched off: what is being looked up is given up and nothing changes. What both called wrong waits for the switch.
      const open = await sql<Array<{ id: string }>>`SELECT id FROM harness.doubt_checks WHERE state = 'checking'`;
      await each(open, (id) => sql.begin(async (t): Promise<void> => {
        const tx = t as unknown as Db;
        const [mine] = await tx`SELECT 1 FROM harness.doubt_checks WHERE id = ${id} AND state = 'checking' FOR UPDATE`;
        if (!mine) return;
        await cancelJobs(tx, id, 'the Doubt Checker was switched off');
        // As if it had never been asked: with the switch on again it is, at once.
        await tx`UPDATE harness.doubt_checks SET state = 'dropped', words = 'off', note = 'The Doubt Checker was switched off.', updated_at = now() - make_interval(hours => ${REST_HOURS}) WHERE id = ${id}`;
      }), 'a check was not given up');
    }
    await each(await sql<Array<{ id: string }>>`SELECT id FROM harness.doubt_checks WHERE state = 'checking' ORDER BY created_at`, (id) => settle(id, now), 'a check was not settled');
    // What a person decided is done whatever the switch says; the rest only up to the day's limit.
    const [{ n }] = await sql<[{ n: number }]>`SELECT count(*)::int AS n FROM harness.doubt_checks WHERE state = 'fixed' AND decided_by IS NULL AND updated_at > now() - interval '24 hours'`;
    const wrong = await sql<Array<{ id: string; decided_by: string | null }>>`SELECT id, decided_by FROM harness.doubt_checks WHERE state = 'wrong' ORDER BY CASE WHEN shelf = 'days' THEN left(item_id, 10) ELSE '9' END, created_at`;
    const mine = wrong.filter((w) => w.decided_by === null);
    await each([...wrong.filter((w) => w.decided_by !== null), ...((await checksOn()) ? mine.slice(0, Math.max(0, FIXED_PER_DAY - n)) : [])], (id) => fix(id, now), 'an item both call wrong was not put right');
    // Nobody can change a day that has begun.
    const waiting = await sql<Array<{ id: string; shelf: string; item_id: string }>>`SELECT id, shelf, item_id FROM harness.doubt_checks WHERE state IN ('person', 'maker') AND shelf IN ('days', 'show')`;
    await each(waiting.filter((w) => hasBegun(dayOfItem(w.shelf, w.item_id), now)), (id) => sql`UPDATE harness.doubt_checks SET state = 'late', note = 'Its day began before somebody looked at it. ' || note, updated_at = now() WHERE id = ${id} AND state IN ('person', 'maker')`, 'a day that began still waits');
    // The maker had its time: a board that is asked in a few days is for a person.
    await each(waiting.filter((w) => !hasBegun(dayOfItem(w.shelf, w.item_id), now) && tooLateForMaker(dayOfItem(w.shelf, w.item_id), now)), (id) => sql`UPDATE harness.doubt_checks SET state = 'person', note = 'The Darts maker has not corrected it, and its day is near.', updated_at = now() WHERE id = ${id} AND state = 'maker'`, 'a board near its day still waits');
    await start();
    await sql`DELETE FROM harness.doubt_checks WHERE state IN ('dropped', 'late') AND created_at < now() - make_interval(days => ${KEEP_DAYS})`;
  },

  /** For HQ: whether it works, what waits for a person, and what it did, the newest first. */
  async status(): Promise<{ on: boolean; perDay: number; agents: number; counts: { waiting: number; checking: number; person: number; maker: number; fine: number; fixed: number; late: number }; person: DoubtRow[]; maker: DoubtRow[]; done: DoubtRow[] }> {
    const list = (where: postgres.PendingQuery<postgres.Row[]>) => sql<Array<CheckRow & { game: string; shelf: string; item_id: string; title: string }>>`
      SELECT c.id, c.state, c.round, c.doubt, c.note, c.opinions, c.decided_by, c.updated_at, c.game, c.shelf, c.item_id, c.title FROM harness.doubt_checks c WHERE ${where} ORDER BY c.updated_at DESC LIMIT ${SHOWN}`;
    // A person's list holds what is still so: an item corrected or taken out since has left it.
    const stillSo = sql`EXISTS (SELECT 1 FROM harness.quality_readings r WHERE r.game = c.game AND r.shelf = c.shelf AND r.item_id = c.item_id AND r.read_at = c.read_at AND r.doubt <> '' AND NOT r.gone)`;
    const [on, [run], [open], person, maker, done] = await Promise.all([
      checksOn(),
      sql<[{ perDay: number; agents: number; fine: number; fixed: number; late: number }]>`
        SELECT coalesce((SELECT (value #>> '{}')::int FROM harness.policies WHERE key = 'doubts.per_day'), 0) AS "perDay", (SELECT count(*)::int FROM harness.agents WHERE slug = ANY(${AGENTS.map((a) => a.slug)}::text[]) AND status = 'active') AS agents,
               count(*) FILTER (WHERE state = 'fine')::int AS fine, count(*) FILTER (WHERE state = 'fixed')::int AS fixed, count(*) FILTER (WHERE state = 'late')::int AS late FROM harness.doubt_checks`,
      sql<[{ all: number; checking: number; person: number; maker: number }]>`
        SELECT count(*)::int AS all, count(*) FILTER (WHERE c.state IN ('checking', 'wrong'))::int AS checking, count(*) FILTER (WHERE c.state = 'person')::int AS person, count(*) FILTER (WHERE c.state = 'maker')::int AS maker FROM harness.quality_readings r ${lastCheck()} WHERE ${isOpen()}`,
      list(sql`c.state = 'person' AND ${stillSo}`), list(sql`c.state = 'maker' AND ${stillSo}`), list(sql`c.state IN ('fine', 'fixed', 'late')`),
    ]);
    return {
      on, perDay: run.perDay, agents: run.agents, counts: { waiting: open.all - open.checking - open.person - open.maker, checking: open.checking, person: open.person, maker: open.maker, fine: run.fine, fixed: run.fixed, late: run.late },
      person: person.map(rowOf), maker: maker.map(rowOf), done: done.map(rowOf),
    };
  },

  /** A person has the last word: it is fine as it reads, it goes out, or what was changed is changed back. */
  async decide(id: string, { action }: DecideDoubt, by: string, now: Date = new Date()): Promise<{ state: string; note: string }> {
    if (action === 'undo') {
      const [c] = await sql<Row[]>`UPDATE harness.doubt_checks SET busy_until = now() + ${BUSY}::interval WHERE id = ${id} AND state = 'fixed' AND (busy_until IS NULL OR busy_until < now()) RETURNING *, read_at::text AS read_at`;
      if (!c?.fix) throw new ConflictError('Nothing of it can be undone, or somebody is doing it now.');
      try {
        const left = await undoFix(c.fix, by, now);
        const note = `${by} put it back as it was.${left ? ` ${left}` : ''}`.slice(0, 1000);
        await sql.begin(async (t) => {
          const tx = t as unknown as Db;
          await tx`UPDATE harness.doubt_checks SET state = 'fine', decided_by = ${by}, note = ${note}, updated_at = now() WHERE id = ${id}`;
          await closeDoubt(tx, c);
          await say(tx, `Doubt Checker: ${by} put something in ${whereOf(c)} back as it was`);
        });
        return { state: 'fine', note };
      } finally {
        await sql`UPDATE harness.doubt_checks SET busy_until = NULL WHERE id = ${id}`;
      }
    }
    const [c] = await sql<Array<Pick<Row, 'game' | 'shelf' | 'item_id' | 'read_at'>>>`SELECT game, shelf, item_id, read_at::text AS read_at FROM harness.doubt_checks WHERE id = ${id}`;
    if (!c) throw new NotFoundError('This doubt is no longer there');
    if (action === 'out' && whyPerson(c.game, c.shelf)) throw new ConflictError(whyPerson(c.game, c.shelf)!);
    await sql.begin(async (t) => {
      const tx = t as unknown as Db;
      const moved = action === 'fine'
        ? await tx`UPDATE harness.doubt_checks SET state = 'fine', decided_by = ${by}, note = ${`${by} says it is fine.`}, updated_at = now() WHERE id = ${id} AND state IN ('person', 'maker') RETURNING 1`
        : await tx`UPDATE harness.doubt_checks SET state = 'wrong', decided_by = ${by}, note = ${`${by} says it is wrong.`}, fix = NULL, updated_at = now() WHERE id = ${id} AND state = 'person' RETURNING 1`;
      if (moved.length === 0) throw new ConflictError('Somebody decided it meanwhile. Load the page again.');
      if (action === 'fine') await closeDoubt(tx, c);
    });
    if (action === 'out') await fix(id, now);
    const [after] = await sql<[{ state: string; note: string }]>`SELECT state, note FROM harness.doubt_checks WHERE id = ${id}`;
    return { state: after.state, note: after.note };
  },
};
export type { DoubtWord };
