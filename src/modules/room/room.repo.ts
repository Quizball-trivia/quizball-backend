import { hasShowDrafts, showPacksSql } from '../practice-questions/practice-questions.js';
import { sql, type TransactionSql } from '../../db/index.js';
import { partnerBegin } from '../partners/partner-analytics.js';
import { parseStoredAvatarCustomization, type AvatarCustomization } from '../users/avatar-customization.js';
import { CAREER_CLUBS, isOnlineOnlyRoomGame, LIVE_ROOM_STATUSES, QUESTION_ROOM_GAMES, type RoomGameId, type RoomLocale, type RoomResult, type RoomStatus } from './room.types.js';

type Q = TransactionSql | typeof sql;
const exec = (q?: Q) => (q ?? sql) as typeof sql;

export interface RoomMatchRow {
  id: string;
  game: RoomGameId;
  engine_version: number;
  lobby_id: string | null;
  status: RoomStatus;
  state: unknown;
  state_version: number;
  phase_token: number;
  phase_deadline_at: Date | null;
  result: RoomResult | null;
  /** The database clock when the row was locked (read after the lock wait). */
  now: Date;
  /** This process's `performance.now()` just before that clock was read (locked rows only). */
  clockAskedAt?: number;
  /** The match still has its content row (a replica keeps live content in memory and must notice when the row is gone). */
  has_content: boolean;
  /** Set when a partner's queue started the match (`freecroco-production`); null on every Quizball match. */
  partner_pool: string | null;
}

export interface RoomSeatRow {
  user_id: string;
  slot: number;
  seat: number | null;
  admitted: boolean;
  is_guest: boolean;
  locale: RoomLocale;
  ready_at: Date | null;
  connected: boolean;
  absent_since: Date | null;
  absence_deadline_at: Date | null;
  absence_used_ms: number;
  /** How many times it has dropped out of the running match. */
  absences: number;
  presence_gen: number;
  active: boolean;
  left_at: Date | null;
  place: number | null;
  points: number | null;
  nickname: string | null;
  avatar_url: string | null;
  avatar_customization: AvatarCustomization | null;
  /** The ready mark's time has come (database clock at this read). A mark set ahead (a queue table's computer seat) is not ready until then. */
  ready_now?: boolean;
  /** A server-driven bot seat (users.is_ai): never charged for paid moves. */
  is_ai?: boolean;
}

export interface PresenceFence { matchId: string; gen: number }

/** `seen_at`: when these players last met the item (null when none of them has, or without history). */
export interface RoomPoolItem { item_id: string; difficulty: string; payload: unknown; seen_at?: Date | null }

const MATCH_COLUMNS = `id, game, engine_version, lobby_id, status, state, state_version, phase_token, phase_deadline_at, result, partner_pool, clock_timestamp() AS now,
  EXISTS (SELECT 1 FROM room_match_content c WHERE c.match_id = room_matches.id) AS has_content`;

/**
 * Where a game's content is picked from, in room_pool's shape. The online-only (duel) games keep theirs in duel_pool;
 * Countdown and Career Path play the published questions themselves, under the rules the daily challenges use: public
 * only (never the Weekend League's private ones), rated content, and no market-only or featured category.
 */
function poolOf(game: RoomGameId) {
  const type = QUESTION_ROOM_GAMES[game];
  if (type) {
    return sql`(
      SELECT ${game}::text AS game, q.id::text AS item_id, q.difficulty::text AS difficulty, qp.payload, true AS enabled, '{}'::text[] AS tags
      FROM questions q JOIN question_payloads qp ON qp.question_id = q.id JOIN categories c ON c.id = q.category_id
      WHERE q.type = ${type} AND q.status = 'published' AND q.visibility = 'public' AND q.ranked_eligible = true
        AND c.is_active = true AND c.market_only = false
        AND NOT EXISTS (SELECT 1 FROM featured_categories fc WHERE fc.category_id = c.id)
    )`;
  }
  return isOnlineOnlyRoomGame(game) ? sql`(SELECT game, item_id, difficulty, payload, enabled, CASE WHEN day_part IS NULL THEN '{}'::text[] ELSE ARRAY['day:' || day_part] END AS tags FROM duel_pool)` : sql`room_pool`;
}

/**
 * What keeps a question of the bank out of every ranked game, whoever asks it (aliases: q questions, qp its payload):
 * only published, public, rated single-answer questions; never the quarter of the bank the practice games send to
 * browsers with their answers (md5 first digit 0–3, see practice-questions), the Weekend League's questions, a question
 * a show holds (by id, or by its prompt in any language), or one with a picture. `held` goes into the query's WITH.
 * `kickOff`: also the hidden questions of a country's own Kick Off topic (harness.local_topics), which no other game may have.
 */
