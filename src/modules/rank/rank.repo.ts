import { sql, type TransactionSql } from '../../db/index.js';
import { db, type Q } from './rank.db.js';
import { boardFilterSql, botsLastOrderSql, type BoardFilter } from '../leaderboards/board-filter.js';
import { PLACEMENT_GAMES } from './rank.formula.js';
import { GUEST_COINS_CAP } from './rank.games.js';
import type { AdmittedSeat, GameRatingRow, RatedAdmissionRow, RatedOutcome, RatedSource, RatingChangeRow, SubjectKind } from './rank.types.js';


export interface SeasonRow { id: number; number: number; status: 'open' | 'closed'; starts_at: Date; ends_at: Date | null }
export interface PendingOutcomeRow { source: RatedSource; match_id: string; game_key: string; seat_user_ids: string[]; outcome: RatedOutcome; finished_at: Date; attempts: number }
export interface BoardRow {
  user_id: string; nickname: string | null; avatar_url: string | null; avatar_customization: unknown; country: string | null;
  rp: number; games: number; wins: number; rank: number;
}

const RATING_COLUMNS = 'subject_kind, subject_id, game_key, season_id, mmr, rp, placement_played, games, wins, draws, losses, peak_rp, last_played_at';

// Same eligibility rule for the signup preview and the locked claim.
function guestRecordSql(subject: ReturnType<typeof sql>) {
  return sql`EXISTS (SELECT 1 FROM game_ratings WHERE subject_id = ${subject})
          OR EXISTS (SELECT 1 FROM rating_changes WHERE seat_user_id = ${subject})
          -- A rated match of theirs that is still running or still to be settled (a finished no-contest is nothing to move).
          OR EXISTS (
            SELECT 1 FROM rated_admissions a WHERE a.seat_user_ids @> ARRAY[${subject}]::uuid[]
              -- (not a seat admitted as unrated: nothing of it is kept)
              AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(a.seats) s WHERE s->>'userId' = ${subject}::text AND s->>'unrated' = 'true')
              AND NOT EXISTS (SELECT 1 FROM rated_outcomes o WHERE o.source = a.source AND o.match_id = a.match_id AND (o.settled_at IS NOT NULL OR o.outcome->>'kind' = 'no_contest'))
          )`;
}

/** Older than any match (ten years). */
const ANY_AGE_MINUTES = 10 * 366 * 24 * 60;

