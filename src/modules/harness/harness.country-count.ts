import { config } from '../../core/config.js';
import { logger } from '../../core/logger.js';
import { sql, withStatementTimeout } from '../../db/index.js';
import { GAMES } from './harness.games.js';
import { georgia } from './harness.seen-before.js';

// HQ → Content → Countries: what the people of each country played, counted once per day after the day is over
// (harness.country_plays). A day is read in small pieces with a rest between them: some games keep a whole match in one
// column, and the site has to stay quick while this runs.

type Db = typeof sql;
type Part = ReturnType<typeof sql>;

/** The days the page can look back on. */
export const COUNT_DAYS = 28;
/** The three old quiz games play the same categories and are steered together. */
export const QUIZ = 'quiz';
export const QUIZ_GAMES: readonly string[] = ['ranked', 'friendly', 'party-quiz'];

/** Georgia's clock. A day begun before the last hour is done well before the evening, when the site is busiest. */
const FROM_HOUR = 1;
const TO_HOUR = 17;
const TICK_MS = 5 * 60_000;
const REST_MS = 400;
const READ_MS = 10_000;
/** Matches read at once. Every auction carries some fifty kilobytes. */
const BATCH = { kickOff: 120, quiz: 300, grid: 1500, auction: 150 };
/** A day that failed twice is left alone until the next one, on every server. */
const TRIES = 2;

export interface CountedRow { market: string; game: string; key: string; people: number; plays: number; offered: number; picked: number; banned: number; answered: number; correct: number }
/** What one person did with one category or pack in a part of the day. */
export interface PersonRow { who: string; market: string; key: string; plays: number; offered?: number; picked: number; banned?: number; answered: number; correct: number }

/** Games counted under another name than their own: the rooms of two daily challenges are those challenges with friends. */
const ALSO: Readonly<Record<string, string>> = { tic_tac_toe: 'football-grid', career_path: 'daily-challenges', countdown: 'daily-challenges' };

/** Pure: the game in HQ a kind of play belongs to; null when HQ has no game of that name. */
export function gameOfMode(mode: string): string | null {
  if (mode.startsWith('duel:')) return 'duels';
  if (mode.startsWith('daily:')) return 'daily-challenges';
  const name = mode.replace(/^room:/, '');
  const key = ALSO[name] ?? name.replaceAll('_', '-');
  return GAMES.some((g) => g.key === key) ? key : null;
}

/** Pure: the parts of a day put together. A person who played a category counts once, however many parts they are in. */
export function together(game: string, rows: readonly PersonRow[]): CountedRow[] {
  const out = new Map<string, CountedRow>();
  const seen = new Set<string>();
  for (const r of rows) {
    const at = `${r.market}|${r.key}`;
    let line = out.get(at);
    if (!line) out.set(at, (line = { market: r.market, game, key: r.key, people: 0, plays: 0, offered: 0, picked: 0, banned: 0, answered: 0, correct: 0 }));
    if (r.plays > 0 && !seen.has(`${at}|${r.who}`)) {
      line.people += 1;
      seen.add(`${at}|${r.who}`);
    }
    line.plays += r.plays;
    line.offered += r.offered ?? 0;
    line.picked += r.picked;
    line.banned += r.banned ?? 0;
    line.answered += r.answered;
    line.correct += r.correct;
  }
  return [...out.values()];
}

/** Pure: whether a day may be counted at this hour. The very first one, tried once, does not wait for the night. */
export const mayCount = (hour: number, neverTried: boolean): boolean => neverTried || (hour >= FROM_HOUR && hour < TO_HOUR);

const chunks = <T>(list: readonly T[], size: number): T[][] => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));

const inDay = (column: Part, day: string) => sql`${column} >= (${day}::date::timestamp AT TIME ZONE 'Asia/Tbilisi') AND ${column} < ((${day}::date + 1)::timestamp AT TIME ZONE 'Asia/Tbilisi')`;
/** A country named by two markets belongs to the first, as when a match is dealt. */
const lands = () => sql`land AS MATERIALIZED (SELECT DISTINCT ON (c) c AS country, code FROM public.markets, unnest(countries) c ORDER BY c, code)`;
const realPerson = () => sql`NOT u.is_ai AND NOT u.is_seed AND NOT u.is_deleted AND u.partner_slug IS NULL AND coalesce(u.role, 'user') NOT IN ('admin', 'partner_staff')`;

