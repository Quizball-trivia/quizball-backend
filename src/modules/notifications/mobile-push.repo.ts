import { sql } from '../../db/index.js';
import { config } from '../../core/config.js';
import type { Json } from '../../db/types.js';
import { AppError, ErrorCode } from '../../core/errors.js';
import { encryptPushToken, pushTokenFingerprint, pushFingerprintKeyIdentity } from './mobile-push.crypto.js';
import { PLACEMENT_GAMES } from '../rank/rank.formula.js';
import { addDays, dayEndsAt, releaseDay } from '../daily/daily.calendar.js';
import { streaksWaiting } from '../rewards/streak.service.js';
import { isCelebration } from '../rewards/streak.rules.js';
import { wlHostRunShowAt, wlHostRunWeek } from '../weekend-league/wl-week.js';
import { dailyCopy, showCopy, streakCopy, streakMilestoneCopy, type PushCopy, type PushLocale } from './mobile-push.copy.js';
import { REMINDER_WINDOW_MS, awake, localHour, showSoon, streakWindow } from './mobile-push.schedule.js';
import type { PushDeviceInput, PushUnregisterInput, PushPreferences, PushPreferencesUpdate, PushCampaignInput } from './mobile-push.schemas.js';

interface PreferenceRow {
  match_invites_enabled: boolean; daily_reminders_enabled: boolean; new_games_enabled: boolean;
  streak_reminders_enabled: boolean; friend_requests_enabled: boolean; friend_passed_enabled: boolean; show_reminders_enabled: boolean;
  daily_reminder_hour: number; timezone: string; consent_epoch: string | number;
}
function preferences(row?: PreferenceRow): PushPreferences {
  return { matchInvitesEnabled: row?.match_invites_enabled ?? false, dailyRemindersEnabled: row?.daily_reminders_enabled ?? false,
    newGamesEnabled: row?.new_games_enabled ?? false, streakRemindersEnabled: row?.streak_reminders_enabled ?? false,
    friendRequestsEnabled: row?.friend_requests_enabled ?? false, friendPassedEnabled: row?.friend_passed_enabled ?? false,
    showRemindersEnabled: row?.show_reminders_enabled ?? false, dailyReminderHour: row?.daily_reminder_hour ?? 19, timezone: row?.timezone ?? 'UTC' };
}
export interface PushJob {
  id: string; event_id: string; device_id: string; device_generation: number; lease_token: string;
  attempts: number; ticket_id: string | null; receipt_checks: number;
}
export type PushCategory = 'daily'|'new_games'|'test'|'streak'|'friend'|'invite'|'passed'|'show';
export interface PushPayload {
  token_encrypted: string; locale: PushLocale; title: Record<string,string>; body: Record<string,string>;
  route: string; user_id: string; category: PushCategory; expires_at: Date;
  /** What the app is told: the category, and for a friend message whether it is a 'request' or was 'accepted'. */
  kind: string;
  /** This phone's own: a second phone can be where it is night. */
  timezone: string;
}
/** One reminder a day at most, so a shorter streak than this is not worth it. */
const STREAK_REMINDER_MIN_DAYS = 2;
const FRIEND_PUSHES_PER_DAY = 5;
const INVITES_PER_SENDER_PER_HOUR = 3;
const REMINDERS_PER_COMMIT = 100;
/** Keeps the sender: the invitation itself is deleted with its room, and the hourly cap must still count it. */
export const inviteSourceKey = (fromUserId: string, invitationId: string) => `${fromUserId}:${invitationId}`;

async function queueJobs(tx: typeof sql, eventIds: string[]) {
  if (eventIds.length === 0) return;
  await tx`INSERT INTO mobile_push_jobs(event_id,device_id,device_generation)
    SELECT e.id,d.id,d.generation FROM mobile_push_events e JOIN mobile_push_devices d ON d.user_id = e.user_id AND d.active
    WHERE e.id = ANY(${eventIds}::uuid[]) ON CONFLICT DO NOTHING`;
}

