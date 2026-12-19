import { randomUUID } from 'node:crypto';
import { sql, type TransactionSql } from '../../db/index.js';
import { db } from '../rank/rank.db.js';
import { FORMULA_VERSION, START_MMR } from '../rank/rank.formula.js';
import { isRankedAdmissionOn } from '../rank/rank.games.js';
import { botAdjustment } from '../rank/rank.governor.js';
import { rankRepo } from '../rank/rank.repo.js';
import type { AdmittedSeat } from '../rank/rank.types.js';
import { isRoomGameEnabled } from '../room/room.config.js';
import { roomRepo } from '../room/room.repo.js';
import { ROOM_READY_MS, type RoomEffects } from '../room/room.service.js';
import { RoomError } from '../room/room.types.js';
import { lockBucket, type Bucket, type RoomSearchRow } from './online-queue.repo.js';
import { SEARCH_OFFLINE_GRACE_MS, type OnlineGame } from './online.registry.js';

/** A roster bot's reservation for a room table outlives the longest room match (3 h), so no sweep sees it as expired mid-match. */
const BOT_RESERVATION_MS = 4 * 60 * 60 * 1000;
/** How a roster bot's general skill (0..1, mean about 0.42) seeds its first MMR in a game. */
const BOT_SEED_MEAN = 0.42;
const BOT_SEED_SPREAD = 900;
/** A computer seat shows as ready this long after the table forms (a person's screen takes about as long to open). */
const BOT_READY_MIN_MS = 1_800;
const BOT_READY_MAX_MS = 4_200;

export type SeatingRefusal =
  /** A search was cancelled, expired or seated meanwhile (the id), or its player already sits somewhere. */
  | { refused: 'search_gone'; id: string }
  /** Another person is waiting in the queue: the bot does not take the seat. */
  | { refused: 'human_waiting' }
  | { refused: 'no_bot' }
  /** Ranked admission was switched off, or the season closed, since the search started. */
  | { refused: 'closed' };

export interface Seated { effects: RoomEffects; botUserId: string | null; /** When the computer seat shows as ready (ms from seating); null without one. */ botReadyInMs: number | null }

/** A free roster bot near `mmr` in this game (jittered, so a player does not always meet the same one), reserved for `matchId`. */
async function reserveBot(tx: TransactionSql, input: { gameKey: string; seasonId: number; mmr: number; humanId: string; searchId: string; matchId: string }): Promise<{ userId: string; mmr: number } | null> {
  const candidates = await db(tx)<Array<{ user_id: string; mmr: number }>>`
    SELECT p.user_id, COALESCE(g.mmr, ${START_MMR} + (p.base_skill - ${BOT_SEED_MEAN}) * ${BOT_SEED_SPREAD})::float8 AS mmr
    FROM synthetic_player_profiles p
    JOIN users u ON u.id = p.user_id
    LEFT JOIN game_ratings g ON g.subject_id = p.user_id AND g.game_key = ${input.gameKey} AND g.season_id = ${input.seasonId}
    WHERE p.status = 'active' AND NOT p.selection_frozen AND u.is_ai AND u.ai_kind = 'persistent' AND NOT u.is_deleted AND u.nickname IS NOT NULL
      -- A name that would give the seat away (a test fixture's, a generated id) is never seated: a bot looks like a player.
      AND u.nickname ~ '^[[:alnum:] ._-]{3,18}$'
      AND u.nickname !~* '(bot|test|sweep|qa|capfail|fake|dummy|[0-9]{5,}|-[a-z0-9]{6,}$|^(edit|eq|sel|order|xfer|oq)[-_])'
      AND NOT EXISTS (SELECT 1 FROM synthetic_bot_reservations r WHERE r.bot_user_id = p.user_id)
      AND NOT EXISTS (SELECT 1 FROM room_seats s WHERE s.user_id = p.user_id AND s.active)
      -- Not one of the player's last five opponents in this game.
      AND p.user_id NOT IN (
        SELECT c.opponent_user_id FROM rating_changes c
        WHERE c.rated_user_id = ${input.humanId} AND c.game_key = ${input.gameKey} AND c.opponent_user_id IS NOT NULL
        ORDER BY c.event_at DESC LIMIT 5
      )
    ORDER BY abs(COALESCE(g.mmr, ${START_MMR} + (p.base_skill - ${BOT_SEED_MEAN}) * ${BOT_SEED_SPREAD}) - ${input.mmr}) + random() * 60
    LIMIT 6 FOR UPDATE OF p SKIP LOCKED`;
  for (const candidate of candidates) {
    // The reservation is the roster's one booking per bot across every game: taken here, with the seat, or not at all.
    const reserved = await db(tx)`
      INSERT INTO synthetic_bot_reservations (bot_user_id, lobby_id, match_id, holder, expires_at)
      VALUES (${candidate.user_id}, ${input.searchId}, ${input.matchId}, ${`room:${input.gameKey}:${process.pid}`}, clock_timestamp() + make_interval(secs => ${BOT_RESERVATION_MS / 1000}))
      ON CONFLICT DO NOTHING`;
    if (reserved.count > 0) {
      await tx.unsafe(
        `UPDATE synthetic_player_profiles SET last_selected_at = now(), updated_at = now() WHERE user_id = $1`,
        [candidate.user_id],
      );
      return { userId: candidate.user_id, mmr: Number(candidate.mmr) };
    }
  }
  return null;
}