const read = <T>(query: (tx: Db) => PromiseLike<T>): Promise<T> => withStatementTimeout(async (tx) => query(tx as unknown as Db), READ_MS);

/** Everybody who played on the day, once per name in `names` (a kind of play can count under several). */
const players = (day: string, names: ReadonlyArray<readonly [mode: string, name: string]>) => sql`
  ${lands()}, person AS MATERIALIZED (
    SELECT p.ident, n.name, sum(p.plays)::int AS plays, upper(coalesce(nullif(max(u.country), ''), nullif(max(j.country), ''))) AS country
      FROM audience.player_days p
      JOIN unnest(${names.map((n) => n[0])}::text[], ${names.map((n) => n[1])}::text[]) AS n(mode, name) ON n.mode = p.mode
      LEFT JOIN public.users u ON u.id = p.user_id
      LEFT JOIN public.guest_journeys j ON j.guest_id = (CASE WHEN p.guest_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN p.guest_id::uuid END)
     WHERE p.day = ${day}::date GROUP BY 1, 2
  )`;

/** Whole games: from the site's own list of who played what, guests included. */
async function wholeGames(day: string): Promise<CountedRow[]> {
  const modes = (await read((tx) => tx<Array<{ mode: string }>>`SELECT DISTINCT mode FROM audience.player_days WHERE day = ${day}::date`)).map((r) => r.mode);
  const own = modes.flatMap((m) => { const game = gameOfMode(m); return game ? [[m, game] as const] : []; });
  const rows = await read((tx) => tx<Array<Pick<CountedRow, 'market' | 'game' | 'people' | 'plays'>>>`
    WITH ${players(day, own)}
    SELECT coalesce(l.code, 'other') AS market, p.name AS game, count(*)::int AS people, sum(p.plays)::int AS plays
      FROM person p LEFT JOIN land l ON l.country = p.country GROUP BY 1, 2`);
  const any = [...modes.map((m) => [m, ''] as const), ...own.map(([m, game]) => [m, QUIZ_GAMES.includes(game) ? QUIZ : game] as const)];
  await read((tx) => tx`
    WITH ${players(day, any)}
    INSERT INTO harness.country_people AS c (who, game, market, last_day)
    SELECT hashtextextended(p.ident, 0), p.name, coalesce(l.code, 'other'), ${day}::date FROM person p LEFT JOIN land l ON l.country = p.country
    ON CONFLICT (who, game) DO UPDATE SET market = EXCLUDED.market, last_day = EXCLUDED.last_day WHERE EXCLUDED.last_day >= c.last_day`);
  return rows.map((r) => ({ ...r, key: '', offered: 0, picked: 0, banned: 0, answered: 0, correct: 0 }));
}

/** Kick Off keeps its bans, picks and answers in the match itself: seat 0 is `player`, seat 1 `opponent`. */
const kickOffBatch = (ids: string[]) => read((tx) => tx<PersonRow[]>`
  WITH ${lands()}, seats AS MATERIALIZED (
    SELECT s.user_id, u.country, s.seat * 2 AS at, x.tally, x.match -> 'draft' -> 'pool' AS pool,
           x.match #> ARRAY['draft', 'bans', side.name] AS bans, x.match #> ARRAY['usedCategories', side.name] AS used
      FROM public.room_matches m
     CROSS JOIN LATERAL jsonb_to_record(m.state) AS x(match jsonb, tally jsonb)
      JOIN public.room_seats s ON s.match_id = m.id AND s.admitted AND s.seat IN (0, 1)
     CROSS JOIN LATERAL (SELECT CASE s.seat WHEN 0 THEN 'player' ELSE 'opponent' END AS name) side
      JOIN public.users u ON u.id = s.user_id AND ${realPerson()}
     WHERE m.id = ANY(${ids}::uuid[])
  ), said AS MATERIALIZED (
    SELECT s.user_id, s.country, k.key, (jsonb_typeof(s.pool) = 'array')::int AS offered, coalesce(s.used ? k.key, false) AS picked, coalesce(s.bans ? k.key, false) AS banned,
           coalesce((s.tally -> k.key ->> s.at)::int, 0) AS answered, coalesce((s.tally -> k.key ->> s.at + 1)::int, 0) AS correct
      FROM seats s CROSS JOIN LATERAL (
        SELECT jsonb_array_elements_text(s.pool) AS key WHERE jsonb_typeof(s.pool) = 'array'
        UNION ALL SELECT jsonb_object_keys(s.tally) WHERE jsonb_typeof(s.pool) IS DISTINCT FROM 'array' AND jsonb_typeof(s.tally) = 'object'
      ) k
  )
  SELECT p.user_id::text AS who, coalesce(l.code, 'other') AS market, p.key, p.plays, p.offered, p.picked, p.banned, p.answered, p.correct FROM (
    SELECT user_id, country, key, (count(*) FILTER (WHERE picked OR answered > 0))::int AS plays, sum(coalesce(offered, 0))::int AS offered, (count(*) FILTER (WHERE picked))::int AS picked,
           (count(*) FILTER (WHERE banned))::int AS banned, sum(answered)::int AS answered, sum(correct)::int AS correct
      FROM said GROUP BY 1, 2, 3
  ) p LEFT JOIN land l ON l.country = upper(p.country)`);

