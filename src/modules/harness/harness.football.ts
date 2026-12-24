import { createHash } from 'node:crypto';
import { z } from 'zod';
import { sql, type TransactionSql } from '../../db/index.js';
import { BadRequestError, NotFoundError } from '../../core/errors.js';
import { ttlCache } from '../hq/hq.cache.js';
import { boundedAll } from '../hq/hq.concurrency.js';

// HQ → Content → Live map → Football database: what our football database holds, club by club, and its faults. Read
// from the copy the database sends every night (harness.football_*).

export const footballClubParamSchema = z.object({ id: z.string().trim().min(1).max(40) });
export const footballPeopleQuerySchema = z.object({ q: z.string().trim().min(3).max(60) });

const count = z.number().int().nonnegative();
const year = z.number().int().nullable();
/** What the database sends about a club besides its footballers. */
const sentFactsSchema = z.object({
  from: year,
  to: year,
  current: count.nullable(),
  health: z.enum(['green', 'yellow', 'red', 'grey']),
  games: z.array(z.string()),
  sources: z.record(count),
  decades: z.record(count),
  issues: z.array(z.object({ code: z.string(), n: count })),
  /** Top-flight seasons with fewer than eleven known footballers. */
  missing: z.array(z.number().int()),
  /** Footballers Tic Tac Toe accepts for this club. */
  answers: count,
});
const sent = sentFactsSchema.shape;
/** The same as stored, read back: a field an older copy does not have shows as nothing, never as an error. */
const factsSchema = z.object({
  from: sent.from.catch(null), to: sent.to.catch(null), current: sent.current.catch(null), health: sent.health.catch('grey'), games: sent.games.catch([]),
  sources: sent.sources.catch({}), decades: sent.decades.catch({}), issues: sent.issues.catch([]), missing: sent.missing.catch([]), answers: sent.answers.catch(0),
});
export type FootballClubFacts = z.infer<typeof factsSchema>;

/** A footballer as sent: an array, because the names of the fields would be most of the size. */
const playerSchema = z.tuple([
  z.string(), z.string().nullable(), z.string().nullable(), z.number().int().nullable(), z.number().int().nullable(), z.number().int().nullable(),
  z.array(z.string()), z.array(z.string()), z.array(z.string()),
  // Last, when it is sent: the database's own key of the man, so two men with one name stay two.
]).rest(z.string().max(80));
export interface FootballPlayer {
  name: string; nationality: string | null; position: string | null; from: number | null; to: number | null; games: number | null;
  sources: string[]; usedIn: string[]; flags: string[];
}

export interface FootballClubRow extends FootballClubFacts { id: string; name: string; country: string | null; players: number }
interface Row { id: string; name: string; country: string | null; players: number; facts: unknown }

export const clubOf = ({ facts, ...row }: Row): FootballClubRow => ({ ...row, ...factsSchema.parse(facts ?? {}) });
/** Pure: the footballers of a club, without a line that cannot be read. */
export const squadOf = (squad: unknown): FootballPlayer[] =>
  (Array.isArray(squad) ? squad : []).flatMap((raw) => {
    const p = playerSchema.safeParse(raw);
    if (!p.success) return [];
    const [name, nationality, position, from, to, games, sources, usedIn, flags] = p.data;
    return [{ name, nationality, position, from, to, games, sources, usedIn, flags }];
  });

/** One man with every club we know him at. */
export interface FootballPerson { name: string; nationality: string | null; position: string | null; clubs: Array<FootballPlayer & { id: string; club: string; country: string | null; /** Tic Tac Toe has a list for this club. */ asked: boolean }> }

const LETTERS: Record<string, string> = { ø: 'o', ł: 'l', đ: 'd', ð: 'd', ß: 'ss', æ: 'ae', œ: 'oe', ı: 'i', þ: 'th' };
/** Pure: a name as it is searched, without accents, capitals and signs. */
export const searchName = (name: string): string =>
  name.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[øłđðßæœıþ]/g, (c) => LETTERS[c]).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

export interface FootballFault {
  id: string; title: string; priority: number; count: number; countBefore: number | null; cause: string; hurts: string; fix: string;
  examples: string[]; status: 'open' | 'fixing' | 'fixed' | 'accepted'; checkedAt: string;
  /** The count of each night, the oldest first. */
  history: Array<{ day: string; count: number }>;
}