export function rankedBankSql(showDrafts: boolean, kickOff = false) {
  // Everything but what the shows and the league hold (content-checks heldElsewhere tells that for many at once).
  const free = sql`q.visibility = 'public' AND q.ranked_eligible = true`;
  const open = sql`q.type = 'mcq_single' AND q.status = 'published'
      AND ${kickOff ? sql`(${free} OR q.visibility = 'local' AND q.category_id IN (SELECT t.category_id FROM harness.local_topics t WHERE t.state IN ('filling', 'open')))` : free}
      AND NOT (qp.payload ? 'image')
      AND left(md5(q.id::text), 1) NOT IN ('0', '1', '2', '3')`;
  return {
    open,
    held: sql`packs AS (${showPacksSql(showDrafts)}),
    show_questions AS (
      SELECT DISTINCT held.value #>> '{}' AS id FROM packs, jsonb_path_query(packs.doc, '$.**.source_question_id') AS held(value)
      -- A show's question list keeps the bank id of a four-option question as source_id.
      UNION SELECT held.value #>> '{}' FROM packs, jsonb_path_query(packs.doc, '$.**.source_id') AS held(value)
    ),
    show_prompts AS (
      -- Stored packs and the league's questions as it dealt them, compared as zone_prompt_key compares (content-checks heldElsewhere).
      SELECT DISTINCT lower(btrim(regexp_replace(normalize(coalesce(held.value #>> '{}', ''), NFC), '[[:space:]]+', ' ', 'g'))) AS text
      FROM (SELECT doc FROM packs UNION ALL SELECT payload FROM wl_questions) d, jsonb_path_query(d.doc, 'strict $.**.prompt.*') AS held(value)
      WHERE jsonb_typeof(held.value) = 'string'
    )`,
    allowed: sql`${open}
      AND NOT EXISTS (SELECT 1 FROM wl_questions w WHERE w.source_question_id = q.id)
      AND NOT EXISTS (SELECT 1 FROM show_questions s WHERE s.id = q.id::text)
      AND NOT EXISTS (
        SELECT 1 FROM jsonb_each_text(CASE WHEN jsonb_typeof(q.prompt) = 'object' THEN q.prompt ELSE '{}'::jsonb END) AS p(locale, text)
        JOIN show_prompts sp ON sp.text = lower(btrim(regexp_replace(normalize(coalesce(p.text, ''), NFC), '[[:space:]]+', ' ', 'g')))
      )`,
  };
}

/**
 * Questions looked at beyond the wanted ones, per difficulty: replaces those with a picture or held by a show or the
 * league. A difficulty still short is drawn again with the next number; null reads all of it.
 */
const BANK_SPARES = [40, 400, null] as const;

/**
 * The published single-answer questions a room game may ask (Football Treble's cards), with the bank's prompt added to
 * the payload: those rankedBankSql allows, and none of the dailies', campaign, market-only and featured categories.
 * Unseen first, as pickPool. Reading every question's payload and wording takes 10 s and more, so the draw is by id and
 * only the drawn ones are read and checked; a difficulty that comes up short is drawn again, wider.
 */
async function pickBank(game: RoomGameId, userIds: string[], wanted: Record<string, number>): Promise<RoomPoolItem[]> {
  const packs = showPacksSql(await hasShowDrafts());
  const draw = (part: Record<string, number>, spare: number | null) => sql<RoomPoolItem[]>`
    WITH ${recentItemsSql(game, userIds)}, wanted AS (
      SELECT * FROM unnest(${Object.keys(part)}::text[], ${Object.values(part)}::int[]) AS w(difficulty, n)
    ), ranked AS (
      SELECT q.id, q.difficulty::text AS difficulty, rc.seen_at,
             row_number() OVER (PARTITION BY q.difficulty ORDER BY rc.seen_at NULLS FIRST, random()) AS rn
      FROM questions q JOIN categories c ON c.id = q.category_id LEFT JOIN recent rc ON rc.item_id = q.id::text
      -- (A prompt not kept as an object could not be compared with the held ones.)
      WHERE q.type = 'mcq_single' AND q.status = 'published' AND q.visibility = 'public' AND q.ranked_eligible = true
        AND q.difficulty::text IN (SELECT difficulty FROM wanted) AND jsonb_typeof(q.prompt) = 'object'
        AND left(md5(q.id::text), 1) NOT IN ('0', '1', '2', '3')
        AND c.is_active AND NOT c.market_only AND NOT c.campaign_only AND c.slug NOT LIKE 'daily-challenges%'
        AND NOT EXISTS (SELECT 1 FROM featured_categories fc WHERE fc.category_id = c.id)
    ), drawn AS MATERIALIZED (
      SELECT r.*, w.n, q.prompt, qp.payload, ARRAY(SELECT md5(k) FROM unnest(zone_prompt_keys(q.prompt)) AS k) AS keys
      FROM ranked r JOIN wanted w ON w.difficulty = r.difficulty AND (${spare}::int IS NULL OR r.rn <= w.n + ${spare}::int)
      JOIN questions q ON q.id = r.id JOIN question_payloads qp ON qp.question_id = r.id
      WHERE NOT (qp.payload ? 'image')
    ), packs AS MATERIALIZED (${packs}),
    held_ids AS MATERIALIZED (
      SELECT held.value #>> '{}' AS id FROM packs, jsonb_path_query(packs.doc, '$.**.source_question_id') AS held(value)
      UNION SELECT held.value #>> '{}' FROM packs, jsonb_path_query(packs.doc, '$.**.source_id') AS held(value)
    ), held_keys AS MATERIALIZED (
      -- Only the keys drawn above ("IS TRUE" makes it one hash lookup): every drawn question reads this list whole.
      SELECT k FROM packs, unnest(wl_prompt_keys(packs.doc)) AS k
      WHERE (k IN (SELECT x.k FROM drawn d, unnest(d.keys) AS x(k))) IS TRUE
      -- The index wl_questions_prompt_keys_idx is on this very expression.
      UNION SELECT k FROM wl_questions w, unnest(wl_prompt_keys(w.payload)) AS k
      WHERE wl_prompt_keys(w.payload) && (SELECT array_agg(DISTINCT x.k) FROM drawn d, unnest(d.keys) AS x(k))
    ), fit AS (
      SELECT d.*, row_number() OVER (PARTITION BY d.difficulty ORDER BY d.rn) AS place FROM drawn d
      WHERE NOT EXISTS (SELECT 1 FROM wl_questions w WHERE w.source_question_id = d.id)
        AND NOT EXISTS (SELECT 1 FROM held_ids h WHERE h.id = d.id::text)
        AND NOT EXISTS (SELECT 1 FROM unnest(d.keys) AS x(k) JOIN held_keys h ON h.k = x.k)
    )
    SELECT f.id::text AS item_id, f.difficulty, f.seen_at, f.payload || jsonb_build_object('prompt', f.prompt) AS payload
    FROM fit f WHERE f.place <= f.n ORDER BY f.difficulty, f.place`;
  const done: RoomPoolItem[] = [];
  let left = wanted;
  for (const spare of BANK_SPARES) {
    const rows = await draw(left, spare);
    const short = Object.fromEntries(Object.entries(left).filter(([difficulty, n]) => rows.filter((r) => r.difficulty === difficulty).length < n));
    done.push(...rows.filter((r) => spare === null || !(r.difficulty in short)));
    left = short;
    if (Object.keys(left).length === 0) break;
  }
  return done;
}