/** Questions the daily challenges gave members (an answer is not kept per question). */
async function dailyChallenges(day: string): Promise<CountedRow[]> {
  return read((tx) => tx<CountedRow[]>`
    WITH ${lands()}, person AS (
      SELECT s.user_id, u.country, q.category_id::text AS key, count(*) AS given
        FROM public.daily_challenge_served_questions s JOIN public.users u ON u.id = s.user_id AND ${realPerson()} JOIN public.questions q ON q.id = s.question_id
       WHERE q.category_id IS NOT NULL AND ${inDay(sql`s.served_at`, day)} GROUP BY 1, 2, 3
    )
    SELECT coalesce(l.code, 'other') AS market, 'daily-challenges' AS game, p.key, count(*)::int AS people, sum(p.given)::int AS plays, sum(p.given)::int AS offered,
           0 AS picked, 0 AS banned, 0 AS answered, 0 AS correct
      FROM person p LEFT JOIN land l ON l.country = upper(p.country) GROUP BY 1, 3`);
}

async function freeKicks(day: string): Promise<CountedRow[]> {
  return read((tx) => tx<CountedRow[]>`
    WITH ${lands()}, rounds AS MATERIALIZED (
      SELECT r.id, r.user_id, u.country FROM public.free_kicks_rounds r JOIN public.users u ON u.id = r.user_id AND ${realPerson()} WHERE ${inDay(sql`r.created_at`, day)}
    ), person AS (
      SELECT r.user_id, r.country, q.category_id::text AS key, count(*) FILTER (WHERE e.event_type = 'question_dealt') AS given,
             count(*) FILTER (WHERE e.event_type = 'answer') AS answered, count(*) FILTER (WHERE e.event_type = 'answer' AND e.answer_correct) AS correct
        FROM rounds r JOIN public.free_kicks_events e ON e.round_id = r.id AND e.question_id IS NOT NULL JOIN public.questions q ON q.id = e.question_id
       WHERE q.category_id IS NOT NULL GROUP BY 1, 2, 3
    )
    SELECT coalesce(l.code, 'other') AS market, 'free-kicks' AS game, p.key, count(*)::int AS people, sum(p.given)::int AS plays, sum(p.given)::int AS offered,
           0 AS picked, 0 AS banned, sum(p.answered)::int AS answered, sum(p.correct)::int AS correct
      FROM person p LEFT JOIN land l ON l.country = upper(p.country) GROUP BY 1, 3`);
}

