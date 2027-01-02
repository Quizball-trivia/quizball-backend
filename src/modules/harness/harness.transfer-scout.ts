import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { boundedAll } from '../hq/hq.concurrency.js';
import type { TransferState } from './harness.transfers.js';
import { askHours, BEATS, beatsDue, dayOf, newsAnswerSchema, playedAnswerSchema, readerDue, readFrom, seasonOf, signsFor, takeIn, windowOpen, type MoveKind, type NewsRow, type Reading, type Said, type Source } from './harness.transfer-scout.rules.js';
import { gaveWay } from './harness.rounds.js';

// The Transfer Scout: an agent reads the sites that write about transfers several times a day and hands in the moves that
// are done; at night two readers look whether a footballer who changed club has played for the new one. The football
// database takes both every morning (GET /agent/makers/transfers/news) and says who each man is (harness.transfers.ts).

type Db = typeof sql;
/** Before the makers of questions: news is wanted the same day, and it is a few short jobs. */
const PRIORITY = 2;
const LOCK = 'harness_transfer_scout';
/** The second reader is of another maker; while that one is away its stand-in must at least be another model. */
const READER = { first: 'transfer-scout', second: 'fact-checker' } as const;
/** Footballers a job, and jobs a night for each reader. */
const MEN = { job: 12, jobs: 5 };
/** Shown to the agent as known. */
const KNOWN = { days: 12, most: 150 };
const SHOWN = 60;
const json = (db: Db, value: unknown) => db.json(value as never);
const event = (db: Db, message: string) => db`INSERT INTO harness.events (type, level, message) VALUES ('transfers', 'info', ${message.slice(0, 1000)})`;