/**
 * Seats one rated 1v1 table in one transaction, or refuses. Under the queue's lock and the searches' row locks (the
 * same row a cancel updates), so pairing two people, giving a lone search its bot and cancelling compete for one
 * decision: every search must still be searching. With `withBot`, the seat goes to a roster bot only when no other
 * person is waiting in the queue. Committed together: the match and its seats (no lobby: the room seat itself is what
 * marks the players busy), the bot's reservation, the searches' `seated`, and the rated admission (season, ruleset,
 * formula, each seat's MMR, the bot's pinned strength). Content is dealt by the caller, before the transaction.
 */
export async function seatTable(input: {
  cfg: OnlineGame;
  bucket: Bucket;
  searches: RoomSearchRow[];
  withBot: boolean;
  dealt: { itemIds: string[]; content: unknown };
  engineVersion: number;
  /** Searches this one cannot be paired with right now (no content for both languages): they do not hold a bot back. */
  incompatible?: ReadonlySet<string>;
}): Promise<Seated | SeatingRefusal> {
  const { cfg, bucket, searches } = input;
  const ids = searches.map((s) => s.id);
  const outcome = await sql.begin(async (tx): Promise<Seated | SeatingRefusal> => {
    await lockBucket(tx, bucket);
    const locked = await db(tx)<Array<{ id: string; user_id: string; status: string; live: boolean }>>`
      SELECT id, user_id, status, expires_at > clock_timestamp() AS live FROM room_searches WHERE id = ANY(${ids}::uuid[]) ORDER BY id FOR UPDATE`;
    for (const id of ids) {
      const row = locked.find((r) => r.id === id);
      if (!row || row.status !== 'searching' || !row.live) return { refused: 'search_gone', id };
    }
    // The release switch and the season, as of the seating (not of the search): the season row is share-locked, so a
    // season cannot close under a table being admitted.
    const [season] = await db(tx)<Array<{ id: number }>>`SELECT id FROM seasons WHERE status = 'open' FOR SHARE`;
    if (!season || !isRankedAdmissionOn(cfg.rankKey) || !isRoomGameEnabled(cfg.game)) return { refused: 'closed' };
    const users = searches.map((s) => s.user_id);
    const busy = await db(tx)<Array<{ user_id: string }>>`
      SELECT user_id FROM room_seats WHERE user_id = ANY(${users}::uuid[]) AND active
      UNION SELECT guest_user_id FROM rank_claims WHERE guest_user_id = ANY(${users}::uuid[])`;
    if (busy.length > 0) return { refused: 'search_gone', id: searches.find((s) => s.user_id === busy[0].user_id)!.id };
    if (input.withBot) {
      const [other] = await db(tx)<Array<{ id: string }>>`
        SELECT id FROM room_searches
        WHERE game = ${bucket.game} AND queue = ${bucket.queue} AND engine_version = ${bucket.engineVersion} AND options_key = ${bucket.optionsKey}
          AND status = 'searching' AND expires_at > clock_timestamp() AND NOT (id = ANY(${ids}::uuid[]))
          AND NOT (id = ANY(${[...(input.incompatible ?? [])]}::uuid[]))
          AND seen_at > clock_timestamp() - make_interval(secs => ${SEARCH_OFFLINE_GRACE_MS / 1000})
        LIMIT 1`;
      if (other) return { refused: 'human_waiting' };
    }
    const matchId = randomUUID();
    const seats: AdmittedSeat[] = [];
    for (const s of searches) {
      const rating = await rankRepo.rating(tx, s.user_id, cfg.rankKey, season.id);
      seats.push({ userId: s.user_id, kind: s.is_guest ? 'guest' : 'user', mmr: rating ? Number(rating.mmr) : START_MMR });
    }
    let botUserId: string | null = null;
    if (input.withBot) {
      const human = seats[0];
      const bot = await reserveBot(tx, { gameKey: cfg.rankKey, seasonId: season.id, mmr: human.mmr, humanId: human.userId, searchId: searches[0].id, matchId });
      if (!bot) return { refused: 'no_bot' };
      const adjustment = await botAdjustment(tx, bot.userId, cfg.rankKey);
      botUserId = bot.userId;
      seats.push({ userId: bot.userId, kind: 'bot', mmr: bot.mmr, botSkill: cfg.bot.skill(bot.mmr, adjustment), botModel: cfg.bot.model, botAdjustment: adjustment });
    }
    const players = seats.map((s) => ({ userId: s.userId, isGuest: s.kind === 'guest' }));
    const created = await roomRepo.insertMatch(tx, {
      id: matchId, game: cfg.game, engineVersion: input.engineVersion, lobbyId: null, readyMs: ROOM_READY_MS,
      itemIds: input.dealt.itemIds, content: input.dealt.content, seats: players, origin: 'queue',
    });
    let botReadyInMs: number | null = null;
    if (botUserId) {
      // A computer seat is "ready" a moment after the table forms, like a person whose screen is opening: a seat that
      // is ready in the very first snapshot would give it away. Snapshots show a seat ready only once its time has come.
      botReadyInMs = BOT_READY_MIN_MS + Math.floor(Math.random() * (BOT_READY_MAX_MS - BOT_READY_MIN_MS));
      await db(tx)`
        UPDATE room_seats SET ready_at = clock_timestamp() + make_interval(secs => ${botReadyInMs / 1000}), locale = 'en'
        WHERE match_id = ${created.id} AND user_id = ${botUserId}`;
      await roomRepo.markPresent(tx, created.id, botUserId, 0);
    }
    await db(tx)`UPDATE room_searches SET status = 'seated', match_id = ${created.id}, updated_at = now() WHERE id = ANY(${ids}::uuid[])`;
    // Two people from one address bucket: noted for review (a household, a school, or two accounts of one person);
    // it changes nothing about the match.
    const sameAddress = searches.length === 2 && searches[0].ip_hash !== null && searches[0].ip_hash === searches[1].ip_hash;
    await rankRepo.insertAdmission(tx, {
      source: 'room', matchId: created.id, gameKey: cfg.rankKey, seasonId: season.id, ruleset: cfg.ruleset, formulaVersion: FORMULA_VERSION, seats,
      signals: sameAddress ? { sameAddress: true } : null,
    });
    return {
      botUserId, botReadyInMs,
      effects: {
        matchId: created.id, lobbyId: null, userIds: players.map((p) => p.userId), status: 'ready',
        timer: { token: created.phase_token, dueAt: created.phase_deadline_at }, finished: false, engineVersion: input.engineVersion,
      },
    };
  }) as Seated | SeatingRefusal;
  if ('effects' in outcome) outcome.effects.startedAtMs = await roomRepo.dbNowMs().catch(() => Date.now());
  return outcome;
}