/**
 * CTEs `recent_matches, recent`: when these players last met each item, over each player's own last 40 matches of the game.
 * `careers`: a copy met counts as the row dealt for that footballer (needs pickPool's CTE of that name before it).
 */
const recentItemsSql = (game: RoomGameId, userIds: string[], careers = false) => sql`recent_matches AS (
        -- Per player (a group playing together shares them; a seat-row LIMIT would cover only 40 / group-size matches).
        SELECT DISTINCT r.match_id FROM unnest(${userIds}::uuid[]) AS u(user_id)
        CROSS JOIN LATERAL (
          SELECT s.match_id FROM room_seats s JOIN room_matches m ON m.id = s.match_id
          WHERE s.user_id = u.user_id AND m.game = ${game}
          ORDER BY m.created_at DESC LIMIT 40
        ) r
      ), recent AS (
        SELECT ${careers ? sql`COALESCE(k.dealt_id, i.item_id)` : sql`i.item_id`} AS item_id, max(m.created_at) AS seen_at
        FROM room_match_content c JOIN room_matches m ON m.id = c.match_id CROSS JOIN LATERAL unnest(c.item_ids) AS i(item_id)
        ${careers ? sql`LEFT JOIN careers k ON k.item_id = i.item_id` : sql``}
        WHERE c.match_id IN (SELECT match_id FROM recent_matches)
        GROUP BY 1
      )`;