const testSchema = z.object({ id: z.string().regex(/^[a-z0-9_-]{2,60}$/), title: z.string().trim().min(1).max(200), ok: z.boolean(), detail: z.string().max(4000).default('') });
/** One test of a new copy of the database, or one job the watchman looked at. */
export type FootballTest = z.infer<typeof testSchema>;
const testsOf = (raw: unknown): FootballTest[] => (Array.isArray(raw) ? raw : []).flatMap((t) => { const r = testSchema.safeParse(t); return r.success ? [r.data] : []; });

const fixedFaultSchema = z.object({ fault: z.string().regex(/^[a-z0-9_]{2,60}$/), tried: count, fixed: count, held: count });
const fixSampleSchema = z.object({ id: z.string().min(1).max(200), fault: z.string().max(60), say: z.string().max(500), result: z.enum(['fixed', 'held']), why: z.string().max(1000).default('') });
/** One night of the gap fixer. "Fixed" means proposed with full proof. */
export interface FootballFixes { day: string; at: string; spentCents: number; limitCents: number; byFault: Array<z.infer<typeof fixedFaultSchema>>; samples: Array<z.infer<typeof fixSampleSchema>> }

const MAX_CLUBS = 5_000;
const MAX_PEOPLE = 30;
const HISTORY_DAYS = 30;
const KEEP_DAYS = 90;
const summaryCache = ttlCache<'summary', Awaited<ReturnType<typeof readSummary>>>(5 * 60_000);
const clubsCache = ttlCache<'clubs', FootballClubRow[]>(5 * 60_000);

const clearCache = (): void => { summaryCache.clear(); clubsCache.clear(); };

const readClubs = async (): Promise<FootballClubRow[]> =>
  (await sql<Row[]>`SELECT id, name, country, players, facts FROM harness.football_clubs ORDER BY players DESC, name LIMIT ${MAX_CLUBS}`).map(clubOf);

/** Everything about the database but the clubs themselves. */
async function readSummary() {
  const [copy, faults, nights, checks, fixes] = await boundedAll([
    () => sql<Array<{ taken_at: Date; totals: Record<string, unknown> }>>`SELECT taken_at, totals FROM harness.football_copy WHERE id`,
    () => sql<Array<{ id: string; title: string; priority: number; count: number; count_before: number | null; cause: string; hurts: string; fix: string; examples: unknown; status: FootballFault['status']; checked_at: Date }>>`
      SELECT id, title, priority, count, count_before, cause, hurts, fix, examples, status, checked_at FROM harness.football_faults ORDER BY (status IN ('fixed', 'accepted')), priority, count DESC`,
    () => sql<Array<{ fault: string; day: string; count: number }>>`
      SELECT fault, day::text, count FROM harness.football_fault_days WHERE day > (SELECT max(day) FROM harness.football_fault_days) - ${HISTORY_DAYS}::int ORDER BY day`,
    () => sql<Array<{ at: Date; passed: boolean; tests: unknown; watch: unknown; counts: unknown }>>`SELECT at, passed, tests, watch, counts FROM harness.football_checks ORDER BY at DESC LIMIT ${HISTORY_DAYS}`,
    () => sql<Array<{ day: string; at: Date; spent_cents: number; limit_cents: number; by_fault: unknown; samples: unknown }>>`SELECT day::text, at, spent_cents, limit_cents, by_fault, samples FROM harness.football_fixes ORDER BY day DESC LIMIT ${HISTORY_DAYS}`,
  ], 1);
  const history = new Map<string, FootballFault['history']>();
  for (const { fault, day, count } of nights) history.set(fault, [...(history.get(fault) ?? []), { day, count }]);
  const totals = Object.fromEntries(Object.entries(copy[0]?.totals ?? {}).filter((e): e is [string, number] => typeof e[1] === 'number'));
  return {
    /** Null: the database has never sent its copy here. */
    takenAt: copy[0]?.taken_at.toISOString() ?? null,
    totals,
    /** The last test of a new copy, before the games may use it; null: none yet. */
    check: checks[0] ? { at: checks[0].at.toISOString(), passed: checks[0].passed, tests: testsOf(checks[0].tests), watch: testsOf(checks[0].watch), counts: z.record(count).catch({}).parse(checks[0].counts) } : null,
    /** The newest first. */
    checks: checks.map((c) => ({ at: c.at.toISOString(), passed: c.passed })),
    /** The gap fixer's nights, the newest first; only the newest brings its cases. */
    fixes: fixes.map((f, i): FootballFixes => ({
      day: f.day, at: f.at.toISOString(), spentCents: f.spent_cents, limitCents: f.limit_cents,
      byFault: z.array(fixedFaultSchema).catch([]).parse(f.by_fault), samples: i === 0 ? z.array(fixSampleSchema).catch([]).parse(f.samples) : [],
    })),
    faults: faults.map(({ count_before, checked_at, examples, ...f }): FootballFault => ({ ...f, history: history.get(f.id) ?? [], countBefore: count_before, checkedAt: checked_at.toISOString(), examples: Array.isArray(examples) ? examples.filter((e): e is string => typeof e === 'string') : [] })),
  };
}