export const mobilePushRepo = {
  async ensureProviderKey() {
    const identity = pushFingerprintKeyIdentity();
    const [row] = await sql`INSERT INTO mobile_push_provider_state(id,fingerprint_key_identity) VALUES('expo',${identity})
      ON CONFLICT(id) DO UPDATE SET id=EXCLUDED.id RETURNING fingerprint_key_identity`;
    if (row.fingerprint_key_identity !== identity) throw Object.assign(
      new Error('Push fingerprint key changed; use the documented migration procedure, not a silent rotation'),
      {code:'PUSH_FINGERPRINT_KEY_CHANGED'});
  },
  async providerBlocked() {
    const [row] = await sql`SELECT backoff_until > now() AS blocked FROM mobile_push_provider_state WHERE id='expo'`;
    return !row || row.blocked;
  },
  async backoffProvider(code:string, seconds:number) {
    await sql`UPDATE mobile_push_provider_state SET backoff_until=GREATEST(backoff_until,now()+make_interval(secs=>${seconds})),error_code=${code} WHERE id='expo'`;
  },
  async register(userId: string, input: PushDeviceInput) {
    await this.ensureProviderKey();
    const fingerprint = pushTokenFingerprint(input.expoPushToken), encrypted = encryptPushToken(input.expoPushToken);
    return sql.begin(async transaction => {
      // postgres.js transactions are callable tags at runtime; its Omit-based
      // TransactionSql declaration loses that call signature in this TS version.
      const tx = transaction as unknown as typeof sql;
      // Per-token lock handles first registration as well as owner A → B → A.
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${fingerprint}, 0))`;
      await tx`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
      const [zone] = await tx`SELECT name FROM pg_timezone_names WHERE name = ${input.timezone}`;
      if (!zone) throw new AppError('Unsupported timezone', 422, ErrorCode.VALIDATION_ERROR);
      const [existing] = await tx<{ id: string; user_id: string; active: boolean; client_revision: string; timezone: string | null }[]>`SELECT id, user_id, active, client_revision, timezone FROM mobile_push_devices WHERE token_fingerprint = ${fingerprint} FOR UPDATE`;
      if (existing && Number(existing.client_revision) >= input.clientRevision) {
        return Number(existing.client_revision) === input.clientRevision && existing.user_id === userId && existing.active;
      }
      const [count] = await tx<{ count: number }[]>`SELECT count(*)::int AS count FROM mobile_push_devices WHERE user_id = ${userId} AND active`;
      if ((!existing || existing.user_id !== userId || !existing.active) && count.count >= 5) {
        throw new AppError('Push device limit reached', 409, ErrorCode.CONFLICT);
      }
      if (existing && (existing.user_id !== userId || !existing.active)) {
        await tx`UPDATE mobile_push_jobs SET status = 'cancelled', lease_token = NULL WHERE device_id = ${existing.id} AND status IN ('pending','sending')`;
      }
      await tx`INSERT INTO mobile_push_devices(user_id, token_fingerprint, token_encrypted, platform, locale, timezone, client_revision)
        VALUES(${userId},${fingerprint},${encrypted},${input.platform},${input.locale},${input.timezone},${input.clientRevision})
        ON CONFLICT(token_fingerprint) DO UPDATE SET
          generation = mobile_push_devices.generation + CASE WHEN mobile_push_devices.user_id <> EXCLUDED.user_id OR NOT mobile_push_devices.active THEN 1 ELSE 0 END,
          user_id = EXCLUDED.user_id, token_encrypted = EXCLUDED.token_encrypted, platform = EXCLUDED.platform,
          locale = EXCLUDED.locale, timezone = EXCLUDED.timezone, client_revision = EXCLUDED.client_revision, active = true, last_seen_at = now()`;
      await tx`INSERT INTO mobile_push_preferences(user_id, timezone) VALUES(${userId},${input.timezone})
        ON CONFLICT(user_id) DO NOTHING`;
      // The phone travelled: every time rule follows it. A second phone elsewhere does not move the first one's clock.
      if (existing?.user_id === userId && existing.timezone && existing.timezone !== input.timezone) {
        await tx`UPDATE mobile_push_preferences SET timezone = ${input.timezone}, updated_at = now() WHERE user_id = ${userId} AND timezone = ${existing.timezone}`;
      }
      return true;
    });
  },
  async unregister(userId: string, input: PushUnregisterInput) {
    await this.ensureProviderKey();
    const fingerprint = pushTokenFingerprint(input.expoPushToken);
    await sql.begin(async transaction => {
      const tx = transaction as unknown as typeof sql;
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${fingerprint}, 0))`;
      // An inactive tombstone also handles unregister arriving BEFORE the
      // older register request. Do not remove it while that request can live.
      const rows = await tx<{ id: string }[]>`INSERT INTO mobile_push_devices(user_id,token_fingerprint,token_encrypted,platform,locale,active,client_revision)
        VALUES(${userId},${fingerprint},'',${input.platform},'en',false,${input.clientRevision})
        ON CONFLICT(token_fingerprint) DO UPDATE SET active=false,generation=mobile_push_devices.generation+1,
          token_encrypted='',last_seen_at=now(),client_revision=EXCLUDED.client_revision
        WHERE mobile_push_devices.user_id=EXCLUDED.user_id AND mobile_push_devices.client_revision < EXCLUDED.client_revision RETURNING id`;
      for (const row of rows) await tx`UPDATE mobile_push_jobs SET status = 'cancelled', lease_token = NULL WHERE device_id = ${row.id} AND status IN ('pending','sending')`;
    });
  },
  async getPreferences(userId: string) {
    const [row] = await sql<PreferenceRow[]>`SELECT * FROM mobile_push_preferences WHERE user_id = ${userId}`;
    return preferences(row);
  },
  async updatePreferences(userId: string, input: PushPreferencesUpdate) {
    return sql.begin(async transaction => {
      const tx = transaction as unknown as typeof sql;
      await tx`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
      if (input.timezone) {
        const [zone] = await tx`SELECT name FROM pg_timezone_names WHERE name = ${input.timezone}`;
        if (!zone) throw new AppError('Unsupported timezone', 422, ErrorCode.VALIDATION_ERROR);
      }
      await tx`INSERT INTO mobile_push_preferences(user_id) VALUES(${userId}) ON CONFLICT DO NOTHING`;
      const [row] = await tx<PreferenceRow[]>`UPDATE mobile_push_preferences SET
        match_invites_enabled = COALESCE(${input.matchInvitesEnabled ?? null}, match_invites_enabled),
        daily_reminders_enabled = COALESCE(${input.dailyRemindersEnabled ?? null}, daily_reminders_enabled),
        new_games_enabled = COALESCE(${input.newGamesEnabled ?? null}, new_games_enabled),
        streak_reminders_enabled = COALESCE(${input.streakRemindersEnabled ?? null}, streak_reminders_enabled),
        friend_requests_enabled = COALESCE(${input.friendRequestsEnabled ?? null}, friend_requests_enabled),
        friend_passed_enabled = COALESCE(${input.friendPassedEnabled ?? null}, friend_passed_enabled),
        show_reminders_enabled = COALESCE(${input.showRemindersEnabled ?? null}, show_reminders_enabled),
        daily_reminder_hour = COALESCE(${input.dailyReminderHour ?? null}, daily_reminder_hour),
        timezone = COALESCE(${input.timezone ?? null}, timezone), consent_epoch = consent_epoch + 1, updated_at = now()
        WHERE user_id = ${userId} RETURNING *`;
      await tx`INSERT INTO mobile_push_consent_log(user_id, choices) VALUES(${userId},${tx.json(input as Json)})`;
      const next = preferences(row);
      const wanted = ([['new_games', next.newGamesEnabled], ['daily', next.dailyRemindersEnabled], ['streak', next.streakRemindersEnabled],
        ['friend', next.friendRequestsEnabled], ['invite', next.matchInvitesEnabled],
        ['passed', next.friendPassedEnabled], ['show', next.showRemindersEnabled]] as const).filter(([, on]) => on).map(([category]) => category);
      await tx`UPDATE mobile_push_jobs j SET status = 'cancelled', lease_token = NULL FROM mobile_push_events e
        WHERE e.id = j.event_id AND e.user_id = ${userId} AND e.category <> 'test' AND e.category <> ALL(${wanted}::text[]) AND j.status IN ('pending','sending')`;
      // What is still wanted carries on under the new consent.
      await tx`UPDATE mobile_push_events SET consent_epoch = ${row.consent_epoch}
        WHERE user_id = ${userId} AND category = ANY(${wanted}::text[]) AND consent_epoch = ${Number(row.consent_epoch) - 1} AND expires_at > now()`;
      return next;
    });
  },
  async previewCampaign() {
    const [row] = await sql<{ users: number; devices: number; alreadyCapped: number }[]>`SELECT
      count(DISTINCT u.id) FILTER(WHERE NOT EXISTS(SELECT 1 FROM mobile_push_events e WHERE e.user_id=u.id AND e.category='new_games' AND e.local_day=(now() AT TIME ZONE p.timezone)::date))::int AS users,
      count(d.id) FILTER(WHERE NOT EXISTS(SELECT 1 FROM mobile_push_events e WHERE e.user_id=u.id AND e.category='new_games' AND e.local_day=(now() AT TIME ZONE p.timezone)::date))::int AS devices,
      count(DISTINCT u.id) FILTER(WHERE EXISTS(SELECT 1 FROM mobile_push_events e WHERE e.user_id=u.id AND e.category='new_games' AND e.local_day=(now() AT TIME ZONE p.timezone)::date))::int AS "alreadyCapped"
      FROM mobile_push_preferences p JOIN users u ON u.id = p.user_id JOIN mobile_push_devices d ON d.user_id = u.id AND d.active
      WHERE p.new_games_enabled AND NOT u.is_ai AND NOT u.is_seed AND NOT u.is_banned AND NOT u.is_deleted
        AND u.deleted_at IS NULL AND u.pending_deletion_at IS NULL AND (to_jsonb(u)->>'partner_slug') IS NULL AND u.role::text <> 'partner_staff'`;
    return row;
  },
  async queueTest(userId:string) {
    return sql.begin(async transaction=>{
      const tx = transaction as unknown as typeof sql;
      const [event]=await tx<{id:string}[]>`INSERT INTO mobile_push_events(user_id,category,local_day,source_key,consent_epoch,title,body,route,expires_at)
        SELECT p.user_id,'test',CURRENT_DATE,gen_random_uuid()::text,p.consent_epoch,
          ${tx.json({en:'Quizball push test',ka:'Quizball შეტყობინების ტესტი',es:'Prueba de Quizball',tr:'Quizball bildirim testi', ru: 'Тестовое push-уведомление Quizball', pt: 'Teste de notificação push do Quizball', de: 'QuizBall-Push-Test', id: "Tes notifikasi push Quizball", ar: "اختبار إشعارات Quizball", it: 'Notifica di prova di Quizball', fr: 'Test de notification Quizball', el: 'Δοκιμή ειδοποίησης QuizBall'})},
          ${tx.json({en:'Tap to open your daily games.',ka:'შეეხე დღის თამაშების გასახსნელად.',es:'Toca para abrir tus juegos diarios.',tr:'Günlük oyunlarını açmak için dokun.', ru: 'Нажми, чтобы открыть ежедневные игры.', pt: 'Toque para abrir seus jogos diários.', de: 'Tippe, um deine täglichen Spiele zu öffnen.', id: "Ketuk untuk membuka game harianmu.", ar: "اضغط لفتح ألعابك اليومية.", it: 'Tocca per aprire i giochi di oggi.', fr: 'Touche pour ouvrir tes jeux du jour.', el: 'Πάτησε για να ανοίξεις τα καθημερινά παιχνίδια σου.'})},
          '/(tabs)',now()+interval '10 minutes' FROM mobile_push_preferences p WHERE p.user_id=${userId} RETURNING id`;
      if (!event) return {queued:0};
      const jobs=await tx`INSERT INTO mobile_push_jobs(event_id,device_id,device_generation)
        SELECT ${event.id},d.id,d.generation FROM mobile_push_devices d WHERE d.user_id=${userId} AND d.active RETURNING id`;
      return {queued:jobs.length};
    });
  },
  async queueCampaign(creatorId: string, input: PushCampaignInput) {
    // Keep old operator requests compatible, but never queue the retired hub.
    const route = input.route === '/(app)/daily/challenges' ? '/(tabs)' : input.route;
    return sql.begin(async transaction => {
      const tx = transaction as unknown as typeof sql;
      const inserted = await tx`INSERT INTO mobile_push_campaigns(id, created_by, title, body, route)
        VALUES(${input.campaignId},${creatorId},${tx.json(input.title)},${tx.json(input.body)},${route}) ON CONFLICT DO NOTHING RETURNING id`;
      if (!inserted.length) return { queued: 0, duplicate: true };
      const events = await tx`INSERT INTO mobile_push_events(user_id, category, local_day, source_key, consent_epoch, title, body, route, expires_at)
        SELECT p.user_id, 'new_games', (now() AT TIME ZONE p.timezone)::date, ${input.campaignId}, p.consent_epoch,
          ${tx.json(input.title)},${tx.json(input.body)},${route}, now() + interval '24 hours'
        FROM mobile_push_preferences p JOIN users u ON u.id = p.user_id
        WHERE p.new_games_enabled AND NOT u.is_ai AND NOT u.is_seed AND NOT u.is_deleted AND NOT u.is_banned
          AND u.deleted_at IS NULL AND u.pending_deletion_at IS NULL AND (to_jsonb(u)->>'partner_slug') IS NULL AND u.role::text <> 'partner_staff'
          AND EXISTS(SELECT 1 FROM mobile_push_devices d WHERE d.user_id = p.user_id AND d.active)
        ON CONFLICT DO NOTHING RETURNING id`;
      const jobs=await tx`INSERT INTO mobile_push_jobs(event_id, device_id, device_generation)
        SELECT e.id,d.id,d.generation FROM mobile_push_events e JOIN mobile_push_devices d ON d.user_id = e.user_id AND d.active
        WHERE e.source_key = ${input.campaignId} ON CONFLICT DO NOTHING RETURNING id`;
      // Fail the entire transaction rather than silently excluding recipients
      // or accepting an audience beyond the verified initial worker budget.
      if (jobs.length > config.PUSH_CAMPAIGN_MAX_DEVICES) throw new AppError('Campaign audience exceeds the verified push capacity',422,ErrorCode.VALIDATION_ERROR);
      return { queued: events.length, duplicate: false };
    });
  },
  /**
   * The day's one reminder: the streak's while a streak still needs today's Longshot, else the daily challenges' at the
   * player's own hour. Both follow the games' day, which ends at one moment for everyone. Neither goes out at night.
   */
  async queueReminders(allowedUsers?: string[], now = new Date()) {
    const day = releaseDay(now), dayEnd = dayEndsAt(day), dayStart = dayEndsAt(addDays(day, -1));
    const zones = await sql<{ timezone: string }[]>`SELECT DISTINCT timezone FROM mobile_push_preferences
      WHERE daily_reminders_enabled OR streak_reminders_enabled`;
    const windows = new Map(zones.map(({ timezone }) => [timezone, streakWindow(now, dayEnd, timezone)]));
    const known = zones.map(z => z.timezone).filter(zone => awake(localHour(now, zone)));
    if (known.length === 0) return;
    const open = known.filter(zone => windows.get(zone) === 'open');
    const hours = known.map(zone => localHour(now, zone)!);
    // Within two hours of the chosen hour, both inside today's games day: where that day ends between them, the later hour
    // would remind a second time, of games that opened a minute ago.
    const since = sql`(z.hour - LEAST(21, GREATEST(9, p.daily_reminder_hour)))`;
    const dailyDue = sql`(p.daily_reminders_enabled AND ${since} IN (0, 1)
      AND (date_trunc('hour', ${now}::timestamptz AT TIME ZONE p.timezone) - make_interval(hours => ${since})) AT TIME ZONE p.timezone >= ${dayStart}::timestamptz)`;
    const streakWanted = sql`(p.streak_reminders_enabled AND NOT EXISTS(SELECT 1 FROM streak_days s WHERE s.user_id = p.user_id AND s.local_day = ${day}::date))`;
    const due = await sql<{ user_id: string; timezone: string; streak: boolean; daily: boolean }[]>`
      SELECT p.user_id, p.timezone, ${streakWanted} AS streak,
        (${dailyDue}
          AND NOT EXISTS(SELECT 1 FROM reward_finishes f WHERE f.user_id = p.user_id AND f.kind = 'daily' AND f.created_at >= ${dayStart}::timestamptz)
          AND NOT EXISTS(SELECT 1 FROM daily_challenge_reminders r WHERE r.user_id = p.user_id AND r.status = 'sent' AND r.sent_at >= ${now}::timestamptz - interval '24 hours')) AS daily
      FROM mobile_push_preferences p JOIN users u ON u.id = p.user_id
        JOIN unnest(${known}::text[], ${hours}::int[]) AS z(name, hour) ON z.name = p.timezone
      WHERE (${allowedUsers === undefined} OR p.user_id = ANY(${allowedUsers ?? []}::uuid[]))
        AND ((p.timezone = ANY(${open}::text[]) AND ${streakWanted}) OR ${dailyDue})
        AND NOT u.is_ai AND NOT u.is_seed AND NOT u.is_deleted AND NOT u.is_banned
        AND u.deleted_at IS NULL AND u.pending_deletion_at IS NULL AND (to_jsonb(u)->>'partner_slug') IS NULL AND u.role::text <> 'partner_staff'
        AND EXISTS(SELECT 1 FROM mobile_push_devices d WHERE d.user_id = p.user_id AND d.active)
        AND NOT EXISTS(SELECT 1 FROM mobile_push_events e WHERE e.user_id = p.user_id AND e.category IN ('daily','streak') AND e.local_day = ${day}::date)`;
    if (due.length === 0) return;
    const streaks = await streaksWaiting(due.filter(row => row.streak).map(row => row.user_id), day, STREAK_REMINDER_MIN_DAYS);
    const reminders: { userId: string; category: 'daily' | 'streak'; copy: PushCopy; route: string }[] = [];
    for (const row of due) {
      const days = streaks.get(row.user_id);
      const when = days === undefined ? 'over' : windows.get(row.timezone);
      if (when === 'open') reminders.push({ userId: row.user_id, category: 'streak', copy: isCelebration(days! + 1) ? streakMilestoneCopy(days! + 1) : streakCopy(days!), route: '/play/game/sky-shot' });
      else if (when !== 'ahead' && row.daily) reminders.push({ userId: row.user_id, category: 'daily', copy: dailyCopy, route: '/(tabs)' });
    }
    // Each row share-locks its player until commit, and a match that settles locks the same players in id order: so the
    // same order here, and never many players at once. What a failed part leaves out, the next tick finds again.
    reminders.sort((a, b) => (a.userId < b.userId ? -1 : 1));
    const expires = new Date(Math.min(now.getTime() + REMINDER_WINDOW_MS, dayEnd.getTime()));
    for (let at = 0; at < reminders.length; at += REMINDERS_PER_COMMIT) {
      const part = reminders.slice(at, at + REMINDERS_PER_COMMIT);
      await sql.begin(async transaction => {
        const tx = transaction as unknown as typeof sql;
        const events = await tx<{ id: string }[]>`
          INSERT INTO mobile_push_events(user_id,category,local_day,source_key,consent_epoch,title,body,route,expires_at)
          SELECT p.user_id,r.category,${day}::date,r.category || ':' || ${day}::text,p.consent_epoch,r.title::jsonb,r.body::jsonb,r.route,${expires}::timestamptz
          FROM unnest(${part.map(x => x.userId)}::uuid[],${part.map(x => x.category)}::text[],${part.map(x => JSON.stringify(x.copy.title))}::text[],
            ${part.map(x => JSON.stringify(x.copy.body))}::text[],${part.map(x => x.route)}::text[]) AS r(user_id,category,title,body,route)
            JOIN mobile_push_preferences p ON p.user_id = r.user_id
          ORDER BY p.user_id ON CONFLICT DO NOTHING RETURNING id`;
        await queueJobs(tx, events.map(event => event.id));
      });
    }
  },
  /** Tonight's show, a quarter of an hour before it goes on air, while its host has not started the game. Where it is night the worker holds it back. */
  async queueShow(allowedUsers?: string[], now = new Date()) {
    const { eventDate } = wlHostRunWeek(now.getTime()), onAir = new Date(wlHostRunShowAt(eventDate));
    if (!showSoon(now, onAir)) return;
    await sql.begin(async transaction => {
      const tx = transaction as unknown as typeof sql;
      const events = await tx<{ id: string }[]>`
        INSERT INTO mobile_push_events(user_id,category,local_day,source_key,consent_epoch,title,body,route,expires_at)
        SELECT p.user_id,'show',${eventDate}::date,${`show:${eventDate}`},p.consent_epoch,${tx.json(showCopy.title)},${tx.json(showCopy.body)},
          '/(game)/orshabatoba',${onAir}::timestamptz
        FROM mobile_push_preferences p JOIN users u ON u.id = p.user_id
        WHERE p.show_reminders_enabled
          AND (${allowedUsers === undefined} OR p.user_id = ANY(${allowedUsers ?? []}::uuid[]))
          AND EXISTS(SELECT 1 FROM wl_tournaments t WHERE t.config->>'event_slug' = 'orshabatoba' AND t.config->>'event_date' = ${eventDate}
            AND t.status = 'entry_open' AND t.qualifier_starts_at IS NULL)
          AND NOT u.is_ai AND NOT u.is_seed AND NOT u.is_deleted AND NOT u.is_banned
          AND u.deleted_at IS NULL AND u.pending_deletion_at IS NULL AND (to_jsonb(u)->>'partner_slug') IS NULL AND u.role::text <> 'partner_staff'
          AND EXISTS(SELECT 1 FROM mobile_push_devices d WHERE d.user_id = p.user_id AND d.active)
        ORDER BY p.user_id ON CONFLICT DO NOTHING RETURNING id`;
      await queueJobs(tx, events.map(event => event.id));
    });
  },
  /**
   * The friends a rated match has just taken its players past in that game, one row per friend who wants to know.
   * Not the people of the same match: they saw it. A placement game reveals a rank, it does not climb past anybody.
   */
  async friendsPassed(source: string, matchId: string) {
    return sql<{ userId: string; passerId: string; name: string | null; game: string }[]>`
      SELECT p.user_id AS "userId", c.rated_user_id AS "passerId", me.nickname AS name, c.game_key AS game
      FROM rating_changes c
        JOIN users me ON me.id = c.rated_user_id AND NOT me.is_ai
        CROSS JOIN LATERAL (SELECT user_high_id AS id FROM friendships WHERE user_low_id = c.rated_user_id
          UNION ALL SELECT user_low_id FROM friendships WHERE user_high_id = c.rated_user_id) f
        JOIN mobile_push_preferences p ON p.user_id = f.id AND p.friend_passed_enabled
        JOIN game_ratings g ON g.subject_id = f.id AND g.game_key = c.game_key AND g.season_id = c.season_id
      WHERE c.source = ${source} AND c.match_id = ${matchId} AND c.subject_kind = 'user' AND c.placement_game_no IS NULL
        AND g.placement_played >= ${PLACEMENT_GAMES} AND g.rp > c.old_rp AND g.rp < c.new_rp
        AND NOT EXISTS(SELECT 1 FROM rating_changes o WHERE o.source = c.source AND o.match_id = c.match_id AND o.rated_user_id = f.id)
      ORDER BY p.user_id, c.new_rp DESC`;
  },
  /** The names a friend message needs; null when the request is gone or was not accepted. */
  async acceptedRequest(requestId: string) {
    const [row] = await sql<{ sender: string; friend: string; name: string | null }[]>`
      SELECT r.sender_user_id AS sender, r.receiver_user_id AS friend, u.nickname AS name
      FROM friend_requests r JOIN users u ON u.id = r.receiver_user_id WHERE r.id = ${requestId} AND r.status = 'accepted'`;
    return row ?? null;
  },
  /**
   * A message about one other player. `friend` waits for the morning (the worker defers it) and is sent once per person
   * and kind; `passed` waits too, at most one in 24 hours; `invite` is only worth sending now, so in the night it
   * is not sent at all.
   */
  async queueSocial(input: { userId: string; fromUserId: string; category: 'friend' | 'invite' | 'passed'; sourceKey: string; copy: PushCopy; route: string; expiresAt: Date }) {
    return sql.begin(async transaction => {
      const tx = transaction as unknown as typeof sql;
      // One at a time per player, so the caps below count every message before this one.
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`push-social:${input.userId}`}, 0))`;
      const events = await tx<{ id: string }[]>`
        INSERT INTO mobile_push_events(user_id,category,local_day,source_key,consent_epoch,title,body,route,expires_at)
        SELECT p.user_id,${input.category},(now() AT TIME ZONE p.timezone)::date,${input.sourceKey},p.consent_epoch,
          ${tx.json(input.copy.title)},${tx.json(input.copy.body)},${input.route},${input.expiresAt}::timestamptz
        FROM mobile_push_preferences p JOIN users u ON u.id = p.user_id
        WHERE p.user_id = ${input.userId} AND NOT u.is_ai
          AND EXISTS(SELECT 1 FROM mobile_push_devices d WHERE d.user_id = p.user_id AND d.active)
          AND CASE ${input.category}::text WHEN 'passed' THEN p.friend_passed_enabled
              AND NOT EXISTS(SELECT 1 FROM mobile_push_events e WHERE e.user_id = p.user_id AND e.category = 'passed'
                AND e.created_at > now() - interval '24 hours')
            WHEN 'friend' THEN p.friend_requests_enabled
              AND (SELECT count(*) FROM mobile_push_events e WHERE e.user_id = p.user_id AND e.category = 'friend'
                AND e.created_at > now() - interval '24 hours') < ${FRIEND_PUSHES_PER_DAY}
            ELSE p.match_invites_enabled AND extract(hour FROM now() AT TIME ZONE p.timezone) >= 8
              AND (SELECT count(*) FROM mobile_push_events e
                WHERE e.user_id = p.user_id AND e.category = 'invite' AND split_part(e.source_key, ':', 1) = ${input.fromUserId}
                AND e.created_at > now() - interval '1 hour') < ${INVITES_PER_SENDER_PER_HOUR} END
        ON CONFLICT DO NOTHING RETURNING id`;
      await queueJobs(tx, events.map(event => event.id));
      return events.length > 0;
    });
  },
  async claim(receipts = false): Promise<PushJob | null> {
    const [job] = await sql<PushJob[]>`WITH candidate AS (
      SELECT j.id FROM mobile_push_jobs j JOIN mobile_push_events e ON e.id = j.event_id
      WHERE j.status = ${receipts ? 'ticketed' : 'pending'} AND j.next_attempt_at <= now()
        AND (j.lease_until IS NULL OR j.lease_until < now())
        AND CASE WHEN ${receipts} THEN j.ticketed_at > now() - interval '23 hours' ELSE e.expires_at > now() END
      ORDER BY CASE e.category WHEN 'test' THEN 0 WHEN 'invite' THEN 0 WHEN 'new_games' THEN 2 ELSE 1 END,
        e.expires_at,j.next_attempt_at FOR UPDATE OF j SKIP LOCKED LIMIT 1)
      UPDATE mobile_push_jobs j SET lease_token = gen_random_uuid(), lease_until = now() + interval '2 minutes',
        status = ${receipts ? 'ticketed' : 'sending'}, attempts = attempts + ${receipts ? 0 : 1}, receipt_checks = receipt_checks + ${receipts ? 1 : 0}
      FROM candidate c WHERE j.id = c.id RETURNING j.*`;
    return job ?? null;
  },
  async payload(job: PushJob): Promise<PushPayload | null> {
    const [row] = await sql<PushPayload[]>`SELECT d.token_encrypted,d.locale,e.title,e.body,e.route,e.user_id,e.category,e.expires_at,COALESCE(d.timezone,p.timezone) AS timezone,
        CASE WHEN e.category = 'friend' THEN split_part(e.source_key, ':', 1) ELSE e.category END AS kind
      FROM mobile_push_jobs j JOIN mobile_push_events e ON e.id = j.event_id
      JOIN mobile_push_devices d ON d.id = j.device_id JOIN users u ON u.id = e.user_id
      JOIN mobile_push_preferences p ON p.user_id = e.user_id
      WHERE j.id = ${job.id} AND j.lease_token = ${job.lease_token} AND d.active AND d.user_id = e.user_id
        AND d.generation = j.device_generation AND e.expires_at > now()
        AND NOT u.is_ai AND NOT u.is_seed AND NOT u.is_deleted AND NOT u.is_banned AND u.deleted_at IS NULL
        AND u.pending_deletion_at IS NULL AND (to_jsonb(u)->>'partner_slug') IS NULL AND u.role::text <> 'partner_staff'
        AND (e.category = 'test' OR (p.consent_epoch = e.consent_epoch AND
          CASE e.category
            WHEN 'new_games' THEN p.new_games_enabled
            -- Played, answered or taken back since it was queued: no longer worth a message.
            WHEN 'daily' THEN p.daily_reminders_enabled
              AND NOT EXISTS(SELECT 1 FROM reward_finishes f WHERE f.user_id = e.user_id AND f.kind = 'daily' AND f.created_at >= e.created_at - interval '1 minute')
            WHEN 'streak' THEN p.streak_reminders_enabled
              AND NOT EXISTS(SELECT 1 FROM streak_days s WHERE s.user_id = e.user_id AND s.local_day = e.local_day)
            WHEN 'invite' THEN p.match_invites_enabled
              AND EXISTS(SELECT 1 FROM lobby_challenge_invitations i JOIN lobbies l ON l.id = i.lobby_id
                WHERE i.id = CASE WHEN e.category = 'invite' THEN split_part(e.source_key, ':', 2)::uuid END AND i.to_user_id = e.user_id AND i.status = 'pending'
                  AND l.status = 'waiting' AND l.host_user_id = i.from_user_id)
            WHEN 'show' THEN p.show_reminders_enabled AND EXISTS(SELECT 1 FROM wl_tournaments t WHERE t.config->>'event_slug' = 'orshabatoba'
              AND t.config->>'event_date' = e.local_day::text AND t.status = 'entry_open' AND t.qualifier_starts_at IS NULL)
            -- Still ahead, and still a friend.
            WHEN 'passed' THEN p.friend_passed_enabled
              AND EXISTS(SELECT 1 FROM game_ratings mine JOIN game_ratings theirs USING (game_key, season_id) JOIN seasons s ON s.id = season_id AND s.status = 'open'
                WHERE mine.subject_id = e.user_id AND game_key = split_part(e.source_key, ':', 2)
                  AND theirs.subject_id = CASE WHEN e.category = 'passed' THEN split_part(e.source_key, ':', 1)::uuid END AND theirs.rp > mine.rp)
              AND EXISTS(SELECT 1 FROM friendships f WHERE (f.user_low_id = e.user_id AND f.user_high_id::text = split_part(e.source_key, ':', 1))
                OR (f.user_high_id = e.user_id AND f.user_low_id::text = split_part(e.source_key, ':', 1)))
            WHEN 'friend' THEN p.friend_requests_enabled AND CASE split_part(e.source_key, ':', 1)
              WHEN 'request' THEN EXISTS(SELECT 1 FROM friend_requests r WHERE r.receiver_user_id = e.user_id AND r.status = 'pending'
                AND r.sender_user_id::text = split_part(e.source_key, ':', 2))
              ELSE EXISTS(SELECT 1 FROM friendships f WHERE (f.user_low_id = e.user_id AND f.user_high_id::text = split_part(e.source_key, ':', 2))
                OR (f.user_high_id = e.user_id AND f.user_low_id::text = split_part(e.source_key, ':', 2))) END
            ELSE false END))`;
    return row ?? null;
  },
  async settle(job: PushJob, status: string, code: string | null = null, ticket: string | null = null, delaySeconds = 0) {
    await sql`UPDATE mobile_push_jobs SET status = ${status}, error_code = ${code}, ticket_id = COALESCE(${ticket},ticket_id),
      ticketed_at=CASE WHEN ${ticket !== null} THEN now() ELSE ticketed_at END,
      lease_token = NULL, lease_until = NULL, next_attempt_at = now() + make_interval(secs => ${delaySeconds})
      WHERE id = ${job.id} AND lease_token = ${job.lease_token}`;
  },
  async disable(job: PushJob) {
    await sql`UPDATE mobile_push_devices SET active = false, token_encrypted = '', generation = generation + 1
      WHERE id = ${job.device_id} AND generation = ${job.device_generation}
        AND EXISTS(SELECT 1 FROM mobile_push_jobs j WHERE j.id=${job.id} AND j.lease_token=${job.lease_token} AND j.lease_until>now())`;
  },
  async defer(job:PushJob, delaySeconds:number, code:string|null=null) {
    await sql`UPDATE mobile_push_jobs SET status='pending', attempts=GREATEST(0,attempts-1),
      lease_token=NULL,lease_until=NULL,next_attempt_at=now()+make_interval(secs=>${delaySeconds}),error_code=COALESCE(${code},error_code)
      WHERE id=${job.id} AND lease_token=${job.lease_token}`;
  },
  async maintain(retention = false) {
    // A timed-out send is ambiguous; retry at least once, bounded by attempts,
    // expiry and a stable collapse id. Expo cannot guarantee exactly-once.
    await sql`UPDATE mobile_push_jobs SET status = CASE WHEN attempts >= 6 THEN 'unknown' ELSE 'pending' END,
      error_code = 'LEASE_EXPIRED_AMBIGUOUS', lease_token = NULL, lease_until = NULL, next_attempt_at = now() + interval '30 seconds'
      WHERE status = 'sending' AND lease_until < now()`;
    await sql`UPDATE mobile_push_jobs j SET status = CASE WHEN ticket_id IS NOT NULL THEN 'unknown' ELSE 'cancelled' END,
      lease_token = NULL, lease_until = NULL FROM mobile_push_events e WHERE e.id = j.event_id
      AND ((e.expires_at <= now() AND j.status IN ('pending','sending'))
        OR (j.ticketed_at <= now() - interval '23 hours' AND j.status = 'ticketed'))`;
    if (retention) {
      await sql`DELETE FROM mobile_push_events WHERE created_at < now() - interval '30 days'`;
      await sql`DELETE FROM mobile_push_devices WHERE last_seen_at < now() - interval '90 days'`;
    }
  },
};