/** The old quiz games: the two categories of the match, and the category of every question answered in it. */
const quizBatch = (ids: string[]) => read((tx) => tx<PersonRow[]>`
  WITH ${lands()}, seats AS MATERIALIZED (
    SELECT m.id, p.user_id, u.country, m.category_a_id AS a, m.category_b_id AS b
      FROM public.matches m JOIN public.match_players p ON p.match_id = m.id JOIN public.users u ON u.id = p.user_id AND ${realPerson()}
     WHERE m.id = ANY(${ids}::uuid[])
  ), person AS (
    SELECT s.user_id, s.country, x.key, count(DISTINCT s.id)::int AS plays, sum(x.picked)::int AS picked, sum(x.answered)::int AS answered, sum(x.correct)::int AS correct
      FROM seats s CROSS JOIN LATERAL (
        SELECT s.a AS key, 1 AS picked, 0 AS answered, 0 AS correct WHERE s.a IS NOT NULL
        UNION ALL SELECT s.b, 1, 0, 0 WHERE s.b IS DISTINCT FROM s.a AND s.b IS NOT NULL
        UNION ALL SELECT q.category_id, 0, count(*)::int, (count(*) FILTER (WHERE an.is_correct))::int
          FROM (SELECT q_index, category_id FROM public.match_questions WHERE match_id = s.id AND category_id IS NOT NULL OFFSET 0) q
          JOIN (SELECT q_index, is_correct FROM public.match_answers WHERE match_id = s.id AND user_id = s.user_id OFFSET 0) an USING (q_index) GROUP BY 1
      ) x GROUP BY 1, 2, 3
  )
  SELECT p.user_id::text AS who, coalesce(l.code, 'other') AS market, p.key::text AS key, p.plays, p.picked, p.answered, p.correct FROM person p LEFT JOIN land l ON l.country = upper(p.country)`);

/** Which pack a match was played with. Players choose it themselves, so it is only counted. */
const packBatch = (pack: Part, from: Part, ids: string[]) => read((tx) => tx<PersonRow[]>`
  WITH ${lands()}, packs AS MATERIALIZED (SELECT m.id, ${pack} AS key FROM ${from} WHERE m.id = ANY(${ids}::uuid[])),
  person AS (
    SELECT p.user_id, u.country, k.key, count(*)::int AS plays
      FROM packs k JOIN public.match_players p ON p.match_id = k.id JOIN public.users u ON u.id = p.user_id AND ${realPerson()}
     WHERE k.key <> '' GROUP BY 1, 2, 3
  )
  SELECT p.user_id::text AS who, coalesce(l.code, 'other') AS market, p.key, p.plays, p.plays AS picked, 0 AS answered, 0 AS correct FROM person p LEFT JOIN land l ON l.country = upper(p.country)`);
const gridBatch = (ids: string[]) => packBatch(sql`g.theme`, sql`public.matches m JOIN public.football_grid_matches g ON g.match_id = m.id`, ids);
const auctionBatch = (ids: string[]) => packBatch(sql`m.state_payload #>> '{category,slug}'`, sql`public.matches m`, ids);

async function countDay(day: string, restMs: number): Promise<CountedRow[]> {
  const rest = () => new Promise<void>((resolve) => { setTimeout(resolve, restMs); });
  const rows: CountedRow[] = [];
  for (const one of [wholeGames, dailyChallenges, freeKicks]) {
    for (const r of await one(day)) rows.push(r);
    await rest();
  }
  const matches = await read((tx) => tx<Array<{ id: string; kind: string }>>`
    SELECT m.id::text AS id, CASE WHEN m.mode::text = 'auction' THEN 'auction' ELSE m.game_variant::text END AS kind FROM public.matches m WHERE NOT m.is_dev AND ${inDay(sql`m.started_at`, day)}`);
  const rooms = await read((tx) => tx<Array<{ id: string }>>`SELECT m.id::text AS id FROM public.room_matches m WHERE m.game = 'zone_match' AND ${inDay(sql`m.started_at`, day)}`);
  const idsOf = (...kinds: string[]) => matches.filter((m) => kinds.includes(m.kind)).map((m) => m.id);
  const parts = [
    { game: 'zone-match', ids: rooms.map((m) => m.id), size: BATCH.kickOff, batch: kickOffBatch },
    { game: QUIZ, ids: idsOf('ranked_sim', 'friendly_possession', 'friendly_party_quiz'), size: BATCH.quiz, batch: quizBatch },
    { game: 'football-grid', ids: idsOf('football_grid'), size: BATCH.grid, batch: gridBatch },
    { game: 'auction', ids: idsOf('auction'), size: BATCH.auction, batch: auctionBatch },
  ];
  for (const { game, ids, size, batch } of parts) {
    const people: PersonRow[] = [];
    for (const some of chunks(ids, size)) {
      for (const r of await batch(some)) people.push(r);
      await rest();
    }
    for (const r of together(game, people)) rows.push(r);
  }
  return rows;
}