const id = z.string().trim().min(1).max(40);
/** The nightly copy, sent in parts that fit a request: clubs, then one closing call. */
export const footballCopySchema = z.discriminatedUnion('part', [
  z.object({
    part: z.literal('clubs'),
    clubs: z.array(z.object({
      id, name: z.string().trim().min(1).max(120), country: z.string().trim().min(1).max(60).nullable(),
      facts: sentFactsSchema, squad: z.array(playerSchema).max(4000),
    })).min(1).max(200),
  }),
  z.object({
    part: z.literal('finish'),
    takenAt: z.string().datetime(),
    totals: z.record(z.number()),
    /** Every club the database holds now: a club that is not named leaves HQ. */
    clubs: z.array(id).min(1).max(MAX_CLUBS),
    /** Every check the audit ran, a clean one with 0. One that is not named was not counted: its last number stays. */
    faults: z.array(z.object({
      id: z.string().regex(/^[a-z0-9_]{2,60}$/), title: z.string().trim().min(1).max(200), priority: z.number().int().min(1).max(3), count,
      cause: z.string().max(1000).default(''), hurts: z.string().max(1000).default(''), fix: z.string().max(1000).default(''), examples: z.array(z.string().max(200)).max(12).default([]),
    })).max(60),
  }),
  z.object({
    part: z.literal('check'),
    at: z.string().datetime(),
    tests: z.array(testSchema).min(1).max(40),
    watch: z.array(testSchema).max(60).default([]),
    /** Every fault as counted in the new copy. */
    counts: z.record(count).default({}),
  }),
  z.object({
    part: z.literal('fixes'),
    day: z.string().date(),
    at: z.string().datetime({ offset: true }),
    spentCents: count,
    limitCents: count,
    byFault: z.array(fixedFaultSchema).max(60),
    samples: z.array(fixSampleSchema).max(100).default([]),
  }),
]);
export type FootballCopy = z.infer<typeof footballCopySchema>;