export const roomRepo = {
  withTx<T>(fn: (tx: TransactionSql) => Promise<T>): Promise<T> {
    // (Also sends the partner analytics recorded on the transaction, once it has committed.)
    return partnerBegin(fn);
  },

  /**
   * `wanted` items per difficulty (of one tag, when given), preferring items none of the players met in their last 40
   * room matches of the game, then the ones met longest ago (a player who has seen the whole pool never gets the last
   * match's items back first).
   * `pastDays`: also items of daily games played long ago (tag "day:…"). Anybody can open such a day with its answers, so
   * they are for friends only, never for a match that counts.
   * `market`: the one everybody in the match is from, when it is known.
   */
  async pickPool(game: RoomGameId, userIds: string[], wanted: Record<string, number>, tag: string | null = null, audience: string[] | null = null, categories: string[] | null = null, source: 'pool' | 'questions' = 'pool', pastDays = false, market: string | null = null): Promise<RoomPoolItem[]> {
    if (source === 'questions') return pickBank(game, userIds, wanted);
    const difficulties = Object.keys(wanted);
    const counts = difficulties.map((d) => wanted[d]);
    const pool = poolOf(game);
    // The bank keeps several copies of many careers (one per category), some with a club or the name spelled another way.
    // A player meets a footballer, not a row: one row of his is dealt (an easy one, if any), and a copy met counts as him.
    // Roads the screen cannot show are left out here: always unseen, they would take the first places of whoever has
    // played a lot.
    const careers = game === 'career_path';
    return sql<RoomPoolItem[]>`
      WITH ${careers ? sql`careers AS MATERIALIZED (
        SELECT item_id, first_value(item_id) OVER (PARTITION BY man ORDER BY difficulty = 'easy' DESC, item_id) AS dealt_id
        -- One man: the rows of one name, those of the same road, and the rows of their names again.
        FROM (SELECT *, min(road_man) OVER (PARTITION BY name) AS man
          FROM (SELECT *, min(name_road) OVER (PARTITION BY road) AS road_man
            FROM (SELECT *, min(road) OVER (PARTITION BY name) AS name_road
              FROM (
                SELECT p.item_id, p.difficulty, lower(en.clubs::text) AS road,
                       COALESCE(NULLIF(lower(btrim(p.payload->'display_answer'->>'en')), ''), p.item_id) AS name
                FROM ${pool} p CROSS JOIN LATERAL (SELECT jsonb_path_query_array(p.payload, '$.clubs[*].en') AS clubs) en
                WHERE jsonb_array_length(en.clubs) >= ${CAREER_CLUBS.min}
                  -- The whole list, as the game counts it: a club may have no English. (size() is 1 for what is no list.)
                  AND jsonb_path_query_first(p.payload, '$.clubs.size()')::int <= ${CAREER_CLUBS.max}
              ) a
            ) b
          ) c
        ) d
      ), ` : sql``}${recentItemsSql(game, userIds, careers)}, wanted AS (
        SELECT * FROM unnest(${difficulties}::text[], ${counts}::int[]) AS w(difficulty, n)
      ), ranked AS (
        -- Ids only: the payloads (about 1 KB each) are fetched for the picked rows, not sorted with the whole pool.
        SELECT p.item_id, p.difficulty, rc.seen_at,
               -- With categories, the counts hold per category (a chosen category gets its own share).
               row_number() OVER (
                 PARTITION BY p.difficulty, CASE WHEN ${categories}::text[] IS NULL THEN '' ELSE p.payload->'category'->>'id' END
                 ORDER BY rc.seen_at NULLS FIRST, random()
               ) AS rn
        FROM ${pool} p LEFT JOIN recent rc ON rc.item_id = p.item_id
        WHERE p.game = ${game} AND p.enabled AND p.difficulty IN (SELECT difficulty FROM wanted)
          AND (${tag}::text IS NULL OR p.tags @> ARRAY[${tag}]::text[])
          AND (${pastDays} OR NOT EXISTS (SELECT 1 FROM unnest(p.tags) AS d(t) WHERE d.t LIKE 'day:%'))
          AND (${categories}::text[] IS NULL OR p.payload->'category'->>'id' = ANY(${categories}::text[]))
          -- Asked here, with the questions themselves: whatever a server remembers of the categories, one that only one country sees goes
          -- to nobody else. Read once for the statement, and no read of its own.
          ${game === 'zone_match' ? sql`AND (p.payload->'category'->>'id' = ANY(ARRAY(SELECT c.id::text FROM categories c WHERE c.market_only AND NOT coalesce(c.is_active AND c.market = ${market}::text, false)))) IS NOT TRUE` : sql``}
          -- For everyone (aud:all, or no audience tag at all), or for every audience in the room.
          AND (${audience}::text[] IS NULL OR 'aud:all' = ANY(p.tags) OR p.tags @> ${audience}::text[]
               OR NOT EXISTS (SELECT 1 FROM unnest(p.tags) AS a(t) WHERE a.t LIKE 'aud:%'))
          ${careers ? sql`AND p.item_id IN (SELECT dealt_id FROM careers)` : sql``}
      )
      SELECT r.item_id, r.difficulty, r.seen_at, p.payload FROM ranked r JOIN wanted w ON w.difficulty = r.difficulty
      JOIN ${pool} p ON p.game = ${game} AND p.item_id = r.item_id
      WHERE r.rn <= w.n
      -- Unseen first within each difficulty: a game that draws spares takes them in this order.
      ORDER BY r.difficulty, r.rn
    `;
  },

  /**
   * The room this start came from, re-checked under lock: exactly these members, all ready, still waiting, still a
   * room-game room of this game. Flips it active; false when anything changed since the host pressed start.
   */
  async claimLobby(tx: TransactionSql, lobbyId: string, game: RoomGameId, userIds: string[], options: unknown = null): Promise<boolean> {
    const q = exec(tx);
    const members = await q<Array<{ user_id: string; is_ready: boolean }>>`
      SELECT user_id, is_ready FROM lobby_members WHERE lobby_id = ${lobbyId} ORDER BY user_id FOR UPDATE
    `;
    const expected = [...userIds].sort();
    if (members.length !== expected.length || members.some((m, i) => !m.is_ready || m.user_id !== expected[i])) return false;
    const activated = await q<Array<{ id: string }>>`
      UPDATE lobbies SET status = 'active', updated_at = now()
      WHERE id = ${lobbyId} AND status = 'waiting' AND game_mode = 'room_game' AND room_game = ${game}
        AND room_options IS NOT DISTINCT FROM ${options === null || options === undefined ? null : q.json(options as never)}::jsonb
      RETURNING id
    `;
    return activated.length === 1;
  },

  async insertMatch(
    tx: TransactionSql,
    data: {
      game: RoomGameId; engineVersion: number; readyMs: number; itemIds: string[]; content: unknown; seats: Array<{ userId: string; isGuest: boolean }>;
      /** Null: a ranked queue table (no lobby behind it; `origin` says where it came from). */
      lobbyId: string | null;
      /** The match id when the caller needs it before the insert (a queue table's bot reservation names it). */
      id?: string;
      /** 'queue': started by a matchmaking queue (kept on the match: its synthetic lobby is purged after 30 days). */
      origin?: 'queue' | null;
      /** The partner whose queue started it: its players' plays are settled when it ends. */
      partnerPool?: string | null;
    },
  ): Promise<{ id: string; phase_token: number; phase_deadline_at: Date }> {
    const q = exec(tx);
    // The column is written only when there is an origin: a room start never depends on it.
    const [match] = data.origin
      ? await q<Array<{ id: string; phase_token: number; phase_deadline_at: Date }>>`
          INSERT INTO room_matches (id, game, engine_version, lobby_id, status, phase_token, phase_deadline_at, origin)
          VALUES (COALESCE(${data.id ?? null}::uuid, gen_random_uuid()), ${data.game}, ${data.engineVersion}, ${data.lobbyId}, 'ready', 1, clock_timestamp() + make_interval(secs => ${data.readyMs / 1000}), ${data.origin})
          RETURNING id, phase_token, phase_deadline_at
        `
      : await q<Array<{ id: string; phase_token: number; phase_deadline_at: Date }>>`
          INSERT INTO room_matches (game, engine_version, lobby_id, status, phase_token, phase_deadline_at)
          VALUES (${data.game}, ${data.engineVersion}, ${data.lobbyId}, 'ready', 1, clock_timestamp() + make_interval(secs => ${data.readyMs / 1000}))
          RETURNING id, phase_token, phase_deadline_at
        `;
    if (data.partnerPool) await q`UPDATE room_matches SET partner_pool = ${data.partnerPool} WHERE id = ${match.id}`;
    await q`INSERT INTO room_match_content (match_id, item_ids, content) VALUES (${match.id}, ${data.itemIds}, ${q.json(data.content as never)})`;
    const seats = data.seats.map((player, slot) => ({ match_id: match.id, user_id: player.userId, slot, is_guest: player.isGuest }));
    await q`INSERT INTO room_seats ${q(seats, 'match_id', 'user_id', 'slot', 'is_guest')}`;
    return match;
  },

  /** Locks the match, then reads the database clock in a second statement (after the lock wait). */
  async lockMatch(tx: TransactionSql, id: string): Promise<RoomMatchRow | null> {
    const q = exec(tx);
    const [row] = await q<RoomMatchRow[]>`SELECT ${q.unsafe(MATCH_COLUMNS)} FROM room_matches WHERE id = ${id} FOR UPDATE`;
    if (!row) return null;
    const clockAskedAt = performance.now();
    const [clock] = await q<Array<{ now: Date }>>`SELECT clock_timestamp() AS now`;
    return { ...row, now: clock.now, clockAskedAt };
  },

  async getMatch(id: string): Promise<RoomMatchRow | null> {
    const [row] = await sql<RoomMatchRow[]>`SELECT ${sql.unsafe(MATCH_COLUMNS)} FROM room_matches WHERE id = ${id}`;
    return row ?? null;
  },

  /** A match with its content, for a player who was admitted to it (live or ended); null for anyone else. */
  async seatedMatch(id: string, userId: string): Promise<{ game: RoomGameId; engine_version: number; state: unknown; content: unknown } | null> {
    const [row] = await sql<Array<{ game: RoomGameId; engine_version: number; state: unknown; content: unknown }>>`
      SELECT m.game, m.engine_version, m.state, c.content
      FROM room_seats s JOIN room_matches m ON m.id = s.match_id JOIN room_match_content c ON c.match_id = m.id
      WHERE s.match_id = ${id} AND s.user_id = ${userId} AND s.admitted
    `;
    return row ?? null;
  },

  async getContent(q: Q | undefined, id: string): Promise<unknown | null> {
    const [row] = await exec(q)<Array<{ content: unknown }>>`SELECT content FROM room_match_content WHERE match_id = ${id}`;
    return row?.content ?? null;
  },

  async seats(q: Q | undefined, id: string): Promise<RoomSeatRow[]> {
    const rows = await exec(q)<Array<Omit<RoomSeatRow, 'avatar_customization'> & { avatar_customization: unknown }>>`
      SELECT s.user_id, s.slot, s.seat, s.admitted, s.is_guest, s.locale, s.ready_at, s.connected, s.absent_since,
             s.absence_deadline_at, s.absence_used_ms, s.absences, s.presence_gen, s.active, s.left_at, s.place, s.points,
             u.nickname, u.avatar_url, u.avatar_customization, u.is_ai,
             (s.ready_at IS NOT NULL AND s.ready_at <= clock_timestamp()) AS ready_now
      FROM room_seats s JOIN users u ON u.id = s.user_id
      WHERE s.match_id = ${id} ORDER BY s.slot
    `;
    return rows.map((r) => ({ ...r, avatar_customization: parseStoredAvatarCustomization(r.avatar_customization) }));
  },

  /** The room's host now (a plain read: the host can change at any time, the start takes it as of the gate). */
  async lobbyHost(tx: TransactionSql, lobbyId: string | null): Promise<string | null> {
    if (!lobbyId) return null;
    const [row] = await exec(tx)<Array<{ host_user_id: string }>>`SELECT host_user_id FROM lobbies WHERE id = ${lobbyId}`;
    return row?.host_user_id ?? null;
  },

  /** The seats' languages as of now, row-locked: a language change waits for the start, or the start sees it. */
  async lockSeatLocales(tx: TransactionSql, id: string): Promise<Map<string, RoomLocale>> {
    const rows = await exec(tx)<Array<{ user_id: string; locale: RoomLocale }>>`
      SELECT user_id, locale FROM room_seats WHERE match_id = ${id} ORDER BY slot FOR UPDATE
    `;
    return new Map(rows.map((r) => [r.user_id, r.locale]));
  },

  async markReady(tx: TransactionSql, id: string, userId: string, locale: RoomLocale): Promise<void> {
    await exec(tx)`UPDATE room_seats SET ready_at = COALESCE(ready_at, clock_timestamp()), locale = ${locale} WHERE match_id = ${id} AND user_id = ${userId}`;
  },

  async setLocale(id: string, userId: string, locale: RoomLocale): Promise<void> {
    await sql`UPDATE room_seats SET locale = ${locale} WHERE match_id = ${id} AND user_id = ${userId} AND locale <> ${locale}`;
  },

  /** The ready gate closed: ready seats get their engine index (dense, join order); the rest leave the match. */
  async admit(tx: TransactionSql, id: string, admitted: Array<{ userId: string; seat: number }>): Promise<void> {
    const q = exec(tx);
    await q`
      UPDATE room_seats s SET seat = a.seat, admitted = true
      FROM unnest(${admitted.map((a) => a.userId)}::uuid[], ${admitted.map((a) => a.seat)}::smallint[]) AS a(user_id, seat)
      WHERE s.match_id = ${id} AND s.user_id = a.user_id
    `;
    await q`UPDATE room_seats SET active = false WHERE match_id = ${id} AND NOT admitted`;
  },

  /**
   * Out of the match for good; `voluntary` = the player left (kept so their screen says so, not "left out"). Its time to
   * come back is cleared: a server of an earlier build, still draining, would run it out again and forfeit a decided match.
   */
  async deactivate(tx: TransactionSql, id: string, userId: string, voluntary = false): Promise<void> {
    await exec(tx)`
      UPDATE room_seats SET active = false, ready_at = CASE WHEN admitted THEN ready_at END, absence_deadline_at = NULL,
        left_at = CASE WHEN ${voluntary} THEN clock_timestamp() ELSE left_at END
      WHERE match_id = ${id} AND user_id = ${userId}
    `;
  },

  /** A live match of this user's room in which the user no longer plays (left it, withdrawn, or left out at the gate). */
  async sittingOutMatchForUser(userId: string): Promise<{ id: string; game: RoomGameId; engine_version: number; lobby_id: string | null; left: boolean } | null> {
    const [row] = await sql<Array<{ id: string; game: RoomGameId; engine_version: number; lobby_id: string | null; left: boolean }>>`
      SELECT m.id, m.game, m.engine_version, m.lobby_id, s.left_at IS NOT NULL AS left FROM room_seats s JOIN room_matches m ON m.id = s.match_id
      WHERE s.user_id = ${userId} AND NOT s.active AND m.status IN ('ready', 'active')
        AND EXISTS (SELECT 1 FROM lobby_members lm WHERE lm.lobby_id = m.lobby_id AND lm.user_id = ${userId})
      ORDER BY m.created_at DESC LIMIT 1
    `;
    return row ?? null;
  },

  async findCommand(tx: TransactionSql, id: string, userId: string, commandId: string): Promise<{ payload_hash: string; result: unknown } | null> {
    const [row] = await exec(tx)<Array<{ payload_hash: string; result: unknown }>>`
      SELECT payload_hash, result FROM room_commands WHERE match_id = ${id} AND user_id = ${userId} AND command_id = ${commandId}
    `;
    return row ?? null;
  },

  async insertCommand(tx: TransactionSql, id: string, userId: string, commandId: string, hash: string, result: unknown): Promise<void> {
    const q = exec(tx);
    await q`INSERT INTO room_commands (match_id, user_id, command_id, payload_hash, result) VALUES (${id}, ${userId}, ${commandId}, ${hash}, ${q.json(result as never)})`;
  },

  /** Persists the state; a new deadline also bumps the phase token (older timers go stale). */
  async saveState(
    tx: TransactionSql,
    id: string,
    data: { status: 'active'; state: unknown; deadlineAt: Date; started?: boolean },
  ): Promise<{ phase_token: number; phase_deadline_at: Date }> {
    const q = exec(tx);
    const [row] = await q<Array<{ phase_token: number; phase_deadline_at: Date }>>`
      UPDATE room_matches SET
        status = ${data.status},
        state = ${q.json(data.state as never)},
        state_version = state_version + 1,
        phase_token = CASE WHEN phase_deadline_at IS DISTINCT FROM ${data.deadlineAt}::timestamptz THEN phase_token + 1 ELSE phase_token END,
        phase_deadline_at = ${data.deadlineAt}::timestamptz,
        started_at = CASE WHEN ${data.started ?? false} THEN clock_timestamp() ELSE started_at END
      WHERE id = ${id}
      RETURNING phase_token, phase_deadline_at
    `;
    return row;
  },

  /** Ends the match in the caller's transaction: result, seat places, no live seat left, the room back to waiting. */
  async finish(tx: TransactionSql, row: Pick<RoomMatchRow, 'id' | 'lobby_id'>, data: { status: 'completed' | 'cancelled'; state: unknown; result: RoomResult }): Promise<void> {
    const q = exec(tx);
    await q`
      UPDATE room_matches SET status = ${data.status}, state = ${q.json((data.state ?? null) as never)}, state_version = state_version + 1,
        phase_token = phase_token + 1, phase_deadline_at = NULL, result = ${q.json(data.result as never)}, ended_at = clock_timestamp()
      WHERE id = ${row.id}
    `;
    // Include seats excluded at the gate and cancelled matches (empty standings): every seat is released atomically.
    await q`
      WITH standings AS (
        SELECT * FROM unnest(
          ${data.result.standings.map((s) => s.userId)}::uuid[],
          ${data.result.standings.map((s) => s.place)}::smallint[],
          ${data.result.standings.map((s) => s.points)}::int[]
        ) AS r(user_id, place, points)
      )
      UPDATE room_seats s SET active = false, place = COALESCE(r.place, s.place), points = COALESCE(r.points, s.points)
      FROM room_seats roster LEFT JOIN standings r ON r.user_id = roster.user_id
      WHERE roster.match_id = ${row.id} AND s.match_id = roster.match_id AND s.user_id = roster.user_id
    `;
    if (row.lobby_id) {
      // A friendly lobby reopens for the friend room; a ranked-mode one is the queue's synthetic anchor and closes.
      await q`
        UPDATE lobbies SET status = CASE WHEN mode = 'ranked' THEN 'closed' ELSE 'waiting' END, updated_at = now()
        WHERE id = ${row.lobby_id} AND status = 'active' AND game_mode = 'room_game'`;
      await q`UPDATE lobby_members SET is_ready = false WHERE lobby_id = ${row.lobby_id}`;
    }
  },

  /** The result of an ended match, completed later (its online table's coins, when the finish could not pay them). */
  async saveResult(tx: TransactionSql, id: string, result: RoomResult): Promise<void> {
    await exec(tx)`UPDATE room_matches SET result = ${exec(tx).json(result as never)} WHERE id = ${id}`;
  },

  async setPhase(tx: TransactionSql, id: string, deadlineAt: Date): Promise<{ phase_token: number; phase_deadline_at: Date }> {
    const [row] = await exec(tx)<Array<{ phase_token: number; phase_deadline_at: Date }>>`
      UPDATE room_matches SET phase_token = phase_token + 1, phase_deadline_at = ${deadlineAt}::timestamptz, state_version = state_version + 1
      WHERE id = ${id} RETURNING phase_token, phase_deadline_at
    `;
    return row;
  },

  /** No socket left: away from now (the first moment counts), with its own deadline (null at the ready gate). */
  async markAbsent(tx: TransactionSql, id: string, userId: string, deadlineAt: Date | null): Promise<void> {
    await exec(tx)`
      UPDATE room_seats SET connected = false, absent_since = COALESCE(absent_since, clock_timestamp()), absence_deadline_at = ${deadlineAt}::timestamptz,
        absences = absences + CASE WHEN ${deadlineAt}::timestamptz IS NULL THEN 0 ELSE 1 END
      WHERE match_id = ${id} AND user_id = ${userId}
    `;
  },

  /** Back: `chargeMs` of absence is added to the budget used, and older disconnect checks go stale. */
  async markPresent(tx: TransactionSql, id: string, userId: string, chargeMs: number): Promise<void> {
    await exec(tx)`
      UPDATE room_seats SET connected = true, absent_since = NULL, absence_deadline_at = NULL,
        absence_used_ms = absence_used_ms + ${Math.max(0, Math.round(chargeMs))}, presence_gen = presence_gen + 1
      WHERE match_id = ${id} AND user_id = ${userId}
    `;
  },

  async setAbsenceDeadline(tx: TransactionSql, id: string, userId: string, deadlineAt: Date | null): Promise<void> {
    // The window (and the time charged on return) starts now: time away at the ready gate is never charged.
    await exec(tx)`UPDATE room_seats SET absence_deadline_at = ${deadlineAt}::timestamptz, absent_since = clock_timestamp() WHERE match_id = ${id} AND user_id = ${userId}`;
  },

  /**
   * After an outage that began at `outageStart`: each open absence window restarts from `now` with what it had left
   * when the outage began (at least `graceMs`), and the outage itself is never charged (the charge start moves on too).
   */
  async rebaseAbsences(tx: TransactionSql, id: string, outageStart: Date, now: Date, graceMs: number): Promise<void> {
    await exec(tx)`
      UPDATE room_seats SET
        absence_deadline_at = ${now}::timestamptz + GREATEST(absence_deadline_at - ${outageStart}::timestamptz, make_interval(secs => ${graceMs / 1000})),
        absent_since = absent_since + (${now}::timestamptz - ${outageStart}::timestamptz)
      WHERE match_id = ${id} AND active AND NOT connected AND absence_deadline_at IS NOT NULL
    `;
  },

  /** Whether the user still plays in (or waits at the gate of) the live room match of this lobby. */
  async hasLiveSeat(userId: string, lobbyId: string): Promise<boolean> {
    const [row] = await sql<Array<{ live: boolean }>>`
      SELECT EXISTS (
        SELECT 1 FROM room_seats s JOIN room_matches m ON m.id = s.match_id
        WHERE m.lobby_id = ${lobbyId} AND m.status IN ('ready', 'active') AND s.user_id = ${userId} AND s.active
      ) AS live
    `;
    return row?.live === true;
  },

  /**
   * Seats in live matches that the database calls connected (the presence sweep checks them against sockets), one
   * page at a time in key order: `after` is the last seat of the previous page, so every seat is reached.
   */
  async connectedLiveSeats(
    limit: number,
    after: { userId: string; matchId: string } | null = null,
  ): Promise<Array<{ user_id: string; match_id: string; presence_gen: number; game: RoomGameId; engine_version: number }>> {
    return sql<Array<{ user_id: string; match_id: string; presence_gen: number; game: RoomGameId; engine_version: number }>>`
      SELECT s.user_id, s.match_id, s.presence_gen, m.game, m.engine_version FROM room_seats s JOIN room_matches m ON m.id = s.match_id
      WHERE m.status IN ('ready', 'active') AND s.active AND s.connected
        -- A bot seat has no socket to reconcile against: its liveness is the game engine's business (idle forfeit).
        AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = s.user_id AND u.is_ai)
        ${after ? sql`AND (s.user_id, s.match_id) > (${after.userId}::uuid, ${after.matchId}::uuid)` : sql``}
      ORDER BY s.user_id, s.match_id
      LIMIT ${limit}
    `;
  },

  async bumpPresence(tx: TransactionSql, id: string, userId: string): Promise<void> {
    await exec(tx)`UPDATE room_seats SET presence_gen = presence_gen + 1 WHERE match_id = ${id} AND user_id = ${userId}`;
  },

  /** The user's live seat's presence fence: the match and its generation (a generation alone repeats across matches). */
  async presenceGeneration(userId: string): Promise<PresenceFence | null> {
    const [row] = await sql<Array<{ match_id: string; presence_gen: number }>>`
      SELECT s.match_id, s.presence_gen FROM room_seats s JOIN room_matches m ON m.id = s.match_id
      WHERE s.user_id = ${userId} AND s.active AND m.status IN ('ready', 'active') LIMIT 1
    `;
    return row ? { matchId: row.match_id, gen: row.presence_gen } : null;
  },

  /** Which of these users sit in a live match right now. */
  async usersInLiveMatches(userIds: string[]): Promise<Set<string>> {
    if (userIds.length === 0) return new Set();
    const rows = await sql<Array<{ user_id: string }>>`
      SELECT s.user_id FROM room_seats s JOIN room_matches m ON m.id = s.match_id
      WHERE s.user_id = ANY(${userIds}::uuid[]) AND s.active AND m.status IN ${sql(LIVE_ROOM_STATUSES as RoomStatus[])}
    `;
    return new Set(rows.map((row) => row.user_id));
  },

  async liveMatchForUser(userId: string): Promise<{ id: string; game: RoomGameId; lobby_id: string | null } | null> {
    const [row] = await sql<Array<{ id: string; game: RoomGameId; lobby_id: string | null }>>`
      SELECT m.id, m.game, m.lobby_id FROM room_seats s JOIN room_matches m ON m.id = s.match_id
      WHERE s.user_id = ${userId} AND s.active AND m.status IN ${sql(LIVE_ROOM_STATUSES as RoomStatus[])}
      LIMIT 1
    `;
    return row ?? null;
  },

  /**
   * The user's live seat as of this read (`as_of`, database time): an answer that says "none" can be told apart from a
   * start the client already heard about (a read on another replica can finish after that start was broadcast).
   */
  /** Database time now (outside any transaction): taken after a commit, every later read is at least this late. */
  async dbNowMs(): Promise<number> {
    const [row] = await sql<Array<{ ms: number }>>`SELECT (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS ms`;
    return Number(row.ms);
  },

  async livePointerFor(userId: string): Promise<{ asOf: number; live: { id: string; game: RoomGameId; engine_version: number; lobby_id: string | null } | null }> {
    const [row] = await sql<Array<{ as_of: number; id: string | null; game: RoomGameId | null; engine_version: number | null; lobby_id: string | null }>>`
      SELECT (extract(epoch FROM statement_timestamp()) * 1000)::float8 AS as_of, live.id, live.game, live.engine_version, live.lobby_id
      FROM (SELECT 1) AS one
      LEFT JOIN LATERAL (
        SELECT m.id, m.game, m.engine_version, m.lobby_id FROM room_seats s JOIN room_matches m ON m.id = s.match_id
        WHERE s.user_id = ${userId} AND s.active AND m.status IN ${sql(LIVE_ROOM_STATUSES as RoomStatus[])}
        LIMIT 1
      ) live ON true
    `;
    return { asOf: Number(row.as_of), live: row.id ? { id: row.id, game: row.game!, engine_version: row.engine_version ?? 1, lobby_id: row.lobby_id } : null };
  },

  async dueMatches(limit: number): Promise<Array<{ id: string; phase_token: number }>> {
    return sql<Array<{ id: string; phase_token: number }>>`
      SELECT id, phase_token FROM room_matches
      WHERE status IN ('ready', 'active') AND phase_deadline_at <= statement_timestamp()
      ORDER BY phase_deadline_at LIMIT ${limit}
    `;
  },

  async anyLive(): Promise<boolean> {
    const [row] = await sql<Array<{ live: boolean }>>`SELECT EXISTS (SELECT 1 FROM room_matches WHERE status IN ('ready', 'active')) AS live`;
    return row?.live ?? false;
  },

  async staleLiveMatches(maxAgeMs: number, limit: number): Promise<string[]> {
    const rows = await sql<Array<{ id: string }>>`
      SELECT id FROM room_matches
      WHERE status IN ('ready', 'active') AND created_at < statement_timestamp() - make_interval(secs => ${maxAgeMs / 1000})
      ORDER BY created_at LIMIT ${limit}
    `;
    return rows.map((r) => r.id);
  },

  /** Retention: the command inbox and the content snapshot (values included) of matches that ended `days` ago. */
  async purgeEnded(days: number, batch: number): Promise<{ commands: number; contents: number }> {
    const commands = await sql`
      DELETE FROM room_commands WHERE ctid IN (
        SELECT c.ctid FROM room_commands c JOIN room_matches m ON m.id = c.match_id
        WHERE m.ended_at < statement_timestamp() - make_interval(days => ${days}) LIMIT ${batch}
      )
    `;
    const contents = await sql`
      DELETE FROM room_match_content WHERE match_id IN (
        SELECT c.match_id FROM room_match_content c JOIN room_matches m ON m.id = c.match_id
        WHERE m.ended_at < statement_timestamp() - make_interval(days => ${days}) LIMIT ${batch}
      )
    `;
    return { commands: commands.count, contents: contents.count };
  },
};