export const rankRepo = {
  /** A single snapshot, including pending matches, so signup needn't wait on sequential reads. */
  async guestPreview(sessionId: string) {
    type Preview = {
      rows: Pick<GameRatingRow, 'game_key' | 'subject_kind' | 'placement_played' | 'rp'>[];
      coins: number;
    };
    const [preview] = await sql<Preview[]>`
      SELECT COALESCE((
        SELECT json_agg(r) FROM (
          SELECT game_key, subject_kind, placement_played, rp FROM game_ratings
          WHERE subject_id = i.user_id AND season_id = s.id
        ) r
      ), '[]'::json) AS rows,
      (SELECT LEAST(${GUEST_COINS_CAP}, COALESCE(sum(held_coins), 0))::int
       FROM rating_changes WHERE seat_user_id = i.user_id AND held_coins > 0) AS coins
      FROM user_identities i CROSS JOIN seasons s
      WHERE i.provider = 'guest' AND i.subject = ${sessionId} AND s.status = 'open'
        AND NOT EXISTS (SELECT 1 FROM rank_claims WHERE guest_user_id = i.user_id)
        AND (${guestRecordSql(sql`i.user_id`)})`;
    return preview ?? null;
  },

  async openSeason(q?: Q): Promise<SeasonRow | null> {
    const [row] = await db(q)<SeasonRow[]>`SELECT id, number, status, starts_at, ends_at FROM seasons WHERE status = 'open'`;
    return row ?? null;
  },

  async rating(q: Q | undefined, userId: string, gameKey: string, seasonId: number): Promise<GameRatingRow | null> {
    const [row] = await db(q)<GameRatingRow[]>`
      SELECT ${sql.unsafe(RATING_COLUMNS)} FROM game_ratings WHERE subject_id = ${userId} AND game_key = ${gameKey} AND season_id = ${seasonId}`;
    return row ?? null;
  },

  /** A player's hidden Elo before their first match of the season, for last season's best; null: the ordinary start. */
  async headStart(q: Q | undefined, userId: string, gameKey: string, seasonId: number): Promise<number | null> {
    const [row] = await db(q)<Array<{ elo: number }>>`
      SELECT h.elo FROM rank_head_starts h JOIN seasons s ON s.id = ${seasonId} AND s.number = h.season_number
      WHERE h.user_id = ${userId} AND h.game_key = ${gameKey}`;
    return row?.elo ?? null;
  },

  /** These people's standing in a game: their Elo once placed (a computer player always is), null while it is hidden. */
  async shownElo(gameKey: string, seasonId: number, userIds: readonly string[]): Promise<Map<string, number | null>> {
    const rows = await sql<Array<{ subject_id: string; subject_kind: SubjectKind; rp: number; placement_played: number }>>`
      SELECT subject_id, subject_kind, rp, placement_played FROM game_ratings
      WHERE subject_id = ANY(${[...userIds]}::uuid[]) AND game_key = ${gameKey} AND season_id = ${seasonId}`;
    const out = new Map<string, number | null>(userIds.map((id) => [id, null]));
    for (const r of rows) if (r.placement_played >= PLACEMENT_GAMES) out.set(r.subject_id, r.rp);
    return out;
  },

  /**
   * Everyone these seats are, as far as ranks go: the seats, the accounts that claimed them (when a seat is a guest),
   * and the guests they claimed (when a seat is an account). One person's results are ordered across all of these.
   */
  async identities(q: Q | undefined, userIds: string[]): Promise<string[]> {
    const rows = await db(q)<Array<{ guest_user_id: string; member_user_id: string }>>`
      SELECT guest_user_id, member_user_id FROM rank_claims WHERE (guest_user_id = ANY(${userIds}::uuid[]) OR member_user_id = ANY(${userIds}::uuid[])) AND member_user_id <> guest_user_id`;
    return [...new Set([...userIds, ...rows.flatMap((r) => [r.guest_user_id, r.member_user_id])])];
  },

  /**
   * The seats a player may read receipts of: their own, and those of the guests whose rank they claimed. One way only:
   * a guest session never reads the account's matches.
   */
  async ownedSeats(q: Q | undefined, userId: string): Promise<string[]> {
    const rows = await db(q)<Array<{ guest_user_id: string }>>`SELECT guest_user_id FROM rank_claims WHERE member_user_id = ${userId} AND guest_user_id <> ${userId}`;
    return [userId, ...rows.map((r) => r.guest_user_id)];
  },

  /** Which of these users are finalized deletions (their ranks are gone and must never come back). */
  async deleted(q: Q | undefined, userIds: string[]): Promise<Set<string>> {
    // Locked in id order, before any rank row (every writer of a rank takes the user rows first: settlements, the guest
    // claim): a deletion being finalized waits or was there first, two settlements of one player take turns, and the
    // wallet update later in the same transaction never has to wait on anyone. NO KEY: seat and search inserts that
    // reference these users are not held up.
    const rows = await db(q)<Array<{ id: string; gone: boolean }>>`
      SELECT id, (is_deleted OR deleted_at IS NOT NULL) AS gone FROM users WHERE id = ANY(${userIds}::uuid[]) ORDER BY id FOR NO KEY UPDATE`;
    return new Set(rows.filter((r) => r.gone).map((r) => r.id));
  },

  /** What a guest's held coins come to so far (capped): what signing up would pay. */
  async heldCoins(q: Q | undefined, guestUserId: string): Promise<number> {
    const [row] = await db(q)<Array<{ held: number }>>`SELECT COALESCE(sum(held_coins), 0)::int AS held FROM rating_changes WHERE seat_user_id = ${guestUserId} AND held_coins > 0`;
    return Math.min(GUEST_COINS_CAP, row?.held ?? 0);
  },

  /**
   * Pays a claimed guest's coins to the account, inside the caller's transaction and under the guest's rank lock: up to
   * what is left of the cap. `amount` null: everything held on the guest's receipts (the sign-up itself); a number: one
   * late result. Returns what was paid.
   */
async payGuestCoins(tx: TransactionSql, guestUserId: string, amount: number | null): Promise<{ memberId: string; paid: number } | null> {
    const [claim] = await db(tx)<Array<{ member_user_id: string; coins_paid: number }>>`SELECT member_user_id, coins_paid FROM rank_claims WHERE guest_user_id = ${guestUserId} AND member_user_id <> guest_user_id FOR UPDATE`;
    if (!claim) return null;
    const left = Math.max(0, GUEST_COINS_CAP - claim.coins_paid);
    let paid: number;
    if (amount === null) {
      // Each receipt keeps what it really paid (in the order the matches ended, until the cap is used up). A match the
      // guest played against the very account claiming it pays nothing (that account was paid for it already).
      const rows = await db(tx)<Array<{ paid: number }>>`
        WITH held AS (
          SELECT source, match_id, seat_user_id, held_coins,
                 COALESCE(sum(held_coins) OVER (ORDER BY event_at, match_id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS before
          FROM rating_changes
          WHERE seat_user_id = ${guestUserId} AND held_coins > 0 AND opponent_user_id IS DISTINCT FROM ${claim.member_user_id}
        )
        UPDATE rating_changes c SET coins = GREATEST(0, LEAST(h.held_coins, ${left} - h.before))::int, held_coins = 0
        FROM held h WHERE c.source = h.source AND c.match_id = h.match_id AND c.seat_user_id = h.seat_user_id
        RETURNING c.coins AS paid`;
      await db(tx)`UPDATE rating_changes SET held_coins = 0 WHERE seat_user_id = ${guestUserId} AND held_coins > 0`;
      paid = rows.reduce((sum, r) => sum + Number(r.paid), 0);
    } else {
      paid = Math.min(amount, left);
    }
    if (paid > 0) await db(tx)`UPDATE rank_claims SET coins_paid = coins_paid + ${paid} WHERE guest_user_id = ${guestUserId}`;
    return { memberId: claim.member_user_id, paid };
  },

  /** Whether a guest has anything a claim would move: a rank, a receipt, or a rated match still to be settled. */
  async hasGuestRecord(tx: TransactionSql, guestUserId: string): Promise<boolean> {
    const [row] = await db(tx)<Array<{ any: boolean }>>`
      SELECT ${guestRecordSql(sql`${guestUserId}::uuid`)} AS any`;
    return row?.any === true;
  },

    /** The users row a guest session plays on, if it has one yet. */
  async guestUserOf(guestSessionId: string): Promise<string | null> {
    const [row] = await sql<Array<{ user_id: string }>>`SELECT user_id FROM user_identities WHERE provider = 'guest' AND subject = ${guestSessionId}`;
    return row?.user_id ?? null;
  },

  async seasonByNumber(number: number): Promise<SeasonRow | null> {
    const [row] = await sql<SeasonRow[]>`SELECT id, number, status, starts_at, ends_at FROM seasons WHERE number = ${number}`;
    return row ?? null;
  },

  async ratingsOf(userId: string, seasonId: number): Promise<GameRatingRow[]> {
    return sql<GameRatingRow[]>`SELECT ${sql.unsafe(RATING_COLUMNS)} FROM game_ratings WHERE subject_id = ${userId} AND season_id = ${seasonId}`;
  },

  /** The account a guest's rank was claimed by, if any. */
  async claimedBy(q: Q | undefined, guestUserId: string): Promise<string | null> {
    const [row] = await db(q)<Array<{ member_user_id: string }>>`SELECT member_user_id FROM rank_claims WHERE guest_user_id = ${guestUserId} AND member_user_id <> guest_user_id`;
    return row?.member_user_id ?? null;
  },

  /**
   * Where a guest record stands: claimed by an account, declined ("Not mine — skip" at a sign-up: the record is closed
   * and can never be claimed), or still open. A declined record is a claim row that names the guest itself.
   */
  async claimState(q: Q | undefined, guestUserId: string): Promise<'claimed' | 'declined' | null> {
    const [row] = await db(q)<Array<{ declined: boolean }>>`SELECT member_user_id = guest_user_id AS declined FROM rank_claims WHERE guest_user_id = ${guestUserId}`;
    return row ? (row.declined ? 'declined' : 'claimed') : null;
  },

  /** Closes a guest record for good (somebody signing up in that browser said it is not theirs). Nothing if it is already claimed or closed. */
  async declineGuest(guestUserId: string): Promise<void> {
    await sql.begin(async (tx) => {
      await db(tx)`SELECT pg_advisory_xact_lock(hashtext(${`rank_subject:${guestUserId}`}))`;
      await db(tx)`INSERT INTO rank_claims (guest_user_id, member_user_id, link_type) VALUES (${guestUserId}, ${guestUserId}, 'declined') ON CONFLICT DO NOTHING`;
      await db(tx)`UPDATE room_searches SET status = 'cancelled', reason = 'claimed', updated_at = now() WHERE user_id = ${guestUserId} AND status = 'searching'`;
    });
  },

  async insertAdmission(tx: TransactionSql, data: { source: RatedSource; matchId: string; gameKey: string; seasonId: number; ruleset: string; formulaVersion: number; seats: AdmittedSeat[]; signals?: Record<string, unknown> | null }): Promise<void> {
    await db(tx)`
      INSERT INTO rated_admissions (source, match_id, game_key, season_id, ruleset, formula_version, seats, seat_user_ids, signals)
      VALUES (${data.source}, ${data.matchId}, ${data.gameKey}, ${data.seasonId}, ${data.ruleset}, ${data.formulaVersion}, ${db(tx).json(data.seats as never)}, ${data.seats.map((seat) => seat.userId)}::uuid[], ${data.signals ? db(tx).json(data.signals as never) : null})`;
  },

  /**
   * A roster player's first rated match in a game this season: it starts the season like a person, at its own
   * strength, with no games behind it and its Elo hidden until its placement games are played.
   */
  async openBotRating(tx: TransactionSql, userId: string, gameKey: string, seasonId: number, elo: number): Promise<void> {
    await db(tx)`
      INSERT INTO game_ratings (subject_kind, subject_id, game_key, season_id, mmr, rp, peak_rp, placement_played)
      VALUES ('bot', ${userId}, ${gameKey}, ${seasonId}, ${elo}, ${elo}, ${elo}, 0)
      ON CONFLICT (subject_id, game_key, season_id) DO NOTHING`;
  },

  async admission(q: Q | undefined, source: RatedSource, matchId: string): Promise<RatedAdmissionRow | null> {
    const [row] = await db(q)<RatedAdmissionRow[]>`
      SELECT source, match_id, game_key, season_id, ruleset, formula_version, seats, created_at FROM rated_admissions WHERE source = ${source} AND match_id = ${matchId}`;
    return row ?? null;
  },

  /** The outcome to settle, locked; null when it is settled already or another worker holds it. */
  async lockPendingOutcome(tx: TransactionSql, source: RatedSource, matchId: string): Promise<PendingOutcomeRow | null> {
    const [row] = await db(tx)<PendingOutcomeRow[]>`
      SELECT source, match_id, game_key, seat_user_ids, outcome, finished_at, attempts FROM rated_outcomes
      WHERE source = ${source} AND match_id = ${matchId} AND settled_at IS NULL FOR UPDATE SKIP LOCKED`;
    return row ?? null;
  },

  /**
   * Whether any of these seats has an earlier match still waiting to be settled: results are applied in the order the
   * matches ended (placement games, the repeat rule and the peak depend on it), so the later one waits.
   */
  async hasEarlierPending(tx: TransactionSql, userIds: string[], finishedAt: Date, source: RatedSource, matchId: string): Promise<boolean> {
    const seatUserIds = await this.identities(tx, userIds);
    const [row] = await db(tx)<Array<{ waiting: boolean }>>`
      SELECT EXISTS (
        SELECT 1 FROM rated_outcomes o
        WHERE o.settled_at IS NULL AND o.seat_user_ids && ${seatUserIds}::uuid[]
          AND (o.finished_at, o.match_id) < (${finishedAt}::timestamptz, ${matchId}::uuid) AND NOT (o.source = ${source} AND o.match_id = ${matchId})
      ) OR EXISTS (
        -- An earlier room match of theirs that has ended but whose outcome row is still to be written (the reconciler's repair).
        SELECT 1 FROM rated_admissions a JOIN room_matches m ON m.id = a.match_id
        WHERE a.source = 'room' AND a.seat_user_ids && ${seatUserIds}::uuid[] AND m.status IN ('completed', 'cancelled') AND m.ended_at < ${finishedAt}::timestamptz
          AND NOT (a.source = ${source} AND a.match_id = ${matchId})
          AND NOT EXISTS (SELECT 1 FROM rated_outcomes o WHERE o.source = a.source AND o.match_id = a.match_id)
      ) AS waiting`;
    return row?.waiting === true;
  },

  async markSettled(tx: TransactionSql, source: RatedSource, matchId: string): Promise<void> {
    await db(tx)`UPDATE rated_outcomes SET settled_at = clock_timestamp(), last_error = NULL WHERE source = ${source} AND match_id = ${matchId}`;
  },

  /** A failed settlement backs off (5 s, 10 s, 20 s … capped at 5 min); it is never dropped. */
  async markFailed(source: RatedSource, matchId: string, error: string): Promise<void> {
    await sql`
      UPDATE rated_outcomes SET attempts = attempts + 1, last_error = ${error.slice(0, 500)},
        next_attempt_at = clock_timestamp() + make_interval(secs => LEAST(300, 5 * power(2, LEAST(attempts, 8))))
      WHERE source = ${source} AND match_id = ${matchId} AND settled_at IS NULL`;
  },

  async dueOutcomes(limit: number): Promise<Array<{ source: RatedSource; match_id: string }>> {
    return sql<Array<{ source: RatedSource; match_id: string }>>`
      SELECT source, match_id FROM rated_outcomes WHERE settled_at IS NULL AND next_attempt_at <= clock_timestamp()
      ORDER BY finished_at, match_id LIMIT ${limit}`;
  },

  /**
   * Rated room matches that ended without an outcome row (ended by a replica from before the rank layer): the
   * reconciler writes their outcome from the stored result. `minutes`: only those that ended that recently (an index
   * read); without it every rated match is gone through.
   */
  async endedWithoutOutcome(limit: number, skip: readonly string[] = [], minutes: number = ANY_AGE_MINUTES): Promise<Array<{ match_id: string; status: 'completed' | 'cancelled'; state: unknown; result: unknown }>> {
    return sql<Array<{ match_id: string; status: 'completed' | 'cancelled'; state: unknown; result: unknown }>>`
      SELECT m.id AS match_id, m.status, m.state, m.result FROM rated_admissions a
      JOIN room_matches m ON m.id = a.match_id
      WHERE a.source = 'room' AND m.status IN ('completed', 'cancelled') AND m.ended_at < clock_timestamp() - interval '10 seconds'
        AND m.ended_at > statement_timestamp() - make_interval(mins => ${minutes}::int)
        AND NOT (m.id = ANY(${[...skip]}::uuid[]))
        AND NOT EXISTS (SELECT 1 FROM rated_outcomes o WHERE o.source = a.source AND o.match_id = a.match_id)
      ORDER BY m.ended_at LIMIT ${limit}`;
  },

  /** A Tic Tac Toe match's rated contest: its series (one result for a best-of-N), or itself. */
  async gridContest(matchId: string): Promise<string> {
    const [row] = await sql<Array<{ series_id: string | null }>>`SELECT series_id FROM football_grid_matches WHERE match_id = ${matchId}`;
    return row?.series_id ?? matchId;
  },

  /** Whether this match is being played, or ended no more than a minute ago (its result is still on the screen). Of a Tic Tac Toe series, only its latest board. */
  async tableIsLive(source: RatedSource, matchId: string, afterSeconds = 60): Promise<boolean> {
    const [row] = source === 'grid'
      ? await sql<Array<{ live: boolean }>>`
        SELECT (m.ended_at IS NULL OR m.ended_at > now() - make_interval(secs => ${afterSeconds})) AND COALESCE(s.current_match_id = m.match_id, true) AS live
        FROM football_grid_matches m LEFT JOIN football_grid_series s ON s.id = m.series_id WHERE m.match_id = ${matchId}`
      : await sql<Array<{ live: boolean }>>`SELECT ended_at IS NULL OR ended_at > now() - make_interval(secs => ${afterSeconds}) AS live FROM room_matches WHERE id = ${matchId}`;
    return row?.live === true;
  },

  /** A rated table's seats as they were fixed when it formed (a Tic Tac Toe series is admitted only once it ends). */
  async pinnedTable(source: RatedSource, matchId: string): Promise<{ game_key: string; seats: AdmittedSeat[] } | null> {
    if (source !== 'grid') return this.admission(undefined, source, matchId);
    const [row] = await sql<Array<{ seats: AdmittedSeat[] | null }>>`
      SELECT s.rank_seats AS seats FROM football_grid_matches m JOIN football_grid_series s ON s.id = m.series_id WHERE m.match_id = ${matchId}`;
    return row?.seats ? { game_key: 'football_grid', seats: row.seats } : null;
  },

  /** Rated Auction tables without an outcome: still being played, their end was not written, or their state was lost. */
  async openAuctions(): Promise<string[]> {
    const rows = await sql<Array<{ match_id: string }>>`
      SELECT a.match_id FROM rated_admissions a
      WHERE a.source = 'auction' AND a.created_at < now() - interval '2 minutes'
        AND NOT EXISTS (SELECT 1 FROM rated_outcomes o WHERE o.source = a.source AND o.match_id = a.match_id)
      ORDER BY a.created_at LIMIT 500`;
    return rows.map((r) => r.match_id);
  },

  /**
   * Auction tables whose live state was lost (it only lives in Redis) never reach an end: after the longest one could
   * still be running they count as no contest, so nothing waits for them.
   */
  async closeLostAuctions(matchIds: string[]): Promise<void> {
    await sql`
      INSERT INTO rated_outcomes (source, match_id, game_key, seat_user_ids, outcome, finished_at)
      SELECT a.source, a.match_id, a.game_key, a.seat_user_ids, '{"kind":"no_contest","cause":"cancelled"}'::jsonb, clock_timestamp()
      FROM rated_admissions a
      WHERE a.source = 'auction' AND a.match_id = ANY(${matchIds}) AND a.created_at < now() - interval '3 hours'
        AND NOT EXISTS (SELECT 1 FROM rated_outcomes o WHERE o.source = a.source AND o.match_id = a.match_id)
      ON CONFLICT (source, match_id) DO NOTHING`;
  },

  /** Both sides' rows, created when missing, locked in id order (every settlement takes them in the same order). */
  async lockRatings(tx: TransactionSql, gameKey: string, seasonId: number, subjects: Array<{ userId: string; kind: SubjectKind; startMmr: number }>): Promise<Map<string, GameRatingRow>> {
    for (const s of [...subjects].sort((a, b) => a.userId.localeCompare(b.userId))) {
      await db(tx)`
        INSERT INTO game_ratings (subject_kind, subject_id, game_key, season_id, mmr, rp)
        VALUES (${s.kind}, ${s.userId}, ${gameKey}, ${seasonId}, ${Math.round(s.startMmr)}, ${Math.round(s.startMmr)})
        ON CONFLICT (subject_id, game_key, season_id) DO NOTHING`;
    }
    const rows = await db(tx)<GameRatingRow[]>`
      SELECT ${sql.unsafe(RATING_COLUMNS)} FROM game_ratings
      WHERE subject_id = ANY(${subjects.map((s) => s.userId)}::uuid[]) AND game_key = ${gameKey} AND season_id = ${seasonId}
      ORDER BY subject_id FOR UPDATE`;
    // (`rp` is the same Elo: a row last written before ratings were Elo is brought to it here.)
    return new Map(rows.map((r) => [r.subject_id, { ...r, mmr: Math.round(Number(r.mmr)), rp: Math.round(Number(r.mmr)) }]));
  },

  /**
   * How often any two of these people met in the 24 h before `at` (rated results, settled or not, at tables of any size). Everyone
   * is everybody they are (a guest and the account that claimed it), so signing up does not reset the count.
   */
  async meetings(tx: TransactionSql | undefined, userIds: readonly string[], at: Date): Promise<(a: string, b: string) => number> {
    if (userIds.length < 2) return () => 0;
    const rows = await db(tx)<Array<{ a: string; b: string; n: number }>>`
      WITH who AS (
        SELECT u.id, COALESCE(c.member_user_id, u.id) AS person FROM unnest(${[...userIds]}::uuid[]) AS u(id) LEFT JOIN rank_claims c ON c.guest_user_id = u.id
      ), ids AS (
        SELECT person, id FROM who UNION SELECT person, person FROM who
        UNION SELECT w.person, c.guest_user_id FROM who w JOIN rank_claims c ON c.member_user_id = w.person
      ), receipts AS MATERIALIZED (
        SELECT r.source, r.match_id, r.rated_user_id, r.opponent_user_id FROM rating_changes r
        WHERE r.rated_user_id = ANY(ARRAY(SELECT id FROM ids)) AND r.event_at > ${at}::timestamptz - interval '24 hours' AND r.event_at <= ${at}::timestamptz
      ), played AS (
        -- (A table of two names the rival, who may have no receipt; a bigger one has a receipt per seat.)
        SELECT r.source, r.match_id, i.person FROM receipts r JOIN ids i ON i.id = r.rated_user_id
        UNION SELECT r.source, r.match_id, i.person FROM receipts r JOIN ids i ON i.id = r.opponent_user_id
        -- A result written but not settled yet is a meeting too.
        UNION SELECT o.source, o.match_id, i.person FROM rated_outcomes o CROSS JOIN LATERAL unnest(o.seat_user_ids) AS s(id) JOIN ids i ON i.id = s.id
        WHERE o.seat_user_ids && ARRAY(SELECT id FROM ids) AND o.settled_at IS NULL AND o.outcome->>'kind' <> 'no_contest'
          AND o.finished_at > ${at}::timestamptz - interval '24 hours' AND o.finished_at <= ${at}::timestamptz
      )
      SELECT a.id AS a, b.id AS b, count(*)::int AS n
      FROM played p JOIN played q USING (source, match_id) JOIN who a ON a.person = p.person JOIN who b ON b.person = q.person
      WHERE a.person <> b.person GROUP BY a.id, b.id`;
    const count = new Map(rows.map((r) => [`${r.a}|${r.b}`, r.n]));
    return (a, b) => count.get(`${a}|${b}`) ?? 0;
  },

  /** False when the receipt was there already (the settlement then changes nothing). */
  async insertChange(tx: TransactionSql, c: RatingChangeRow): Promise<boolean> {
    const inserted = await db(tx)`
      INSERT INTO rating_changes (source, match_id, seat_user_id, rated_user_id, subject_kind, game_key, season_id, result, forfeit, old_mmr, new_mmr,
        old_rp, new_rp, delta_rp, placement_game_no, repeat_factor, opponent_kind, opponent_user_id, opponent_mmr, opponent_skill, coins, coin_rule, held_coins, pending_coins, formula_version, event_at, place)
      VALUES (${c.source}, ${c.match_id}, ${c.seat_user_id}, ${c.rated_user_id}, ${c.subject_kind}, ${c.game_key}, ${c.season_id}, ${c.result}, ${c.forfeit},
        ${c.old_mmr}, ${c.new_mmr}, ${c.old_rp}, ${c.new_rp}, ${c.delta_rp}, ${c.placement_game_no}, ${c.repeat_factor}, ${c.opponent_kind},
        ${c.opponent_user_id}, ${c.opponent_mmr}, ${c.opponent_skill}, ${c.coins}, ${c.coin_rule ?? null}, ${c.held_coins}, ${c.pending_coins ?? 0}, ${c.formula_version}, ${c.event_at}, ${c.place ?? null})
      ON CONFLICT (source, match_id, seat_user_id) DO NOTHING`;
    return inserted.count > 0;
  },

  async saveRating(tx: TransactionSql, r: Pick<GameRatingRow, 'subject_id' | 'game_key' | 'season_id' | 'mmr' | 'rp' | 'placement_played'>, result: 'win' | 'loss' | 'draw', at: Date): Promise<void> {
    await db(tx)`
      UPDATE game_ratings SET mmr = ${r.mmr}, rp = ${r.rp}, placement_played = ${r.placement_played}, games = games + 1,
        wins = wins + ${result === 'win' ? 1 : 0}, draws = draws + ${result === 'draw' ? 1 : 0}, losses = losses + ${result === 'loss' ? 1 : 0},
        peak_rp = GREATEST(peak_rp, ${r.placement_played >= PLACEMENT_GAMES ? r.rp : 0}), last_played_at = GREATEST(last_played_at, ${at}::timestamptz), updated_at = clock_timestamp()
      WHERE subject_id = ${r.subject_id} AND game_key = ${r.game_key} AND season_id = ${r.season_id}`;
  },

  /**
   * The receipt of one seat of a match, asked by the seat itself or by the account that claimed the guest who sat in
   * it (a receipt written before the sign-up names only the guest).
   */
  async hasChange(tx: TransactionSql, source: RatedSource, matchId: string, seatUserId: string): Promise<boolean> {
    const [row] = await db(tx)<Array<{ one: number }>>`SELECT 1 AS one FROM rating_changes WHERE source = ${source} AND match_id = ${matchId} AND seat_user_id = ${seatUserId}`;
    return Boolean(row);
  },

  async change(q: Q | undefined, source: RatedSource, matchId: string, userId: string): Promise<RatingChangeRow | null> {
    const mine = await this.ownedSeats(q, userId);
    const [row] = await db(q)<RatingChangeRow[]>`
      SELECT * FROM rating_changes WHERE source = ${source} AND match_id = ${matchId} AND seat_user_id = ANY(${mine}::uuid[])
      ORDER BY (seat_user_id = ${userId}) DESC LIMIT 1`;
    return row ?? null;
  },

  /** Every seat's receipt of one match, best place first. */
  async tableChanges(source: RatedSource, matchId: string): Promise<Array<Pick<RatingChangeRow, 'seat_user_id' | 'delta_rp' | 'new_rp' | 'placement_game_no'> & { place: number | null }>> {
    return sql`
      SELECT seat_user_id::text AS seat_user_id, delta_rp, new_rp, placement_game_no, place FROM rating_changes
      WHERE source = ${source} AND match_id = ${matchId} ORDER BY place NULLS LAST, delta_rp DESC`;
  },

  async outcomeState(source: RatedSource, matchId: string): Promise<{ outcome: RatedOutcome; settled: boolean } | null> {
    const [row] = await sql<Array<{ outcome: RatedOutcome; settled: boolean }>>`
      SELECT outcome, settled_at IS NOT NULL AS settled FROM rated_outcomes WHERE source = ${source} AND match_id = ${matchId}`;
    return row ?? null;
  },

  /** The RP of the tenth placed person on a board (the world's, a country's, a club's); null while fewer than ten are placed. */
  async humanTenthRp(q: Q | undefined, gameKey: string, seasonId: number, filter: BoardFilter = { kind: 'global' }): Promise<number | null> {
    const [row] = await db(q)<Array<{ rp: number }>>`
      SELECT g.rp FROM game_ratings g JOIN users u ON u.id = g.subject_id
      WHERE g.game_key = ${gameKey} AND g.season_id = ${seasonId} AND g.subject_kind = 'user' AND g.placement_played >= ${PLACEMENT_GAMES}
        AND NOT u.is_ai AND NOT u.is_guest AND NOT u.is_seed AND NOT u.is_deleted AND u.deleted_at IS NULL AND u.pending_deletion_at IS NULL
        ${boardFilterSql(filter)}
      ORDER BY g.rp DESC, g.updated_at, g.subject_id OFFSET 9 LIMIT 1`;
    return row ? Number(row.rp) : null;
  },

  /**
   * A game's table. A roster bot is listed only while ten people are placed in the game and only with less RP than the
   * tenth of them, so the first ten places of the world's table are always people (enforced here, not left to the
   * governor). The same bots are listed on a country's or a club's table (a player on the world's table is never
   * missing from its country's), where people come before bots as on today's ranked tables.
   */
  async board(gameKey: string, seasonId: number, filter: BoardFilter, limit: number, offset: number): Promise<BoardRow[]> {
    // The tenth person's RP is read by the same statement that ranks (one snapshot: the cutoff cannot go stale).
    return sql<BoardRow[]>`
      WITH tenth AS (SELECT (
          SELECT h.rp FROM game_ratings h JOIN users hu ON hu.id = h.subject_id
          WHERE h.game_key = ${gameKey} AND h.season_id = ${seasonId} AND h.subject_kind = 'user' AND h.placement_played >= ${PLACEMENT_GAMES}
            AND NOT hu.is_ai AND NOT hu.is_guest AND NOT hu.is_seed AND NOT hu.is_deleted AND hu.deleted_at IS NULL AND hu.pending_deletion_at IS NULL
          ORDER BY h.rp DESC, h.updated_at, h.subject_id OFFSET 9 LIMIT 1
        ) AS rp), eligible AS (
        SELECT g.subject_id, g.rp, g.games, g.wins, g.updated_at, u.nickname, u.avatar_url, u.avatar_customization, u.country, u.is_ai
        FROM game_ratings g JOIN users u ON u.id = g.subject_id
        WHERE g.game_key = ${gameKey} AND g.season_id = ${seasonId} AND g.placement_played >= ${PLACEMENT_GAMES}
          AND NOT u.is_guest AND NOT u.is_seed AND NOT u.is_deleted AND u.deleted_at IS NULL AND u.pending_deletion_at IS NULL
          AND (g.subject_kind = 'user' OR (g.subject_kind = 'bot' AND u.ai_kind = 'persistent' AND g.rp < (SELECT rp FROM tenth)))
          ${boardFilterSql(filter)}
      ), ranked AS (
        SELECT *, (row_number() OVER (ORDER BY ${botsLastOrderSql(filter)} rp DESC, updated_at, subject_id))::int AS rank FROM eligible u
      )
      SELECT subject_id AS user_id, nickname, avatar_url, avatar_customization, country, rp, games, wins, rank
      FROM ranked ORDER BY rank LIMIT ${limit} OFFSET ${offset}`;
  },

  /** A placed account's place on the world table of a game: the same order the table lists (ties by who got there first). */
  async position(gameKey: string, seasonId: number, userId: string, filter: BoardFilter = { kind: 'global' }): Promise<{ rank: number; total: number } | null> {
    const [row] = await sql<Array<{ rank: number; total: number }>>`
      WITH tenth AS (SELECT (
          SELECT h.rp FROM game_ratings h JOIN users hu ON hu.id = h.subject_id
          WHERE h.game_key = ${gameKey} AND h.season_id = ${seasonId} AND h.subject_kind = 'user' AND h.placement_played >= ${PLACEMENT_GAMES}
            AND NOT hu.is_ai AND NOT hu.is_guest AND NOT hu.is_seed AND NOT hu.is_deleted AND hu.deleted_at IS NULL AND hu.pending_deletion_at IS NULL
          ORDER BY h.rp DESC, h.updated_at, h.subject_id OFFSET 9 LIMIT 1
        ) AS rp), eligible AS (
        SELECT g.subject_id, g.rp, g.updated_at, u.is_ai
        FROM game_ratings g JOIN users u ON u.id = g.subject_id
        WHERE g.game_key = ${gameKey} AND g.season_id = ${seasonId} AND g.placement_played >= ${PLACEMENT_GAMES}
          AND NOT u.is_guest AND NOT u.is_seed AND NOT u.is_deleted AND u.deleted_at IS NULL AND u.pending_deletion_at IS NULL
          AND (g.subject_kind = 'user' OR (g.subject_kind = 'bot' AND u.ai_kind = 'persistent' AND g.rp < (SELECT rp FROM tenth)))
          ${boardFilterSql(filter)}
      ), ranked AS (
        SELECT subject_id, (row_number() OVER (ORDER BY ${botsLastOrderSql(filter)} rp DESC, updated_at, subject_id))::int AS rank, (count(*) OVER ())::int AS total FROM eligible u
      )
      SELECT rank, total FROM ranked WHERE subject_id = ${userId}`;
    return row ?? null;
  },

  /** `position` (the world table) for several games in one statement: the games where the user is not listed are absent. */
  async positions(gameKeys: string[], seasonId: number, userId: string): Promise<Map<string, { rank: number; total: number }>> {
    if (gameKeys.length === 0) return new Map();
    const rows = await sql<Array<{ game_key: string; rank: number; total: number }>>`
      -- MATERIALIZED: read only once below, it would be inlined there and worked out again for every placed bot.
      WITH tenth AS MATERIALIZED (
        SELECT k.game_key, (
          SELECT h.rp FROM game_ratings h JOIN users hu ON hu.id = h.subject_id
          WHERE h.game_key = k.game_key AND h.season_id = ${seasonId} AND h.subject_kind = 'user' AND h.placement_played >= ${PLACEMENT_GAMES}
            AND NOT hu.is_ai AND NOT hu.is_guest AND NOT hu.is_seed AND NOT hu.is_deleted AND hu.deleted_at IS NULL AND hu.pending_deletion_at IS NULL
          ORDER BY h.rp DESC, h.updated_at, h.subject_id OFFSET 9 LIMIT 1
        ) AS rp FROM unnest(${gameKeys}::text[]) AS k(game_key)
      ), eligible AS (
        SELECT g.game_key, g.subject_id, g.rp, g.updated_at
        FROM game_ratings g JOIN users u ON u.id = g.subject_id JOIN tenth t ON t.game_key = g.game_key
        WHERE g.season_id = ${seasonId} AND g.placement_played >= ${PLACEMENT_GAMES}
          AND NOT u.is_guest AND NOT u.is_seed AND NOT u.is_deleted AND u.deleted_at IS NULL AND u.pending_deletion_at IS NULL
          AND (g.subject_kind = 'user' OR (g.subject_kind = 'bot' AND u.ai_kind = 'persistent' AND g.rp < t.rp))
      ), ranked AS (
        SELECT game_key, subject_id,
          (row_number() OVER (PARTITION BY game_key ORDER BY rp DESC, updated_at, subject_id))::int AS rank,
          (count(*) OVER (PARTITION BY game_key))::int AS total
        FROM eligible
      )
      SELECT game_key, rank, total FROM ranked WHERE subject_id = ${userId}`;
    return new Map(rows.map((r) => [r.game_key, { rank: r.rank, total: r.total }]));
  },

  /** Sign-ups whose guest rank was never moved (the claim failed inside the sign-up): the reconciler claims them. */
  async unclaimedSignups(limit: number, minutes: number = 30 * 24 * 60): Promise<Array<{ guest_user_id: string; member_user_id: string }>> {
    return sql<Array<{ guest_user_id: string; member_user_id: string }>>`
      -- Materialize the tiny pending-outcome guest set once (avoids repeating an index scan over rated_outcomes per journey row).
      WITH pending_guests AS MATERIALIZED (
        SELECT DISTINCT u.user_id
        FROM rated_outcomes o
        JOIN rated_admissions a ON a.source = o.source AND a.match_id = o.match_id
        CROSS JOIN LATERAL unnest(o.seat_user_ids) AS u(user_id)
        WHERE o.settled_at IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM jsonb_array_elements(a.seats) s
            WHERE s->>'userId' = u.user_id::text AND s->>'unrated' = 'true'
          )
      ),
      candidates AS MATERIALIZED (
        SELECT j.guest_user_id, j.linked_user_id, j.link_type, j.linked_at
        FROM guest_journeys j
        WHERE j.guest_user_id IS NOT NULL
          AND j.linked_user_id IS NOT NULL
          AND j.linked_at > now() - make_interval(mins => ${minutes}::int)
          AND NOT EXISTS (SELECT 1 FROM rank_claims c WHERE c.guest_user_id = j.guest_user_id)
          AND NOT EXISTS (SELECT 1 FROM rank_claims c WHERE c.member_user_id = j.linked_user_id)
          AND (
            EXISTS (SELECT 1 FROM game_ratings g WHERE g.subject_id = j.guest_user_id)
            OR EXISTS (SELECT 1 FROM pending_guests p WHERE p.user_id = j.guest_user_id)
          )
      )
      SELECT c.guest_user_id, c.linked_user_id AS member_user_id
      FROM candidates c
      -- Lateral PK probe keeps Postgres from merge-joining the entire users table.
      JOIN LATERAL (
        SELECT m.id, m.created_at FROM users m
        WHERE m.id = c.linked_user_id AND NOT m.is_deleted AND m.deleted_at IS NULL
        LIMIT 1
      ) m ON true
      -- A genuine sign-up: recorded as one, or the account was created minutes before the link (its first connection
      -- created the account before the request that carried the guest token), with no rated result of its own before the link.
      WHERE c.link_type = 'signup' OR (
        m.created_at > c.linked_at - interval '24 hours'
        AND NOT EXISTS (SELECT 1 FROM rating_changes rc WHERE rc.rated_user_id = m.id AND rc.event_at < c.linked_at)
      )
      ORDER BY c.linked_at LIMIT ${limit}`;
  },
};