/** One at a time over all servers, in a transaction; null: another one is at it. */
const alone = <T>(work: (tx: Db) => Promise<T>): Promise<T | null> => sql.begin(async (t) => {
  const tx = t as unknown as Db;
  const [mine] = await tx<Array<{ yes: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtext(${LOCK})) AS yes`;
  if (!mine!.yes) gaveWay();
  return mine!.yes ? work(tx) : null;
}) as Promise<T | null>;

async function rulesNow(): Promise<{ on: boolean; perDay: number }> {
  const [r] = await sql<Array<{ on: boolean; perDay: number }>>`
    SELECT coalesce((SELECT value = 'true'::jsonb FROM harness.policies WHERE key = 'transfers.on'), false) AS on, coalesce((SELECT (value #>> '{}')::int FROM harness.policies WHERE key = 'transfers.per_day'), 0) AS "perDay"`;
  return r!;
}

interface Asked { id: string; name: string; born: number | null; from: string; to: string; day: string | null; league: string | null }
interface Round { id: string; kind: 'news' | 'played'; part: string; asked: Asked[]; answer: unknown }

async function takeNews(tx: Db, round: Round, now: Date): Promise<Record<string, unknown> | null> {
  const read = newsAnswerSchema.safeParse(round.answer);
  if (!read.success) return null;
  const season = signsFor(now);
  const rows = await tx<NewsRow[]>`SELECT id, key, name, born, from_club, from_country, to_club, to_country, kind, day::text AS day, sources, state, first_seen FROM harness.transfer_news WHERE season = ${season} ORDER BY first_seen, id`;
  const changes = takeIn(rows, read.data.moves, now);
  for (const c of changes) {
    const state = c.confirmed ? 'confirmed' : 'one_site';
    await tx`
      INSERT INTO harness.transfer_news AS n (key, season, name, born, from_club, from_country, to_club, to_country, kind, day, sources, state, confirmed_at)
      VALUES (${c.key}, ${season}, ${c.name}, ${c.born}, ${c.from}, ${c.fromIn}, ${c.to}, ${c.toIn}, ${c.kind}, ${c.day}, ${json(tx, c.sources)}, ${state}, ${c.confirmed ? now : null})
      ON CONFLICT (key) DO UPDATE SET born = excluded.born, from_club = excluded.from_club, from_country = excluded.from_country, to_country = excluded.to_country, day = excluded.day, sources = excluded.sources,
        state = CASE WHEN n.state = 'confirmed' THEN n.state ELSE excluded.state END, confirmed_at = coalesce(n.confirmed_at, excluded.confirmed_at), updated_at = now()`;
  }
  const fresh = changes.filter((c) => !c.id).length;
  const sure = changes.filter((c) => c.confirmed && !c.wasConfirmed).length;
  if (fresh || sure) await event(tx, `Transfer Scout: ${fresh} new moves, ${sure} confirmed`);
  // `moves`: for HQ's list of what the agent did, as it stood then.
  const moves = changes.slice(0, SHOWN).map((c) => ({ name: c.name, from: c.from, to: c.to, confirmed: c.confirmed, sites: c.sources.map((s) => s.site), pages: c.sources.map((s) => s.url) }));
  return { found: read.data.moves.length, fresh, confirmed: sure, unproven: read.data.unproven, sites: read.data.read, moves };
}

async function takePlayed(tx: Db, round: Round, now: Date): Promise<Record<string, unknown> | null> {
  const read = playedAnswerSchema.safeParse(round.answer);
  if (!read.success) return null;
  const asked = new Map(round.asked.map((m) => [m.id, m]));
  const given = new Map(read.data.answers.filter((a) => asked.has(a.id)).map((a) => [a.id, a]));
  // Left out by the reader: he found nothing. Without a line the man would be asked about again at once, all night long.
  const answers = round.asked.map((m) => given.get(m.id) ?? { id: m.id, played: 'unsure' as const, league: 'unsure' as const, match: '', url: '' });
  for (const a of answers) await tx`
    INSERT INTO harness.transfer_played (season, transfer_id, reader, model, played, league, match, url, at)
    VALUES (${seasonOf(now)}, ${a.id}, ${round.part}, ${read.data.model}, ${a.played}, ${a.league}, ${a.match}, ${a.url}, ${now})
    ON CONFLICT (season, transfer_id, reader) DO UPDATE SET model = excluded.model, played = excluded.played, league = excluded.league, match = excluded.match, url = excluded.url, at = excluded.at`;
  return { answered: given.size, yes: answers.filter((a) => a.played === 'yes').length, men: answers.map(({ id, played, match, url }) => ({ name: asked.get(id)!.name, to: asked.get(id)!.to, played, match, url })) };
}

export const transferScout = {
  /** What the finished jobs brought. A job that came to nothing is a lost round: the next one reads the same days again. */
  async settle(now: Date = new Date()): Promise<number> {
    return (await alone(async (tx) => {
      const rounds = await tx<Round[]>`
        SELECT r.id, r.kind, r.part, r.asked, r.answer FROM harness.transfer_rounds r LEFT JOIN harness.jobs j ON j.id = r.job_id
         WHERE r.state = 'open' AND (j.id IS NULL OR j.status IN ('done', 'failed', 'cancelled')) ORDER BY r.created_at LIMIT 40 FOR UPDATE OF r`;
      for (const round of rounds) {
        const result = round.answer == null ? null : await (round.kind === 'news' ? takeNews : takePlayed)(tx, round, now);
        await tx`UPDATE harness.transfer_rounds SET state = ${result ? 'done' : 'lost'}, result = ${json(tx, result ?? {})}, answer = NULL, settled_at = now() WHERE id = ${round.id}`;
      }
      return rounds.length;
    })) ?? 0;
  },

  /** The groups of sites whose turn it is. */
  async readNews(perDay: number, now: Date = new Date()): Promise<number> {
    if (!beatsDue(new Map(), perDay, now).length) return 0;
    return (await alone(async (tx) => {
      const last = await tx<Array<{ part: string; asked_at: Date; today: number; done_at: Date | null; open: boolean }>>`
        SELECT part, max(created_at) AS asked_at, count(*) FILTER (WHERE (created_at AT TIME ZONE 'Asia/Tbilisi')::date = ${dayOf(now)}::date)::int AS today, max(created_at) FILTER (WHERE state = 'done') AS done_at, bool_or(state = 'open') AS open FROM harness.transfer_rounds
         WHERE kind = 'news' AND created_at > now() - interval '30 days' GROUP BY 1`;
      const of = new Map(last.map((l) => [l.part, l]));
      const due = beatsDue(new Map(last.map((l) => [l.part, { at: l.asked_at, today: l.today }])), perDay, now).filter((b) => !of.get(b)?.open);
      if (!due.length) return 0;
      const known = await tx<Array<{ name: string; from: string; to: string; state: string; sources: Source[] }>>`
        SELECT name, from_club AS "from", to_club AS "to", state, sources FROM harness.transfer_news WHERE updated_at > now() - make_interval(days => ${KNOWN.days}) ORDER BY updated_at DESC LIMIT ${KNOWN.most}`;
      for (const part of due) {
        const [round] = await tx<Array<{ id: string }>>`INSERT INTO harness.transfer_rounds (kind, part) VALUES ('news', ${part}) RETURNING id`;
        const input = {
          round: round!.id, beat: part, since: readFrom(of.get(part)?.done_at ?? undefined, now),
          known: known.filter((k) => k.state === 'confirmed').map(({ name, to }) => ({ name, to })),
          open: known.filter((k) => k.state === 'one_site').map(({ name, from, to, sources }) => ({ name, from, to, sites: sources.map((s) => s.site).join(', ') })),
        };
        const [job] = await tx<Array<{ id: string }>>`INSERT INTO harness.jobs (kind, agent_slug, priority, max_attempts, input) VALUES ('transfer_news', 'transfer-scout', ${PRIORITY}, 2, ${json(tx, input)}) RETURNING id`;
        await tx`UPDATE harness.transfer_rounds SET job_id = ${job!.id} WHERE id = ${round!.id}`;
      }
      return due.length;
    })) ?? 0;
  },

  /** Footballers of this season's moves to a league the games ask for, whom no record shows on the pitch for the new club yet. */
  async askPlayed(now: Date = new Date()): Promise<number> {
    if (!askHours(now)) return 0;
    return (await alone(async (tx) => {
      const season = seasonOf(now);
      const men = await tx<Array<Asked & { f_played: Said | null; f_model: string; f_at: Date; s_played: Said | null; s_model: string; s_at: Date }>>`
        SELECT t.id, t.name, t.born, t.from_club AS "from", t.to_club AS "to", t.day::text AS day, t.league, f.played AS f_played, f.model AS f_model, f.at AS f_at, s.played AS s_played, s.model AS s_model, s.at AS s_at
          FROM harness.transfers t LEFT JOIN harness.transfer_played f ON f.season = t.season AND f.transfer_id = t.id AND f.reader = 'first' LEFT JOIN harness.transfer_played s ON s.season = t.season AND s.transfer_id = t.id AND s.reader = 'second'
         WHERE t.season = ${season} AND t.league IS NOT NULL AND t.state IN ('waits', 'unsure') AND (t.day IS NULL OR t.day < ${now}::timestamptz - interval '1 day')
           AND NOT EXISTS (SELECT 1 FROM harness.transfer_rounds r WHERE r.kind = 'played' AND r.asked @> jsonb_build_array(jsonb_build_object('id', t.id)) AND (r.state = 'open' OR (r.state = 'lost' AND r.created_at > now() - interval '12 hours')))
         ORDER BY t.day DESC NULLS LAST, t.id`;
      const reading = (played: Said | null, model: string, at: Date): Reading | null => (played ? { played, model, at } : null);
      const had = await tx<Array<{ part: string; n: number }>>`SELECT part, count(*)::int AS n FROM harness.transfer_rounds WHERE kind = 'played' AND (created_at AT TIME ZONE 'Asia/Tbilisi')::date = ${dayOf(now)}::date GROUP BY 1`;
      let jobs = 0;
      for (const reader of ['second', 'first'] as const) {
        const due = men.filter((m) => readerDue(reading(m.f_played, m.f_model, m.f_at), reading(m.s_played, m.s_model, m.s_at), now) === reader).slice(0, MEN.job * Math.max(0, MEN.jobs - (had.find((h) => h.part === reader)?.n ?? 0)));
        for (let i = 0; i < due.length; i += MEN.job) {
          const part = due.slice(i, i + MEN.job);
          const asked: Asked[] = part.map(({ id, name, born, from, to, day, league }) => ({ id, name, born, from, to, day, league }));
          const [round] = await tx<Array<{ id: string }>>`INSERT INTO harness.transfer_rounds (kind, part, asked) VALUES ('played', ${reader}, ${json(tx, asked)}) RETURNING id`;
          const input = { round: round!.id, moves: asked, ...(reader === 'second' ? { avoid: [...new Set(part.map((m) => m.f_model))] } : {}) };
          const [job] = await tx<Array<{ id: string }>>`INSERT INTO harness.jobs (kind, agent_slug, priority, max_attempts, input) VALUES ('transfer_played', ${READER[reader]}, ${PRIORITY}, 2, ${json(tx, input)}) RETURNING id`;
          await tx`UPDATE harness.transfer_rounds SET job_id = ${job!.id} WHERE id = ${round!.id}`;
          jobs += 1;
        }
      }
      return jobs;
    })) ?? 0;
  },

  /** The loop's round. Off, it takes in what was already on its way and gives nothing out. */
  async runDue(now: Date = new Date()): Promise<{ settled: number; news: number; played: number } | null> {
    const settled = await transferScout.settle(now);
    const rules = await rulesNow();
    if (!rules.on) return null;
    const [news, played] = [await transferScout.readNews(rules.perDay, now), await transferScout.askPlayed(now)];
    if (settled + news + played > 0) logger.info({ settled, news, played }, 'Transfer Scout');
    return { settled, news, played };
  },
  /** Between the rounds: what came back is taken in at once, and a yes goes to the second reader. */
  async moveOn(now: Date = new Date()): Promise<number> {
    if (!(await rulesNow()).on) return 0;
    const settled = await transferScout.settle(now);
    return settled ? settled + (await transferScout.askPlayed(now)) : 0;
  },

  /**
   * For the football database, every morning: the confirmed moves of this season, and what the readers saw. What only one
   * site says is apart: no fact for a game, but the refusals of Tic Tac Toe stop being sure about that man.
   */
  async forDatabase(now: Date = new Date()): Promise<{ season: number; news: DatabaseMove[]; rumours: DatabaseRumour[]; played: DatabasePlayed[] }> {
    const season = seasonOf(now);
    const [news, rumours, played] = await boundedAll([
      () => sql<DatabaseMove[]>`SELECT id, name, born, from_club AS "from", from_country AS "fromIn", to_club AS "to", to_country AS "toIn", kind, coalesce(day, (first_seen AT TIME ZONE 'Asia/Tbilisi')::date)::text AS day FROM harness.transfer_news WHERE state = 'confirmed' AND season = ${season} ORDER BY first_seen, id`,
      () => sql<DatabaseRumour[]>`SELECT name, born FROM harness.transfer_news WHERE state = 'one_site' AND season = ${season} ORDER BY first_seen, id`,
      () => sql<Array<{ id: string; reader: 'first' | 'second'; model: string; played: Said; league: Said; match: string; url: string; at: string }>>`
        SELECT transfer_id AS id, reader, model, played, league, match, url, (at AT TIME ZONE 'Asia/Tbilisi')::date::text AS at FROM harness.transfer_played WHERE season = ${season} ORDER BY transfer_id, reader`,
    ], 3);
    const by = new Map<string, Array<(typeof played)[number]>>();
    for (const p of played) by.set(p.id, [...(by.get(p.id) ?? []), p]);
    return {
      season, news, rumours,
      played: [...by].map(([id, seen]) => {
        const yes = seen.length === 2 && seen.every((s) => s.played === 'yes');
        const first = seen.find((s) => s.reader === 'first');
        return {
          id, at: seen.map((s) => s.at).sort().at(-1)!, played: yes ? 'yes' : first?.played === 'no' ? 'no' : 'unsure', league: yes && seen.every((s) => s.league === 'yes') ? 'yes' : 'unsure',
          seen: seen.map(({ model, played: p, league, match, url }) => ({ by: model, played: p, in_league: league, match, url })),
        };
      }),
    };
  },

  /** What the football database found out about them: which line of the season is his, or why it cannot tell. */
  async matched(rows: ReadonlyArray<{ news: string; id?: string | undefined; why?: string | undefined }>): Promise<number> {
    if (!rows.length) return 0;
    return (await sql`
      UPDATE harness.transfer_news n SET transfer_id = m.id, unmatched = coalesce(m.why, '')
        FROM jsonb_to_recordset(${json(sql, rows)}) AS m(news uuid, id text, why text) WHERE n.id = m.news`).count;
  },

  async view(now: Date = new Date()): Promise<ScoutView> {
    const season = seasonOf(now);
    const [rules, rounds, today, news, proofs] = await boundedAll([
      () => rulesNow(),
      () => sql<Array<{ part: string; at: Date | null; open: boolean; sites: string[] | null }>>`
        SELECT part, max(settled_at) FILTER (WHERE state = 'done') AS at, bool_or(state = 'open') AS open,
               (SELECT array_agg(DISTINCT s) FROM harness.transfer_rounds x, jsonb_array_elements_text(x.result -> 'sites') s WHERE x.kind = 'news' AND x.part = r.part AND x.state = 'done' AND x.created_at > now() - interval '36 hours') AS sites
          FROM harness.transfer_rounds r WHERE kind = 'news' AND created_at > now() - interval '30 days' GROUP BY 1`,
      () => sql<Array<{ found: number; confirmed: number }>>`
        SELECT count(*) FILTER (WHERE (first_seen AT TIME ZONE 'Asia/Tbilisi')::date = (now() AT TIME ZONE 'Asia/Tbilisi')::date)::int AS found, count(*) FILTER (WHERE (confirmed_at AT TIME ZONE 'Asia/Tbilisi')::date = (now() AT TIME ZONE 'Asia/Tbilisi')::date)::int AS confirmed
          FROM harness.transfer_news WHERE updated_at > now() - interval '3 days'`,
      () => sql<Array<Omit<ScoutMove, 'firstSeen'> & { first_seen: Date; season: number }>>`
        SELECT n.id, n.name, n.from_club AS "from", n.to_club AS "to", n.kind, n.day::text AS day, n.sources, n.state, n.unmatched, n.first_seen, n.season, t.state AS games
          FROM harness.transfer_news n LEFT JOIN harness.transfers t ON t.season = ${season} AND t.id = n.transfer_id ORDER BY coalesce(n.day, n.first_seen::date) DESC, n.first_seen DESC, n.id LIMIT ${SHOWN}`,
      () => sql<Array<{ name: string; to: string; match: string; url: string; at: Date }>>`
        SELECT t.name, t.to_club AS "to", s.match, s.url, s.at FROM harness.transfer_played s JOIN harness.transfer_played f ON f.season = s.season AND f.transfer_id = s.transfer_id AND f.reader = 'first' AND f.played = 'yes'
          JOIN harness.transfers t ON t.season = s.season AND t.id = s.transfer_id WHERE s.season = ${season} AND s.reader = 'second' AND s.played = 'yes' ORDER BY s.at DESC LIMIT 20`,
    ], 2);
    const lastAt = rounds.map((r) => r.at?.getTime() ?? 0).reduce((a, b) => Math.max(a, b), 0);
    return {
      on: rules.on, perDay: windowOpen(now) ? rules.perDay : Math.min(rules.perDay, 2), windowOpen: windowOpen(now), working: rounds.some((r) => r.open),
      lastAt: lastAt ? new Date(lastAt).toISOString() : null, sites: [...new Set(rounds.filter((r) => (BEATS as readonly string[]).includes(r.part)).flatMap((r) => r.sites ?? []))].sort(),
      today: today[0] ?? { found: 0, confirmed: 0 },
      moves: news.map(({ first_seen, season: of, ...m }) => ({ ...m, unmatched: m.unmatched || (of > season ? 'For the new season: it goes into our football database in July' : ''), firstSeen: first_seen.toISOString() })),
      played: proofs.map((p) => ({ ...p, at: p.at.toISOString() })),
    };
  },
};

interface DatabaseMove { id: string; name: string; born: number | null; from: string; fromIn: string; to: string; toIn: string; kind: MoveKind; day: string }
interface DatabaseRumour { name: string; born: number | null }
interface DatabasePlayed { id: string; at: string; played: Said; league: Said; seen: Array<{ by: string; played: Said; in_league: Said; match: string; url: string }> }
export interface ScoutMove {
  id: string; name: string; from: string; to: string; kind: MoveKind; day: string | null; sources: Source[]; state: 'one_site' | 'confirmed'; firstSeen: string;
  /** Whether the games count him there; null: the football database has not looked yet, or could not tell who he is (`unmatched` says why). */
  games: TransferState | null; unmatched: string;
}
export interface ScoutView {
  on: boolean; /** Times a day it reads each group of sites now. */ perDay: number; windowOpen: boolean; working: boolean; lastAt: string | null; /** Read in the last day and a half. */ sites: string[];
  today: { found: number; confirmed: number }; moves: ScoutMove[]; /** Seen on the pitch by both readers, the newest first. */ played: Array<{ name: string; to: string; match: string; url: string; at: string }>;
}