/** Questions need this many answers before their own hit rate counts (the bots' calibration uses the same bar). */
const MIN_ANSWERS_FOR_ACCURACY = 30;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** How often people answer these bank questions right, for the ones with enough answers (by primary key: cheap). */
async function bankAccuracy(itemIds: readonly string[]): Promise<Record<string, number>> {
  const ids = itemIds.filter((id) => UUID.test(id));
  if (ids.length === 0) return {};
  const rows = await sql<Array<{ id: string; accuracy: number }>>`
    SELECT question_id::text AS id, smoothed_accuracy AS accuracy FROM question_stats
    WHERE question_id = ANY(${ids}::uuid[]) AND answers_count >= ${MIN_ANSWERS_FOR_ACCURACY} AND smoothed_accuracy IS NOT NULL`;
  return Object.fromEntries(rows.map((r) => [r.id, Number(r.accuracy)]));
}

/** Deals a table's content outside any transaction; throws `room_pool_short` when the pool has none for these players. */
export async function dealFor(cfg: Pick<OnlineGame, 'engine' | 'options' | 'game'>, humans: Array<{ userId: string; isGuest: boolean; locale: string | null }>, seats: number, ranked = true): Promise<{ itemIds: string[]; content: unknown; engineVersion: number }> {
  const engine = cfg.engine;
  const options = engine.parseOptions(cfg.options ?? null);
  if (options === undefined) throw new RoomError('room_options_invalid');
  const locales = [...new Set(humans.flatMap((p) => (p.locale ? [p.locale] : [])))];
  const dealt = await engine.deal(
    (wanted, tag, opts) => roomRepo.pickPool(cfg.game, opts?.history === false ? [] : humans.map((p) => p.userId), wanted, tag ?? null, opts?.audience ?? null, opts?.categories ?? null, opts?.source ?? 'pool'),
    options, seats, { locales, unknownLocale: humans.some((p) => !p.locale), origin: 'queue', ranked, accuracy: bankAccuracy },
  );
  if (!dealt) throw new RoomError('room_pool_short', 503);
  const parsed = engine.parseContent(dealt.content);
  if (parsed === null) throw new RoomError('room_content_invalid', 500);
  return { itemIds: dealt.itemIds, content: dealt.content, engineVersion: engine.versionForContent?.(parsed) ?? engine.versionFor?.(options) ?? engine.version };
}