export const footballDatabase = {
  /** The football database's own machine sends its copy. A club that did not change is not written again. */
  async receive(copy: FootballCopy): Promise<{ written: number; removed: number }> {
    if (copy.part === 'clubs') {
      const rows = copy.clubs.map((c) => ({ ...c, players: c.squad.length, hash: createHash('sha256').update(JSON.stringify(c)).digest('hex') }));
      // A copy taken from a half-built database must not wipe the footballers we show.
      const [held] = await sql<Array<{ players: number; ids: string[] | null }>>`SELECT coalesce(sum(players), 0)::int AS players, array_agg(id) AS ids FROM harness.football_clubs WHERE id = ANY(${rows.map((r) => r.id)})`;
      const had = new Set(held.ids ?? []);
      const now = rows.reduce((t, r) => t + (had.has(r.id) ? r.players : 0), 0);
      if (held.players > 200 && now < held.players / 2) throw new BadRequestError(`These clubs would go from ${held.players} footballers to ${now}; refused`);
      const written = await sql.begin(async (t: TransactionSql) => {
        const tx = t as unknown as typeof sql;
        const changed = await tx<Array<{ id: string }>>`
          INSERT INTO harness.football_clubs AS f (id, name, country, players, facts, squad, hash)
          SELECT c.id, c.name, c.country, c.players, c.facts, c.squad, c.hash
          FROM jsonb_to_recordset(${tx.json(rows as never)}) AS c(id text, name text, country text, players int, facts jsonb, squad jsonb, hash text)
          ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, country = EXCLUDED.country, players = EXCLUDED.players,
            facts = EXCLUDED.facts, squad = EXCLUDED.squad, hash = EXCLUDED.hash, updated_at = now()
          WHERE f.hash <> EXCLUDED.hash RETURNING id`;
        const ids = changed.map((c) => c.id);
        const names = rows.filter((c) => ids.includes(c.id)).flatMap((c) => c.squad.map((p, place) => ({ club_id: c.id, place, person: p[9] ?? `${p[0]}|${p[1] ?? ''}`, name: searchName(p[0]) })));
        await tx`DELETE FROM harness.football_names WHERE club_id = ANY(${ids})`;
        await tx`INSERT INTO harness.football_names (club_id, place, person, name)
          SELECT n.club_id, n.place, n.person, n.name FROM jsonb_to_recordset(${tx.json(names)}) AS n(club_id text, place int, person text, name text)`;
        return ids.length;
      });
      return { written, removed: 0 };
    }
    if (copy.part === 'check') {
      // Passed means every test: the machine does not get to say so itself.
      const written = await sql`
        INSERT INTO harness.football_checks (at, passed, tests, watch, counts) VALUES (${copy.at}, ${copy.tests.every((t) => t.ok)}, ${sql.json(copy.tests)}, ${sql.json(copy.watch)}, ${sql.json(copy.counts)})
        ON CONFLICT (at) DO UPDATE SET passed = EXCLUDED.passed, tests = EXCLUDED.tests, watch = EXCLUDED.watch, counts = EXCLUDED.counts`;
      await sql`DELETE FROM harness.football_checks WHERE at < ${copy.at}::timestamptz - make_interval(days => ${KEEP_DAYS}::int)`;
      clearCache();
      return { written: written.count, removed: 0 };
    }
    if (copy.part === 'fixes') {
      const written = await sql`
        INSERT INTO harness.football_fixes (day, at, spent_cents, limit_cents, by_fault, samples)
        VALUES (${copy.day}, ${copy.at}, ${copy.spentCents}, ${copy.limitCents}, ${sql.json(copy.byFault)}, ${sql.json(copy.samples)})
        ON CONFLICT (day) DO UPDATE SET at = EXCLUDED.at, spent_cents = EXCLUDED.spent_cents, limit_cents = EXCLUDED.limit_cents, by_fault = EXCLUDED.by_fault, samples = EXCLUDED.samples`;
      await sql`DELETE FROM harness.football_fixes WHERE day < ${copy.day}::date - ${KEEP_DAYS}::int`;
      clearCache();
      return { written: written.count, removed: 0 };
    }
    const removed = await sql.begin(async (t: TransactionSql) => {
      const tx = t as unknown as typeof sql;
      const [held] = await tx<Array<{ all: number; kept: number }>>`SELECT count(*)::int AS all, count(*) FILTER (WHERE id = ANY(${copy.clubs}))::int AS kept FROM harness.football_clubs`;
      if (held.kept < copy.clubs.length) throw new BadRequestError(`${copy.clubs.length - held.kept} of the named clubs were never sent`);
      // A broken night must not empty the page.
      if (held.all - held.kept > held.all * 0.2) throw new BadRequestError(`${held.all - held.kept} of ${held.all} clubs would go; refused`);
      const gone = await tx`DELETE FROM harness.football_clubs WHERE NOT (id = ANY(${copy.clubs}))`;
      await tx`INSERT INTO harness.football_copy (id, taken_at, totals) VALUES (true, ${copy.takenAt}, ${tx.json(copy.totals)})
        ON CONFLICT (id) DO UPDATE SET taken_at = EXCLUDED.taken_at, totals = EXCLUDED.totals`;
      for (const f of copy.faults) {
        await tx`
          INSERT INTO harness.football_faults AS f (id, title, priority, count, cause, hurts, fix, examples, status, checked_at)
          VALUES (${f.id}, ${f.title}, ${f.priority}, ${f.count}, ${f.cause}, ${f.hurts}, ${f.fix}, ${tx.json(f.examples)}, ${f.count === 0 ? 'fixed' : 'open'}, ${copy.takenAt})
          ON CONFLICT (id) DO UPDATE SET title = EXCLUDED.title, priority = EXCLUDED.priority, cause = EXCLUDED.cause, hurts = EXCLUDED.hurts, fix = EXCLUDED.fix,
            examples = EXCLUDED.examples, checked_at = EXCLUDED.checked_at, count = EXCLUDED.count,
            count_before = CASE WHEN f.count <> EXCLUDED.count THEN f.count ELSE f.count_before END,
            status = CASE WHEN EXCLUDED.count = 0 THEN 'fixed' WHEN f.status = 'fixed' THEN 'open' ELSE f.status END`;
        await tx`INSERT INTO harness.football_fault_days AS d (fault, day, count) VALUES (${f.id}, (${copy.takenAt}::timestamptz AT TIME ZONE 'Asia/Tbilisi')::date, ${f.count})
          ON CONFLICT (fault, day) DO UPDATE SET count = EXCLUDED.count`;
      }
      await tx`DELETE FROM harness.football_fault_days WHERE day < (${copy.takenAt}::timestamptz AT TIME ZONE 'Asia/Tbilisi')::date - ${KEEP_DAYS}::int`;
      return gone.count;
    });
    clearCache();
    return { written: 0, removed };
  },

  /** What the pages that only show totals need. */
  summary: () => summaryCache.get('summary', readSummary),
  async list() {
    const summary = await footballDatabase.summary();
    return { ...summary, clubs: await clubsCache.get('clubs', readClubs) };
  },
  async club(id: string) {
    const [row] = await sql<Array<Row & { squad: unknown }>>`SELECT id, name, country, players, facts, squad FROM harness.football_clubs WHERE id = ${id}`;
    if (!row) throw new NotFoundError('Club not found');
    const { squad, ...club } = row;
    return { ...clubOf(club), squad: squadOf(squad) };
  },
  /** Footballers by name, each with all his clubs. The best fit first: the whole name, then its start, then who has most clubs. */
  async people(q: string): Promise<{ people: FootballPerson[]; more: boolean }> {
    const text = searchName(q);
    if (text.length < 3) return { people: [], more: false };
    const found = await sql<Array<{ person: string; club_id: string; club: string; country: string | null; asked: boolean; line: unknown }>>`
      WITH men AS MATERIALIZED (
        SELECT person, bool_or(name = ${text}) AS whole, bool_or(starts_with(name, ${text})) AS start, count(*) AS clubs
        FROM harness.football_names WHERE strpos(name, ${text}) > 0 GROUP BY person
        ORDER BY 2 DESC, 3 DESC, 4 DESC, person LIMIT ${MAX_PEOPLE + 1}
      )
      SELECT n.person, c.id AS club_id, c.name AS club, c.country, coalesce((c.facts->>'answers')::int, 0) > 0 AS asked, c.squad->n.place AS line
      FROM men JOIN harness.football_names n USING (person) JOIN harness.football_clubs c ON c.id = n.club_id
      ORDER BY men.whole DESC, men.start DESC, men.clubs DESC, n.person`;
    const people = new Map<string, FootballPerson>();
    for (const r of found) {
      const [p] = squadOf([r.line]);
      if (!p) continue;
      const man = people.get(r.person) ?? { name: p.name, nationality: null, position: null, clubs: [] };
      man.nationality ??= p.nationality;
      man.position ??= p.position;
      man.clubs.push({ ...p, id: r.club_id, club: r.club, country: r.country, asked: r.asked });
      people.set(r.person, man);
    }
    const list = [...people.values()];
    for (const man of list) man.clubs.sort((a, b) => (a.from ?? a.to ?? 9999) - (b.from ?? b.to ?? 9999) || (a.to ?? 9999) - (b.to ?? 9999));
    return { people: list.slice(0, MAX_PEOPLE), more: list.length > MAX_PEOPLE };
  },
  clearCache,
};