/** The newest day not counted yet, taken for this server: nobody else counts while a claim is fresh. */
async function claim(now: Date): Promise<string | null> {
  const { day: today, hour } = georgia(now);
  return withStatementTimeout(async (t) => {
    const tx = t as unknown as Db;
    const [lock] = await tx<Array<{ ok: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtext('harness.country_plays')) AS ok`;
    if (!lock!.ok) return null;
    const [state] = await tx<Array<{ untried: boolean; busy: boolean }>>`
      SELECT NOT EXISTS (SELECT 1 FROM harness.country_plays_days) AS untried,
             EXISTS (SELECT 1 FROM harness.country_plays_days WHERE counted_at IS NULL AND claimed_at > ${now}::timestamptz - interval '15 minutes') AS busy`;
    if (state!.busy || !mayCount(hour, state!.untried)) return null;
    const [next] = await tx<Array<{ day: string }>>`
      INSERT INTO harness.country_plays_days AS had (day, claimed_at, tries)
      SELECT r.day, ${now}::timestamptz, 1 FROM audience.refresh_state r
       WHERE r.complete AND r.day BETWEEN ${today}::date - ${COUNT_DAYS}::int AND ${today}::date - 1
         AND NOT EXISTS (
           SELECT 1 FROM harness.country_plays_days d WHERE d.day = r.day
              AND (d.counted_at IS NOT NULL OR (d.tries >= ${TRIES} AND (d.claimed_at AT TIME ZONE 'Asia/Tbilisi')::date = ${today}::date)))
       ORDER BY r.day DESC LIMIT 1
      ON CONFLICT (day) DO UPDATE SET claimed_at = excluded.claimed_at,
        tries = CASE WHEN (had.claimed_at AT TIME ZONE 'Asia/Tbilisi')::date = ${today}::date THEN had.tries + 1 ELSE 1 END
      RETURNING day::text AS day`;
    return next?.day ?? null;
  }, READ_MS);
}

async function store(day: string, rows: CountedRow[]): Promise<void> {
  await withStatementTimeout(async (t) => {
    const tx = t as unknown as Db;
    await tx`DELETE FROM harness.country_plays WHERE day = ${day}::date`;
    await tx`
      INSERT INTO harness.country_plays (day, market, game, key, people, plays, offered, picked, banned, answered, correct)
      SELECT ${day}::date, r.* FROM jsonb_to_recordset(${tx.json(rows as never)}) AS r(market text, game text, key text, people int, plays int, offered int, picked int, banned int, answered int, correct int)`;
    await tx`DELETE FROM harness.country_people WHERE last_day < (SELECT max(day) FROM harness.country_plays_days) - ${COUNT_DAYS - 1}::int`;
    await tx`UPDATE harness.country_plays_days SET counted_at = now() WHERE day = ${day}::date`;
  }, READ_MS);
}

export const countryCount = {
  /** Counts the newest day still missing, one per call. Returns that day, or null when there is nothing to do now. */
  async runDue(now: Date = new Date(), restMs: number = REST_MS): Promise<string | null> {
    const day = await claim(now);
    if (!day) return null;
    const started = Date.now();
    try {
      const rows = await countDay(day, restMs);
      await store(day, rows);
      logger.info({ day, rows: rows.length, ms: Date.now() - started }, 'Plays per country counted');
      return day;
    } catch (err) {
      logger.warn({ err, day }, 'Plays per country not counted');
      // Free for the next try; when it was tried stays, so that two in a day are enough.
      await sql`UPDATE harness.country_plays_days SET claimed_at = ${now}::timestamptz - interval '15 minutes' WHERE day = ${day}::date AND counted_at IS NULL`.catch(() => undefined);
      return null;
    }
  },
};

let timer: NodeJS.Timeout | undefined;
let running = false;

async function tick(): Promise<void> {
  if (running) return;
  running = true;
  try {
    await countryCount.runDue();
  } catch (err) {
    logger.warn({ err }, 'Plays per country: nothing counted this time');
  } finally {
    running = false;
  }
}

/** Production only: staging has no real players to count. */
export function startCountryPlaysLoop(): void {
  if (timer || config.NODE_ENV !== 'prod') return;
  timer = setInterval(() => void tick(), TICK_MS);
  timer.unref();
}

export function stopCountryPlaysLoop(): void {
  if (timer) clearInterval(timer);
  timer = undefined;
}
