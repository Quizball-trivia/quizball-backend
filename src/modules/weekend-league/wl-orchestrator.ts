/**
 * WL orchestrator — the single periodic driver of tournament state.
 *
 * Gated by WL_ORCHESTRATION_ENABLED (default off): when disabled, the loop
 * never starts and no REAL weekly tournament is ever created — test
 * tournaments still run via the ops API's force-tick, which routes through
 * the same strict lock as the loop.
 *
 * One process at a time holds a STRICT Redis lock (no local fallback),
 * renewed as a heartbeat between tournaments; losing the lock aborts the
 * pass immediately. Each pass: applies due time-driven transitions
 * (CAS + outbox in one tx, validated by the pure phase machine), runs
 * kickoff/final adjudication, lets the engine advance live games, retries
 * notification waves to exhaustion, and drains outbox work — including for
 * TERMINAL tournaments, so a completed/cancelled event still reaches
 * players and (30s later) spectators.
 */

import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { config } from '../../core/config.js';
import type { QuizballServer } from '../../realtime/socket-server.js';
import { WlLockLostError, wlDeliverPending, wlDeliverSpectator } from './wl-deliverer.js';
import { wlEventsRepo } from './wl-events.repo.js';
import { buildWlConfig, wlConfigFrom, wlIsHostRun } from './wl-config.js';
import { wlDueTransition, type WlScheduleView } from './wl-phase.js';
import { wlOrchestratorRepo, type WlOrchestratorTournament } from './wl-orchestrator.repo.js';
import {
  wlAcquireStrictLock,
  wlReleaseStrictLock,
  wlRenewStrictLock,
  wlRedisNowMs,
} from './wl-redis.js';
import { getWlEngine } from './wl-engine.adapter.js';
import { wlSettleSkyClaims } from './wl-sky-late.js';
import { wlHostRunShowAt, wlHostRunUpcoming, wlUpcomingEventSchedule } from './wl-week.js';
import { findShowPack } from './show-packs/index.js';
import { ensureDefaultShowPack } from './show-packs/default-pack.js';
import { SHOW_PACK_SLUGS, showPackHash, showPackLayout, showPackSlots } from './show-packs/show-pack.js';

const ORCHESTRATOR_LOCK_KEY = 'lock:wl:orchestrator';
const LOCK_TTL_MS = 30_000;
const IDLE_TICK_MS = 15_000;
// The gap between questions is bounded by this tick: at 5s a player could sit
// on a resolved question for five seconds with nothing happening. 1.5s keeps
// the round flowing while staying far above the engine's per-tick cost.
const LIVE_TICK_MS = 1_500;
const CREATION_HORIZON_MS = 24 * 60 * 60 * 1000;
const LIVE_STATUSES = new Set(['checkin', 'game_live', 'break', 'final_checkin', 'final_live']);
export const WL_MIN_FIELD = 2;

const WL_PAUSED_CANCEL_CONTENT = {
  titleEn: 'Weekend League is taking a break',
  titleKa: 'უიქენდის ლიგა დროებით შეჩერებულია',
  titleEs: 'La Weekend League se toma un descanso',
  titleTr: 'Weekend League ara veriyor',
  titlePt: 'A Weekend League vai fazer uma pausa',
  titleDe: 'Die Weekend League macht Pause',
  titleFr: 'La Weekend League fait une pause',
  titleId: "Weekend League sedang jeda",
  titleAr: "دوري نهاية الأسبوع في استراحة",
  titleIt: 'La Weekend League si prende una pausa',
  titleEl: 'Το Weekend League κάνει διάλειμμα',
  titleRu: 'Weekend League берёт паузу',
  bodyEn: "This weekend's event is cancelled while we rework the league. We'll let you know when it's back!",
  bodyKa: 'ამ შაბათ-კვირის ტურნირი გაუქმდა, სანამ ლიგას ვაახლებთ. დაბრუნებისას შეგატყობინებთ!',
  bodyEs: 'El evento de este fin de semana se cancela mientras renovamos la liga. ¡Te avisaremos cuando vuelva!',
  bodyTr: 'Ligi yenilerken bu hafta sonunun etkinliği iptal edildi. Geri döndüğünde haber vereceğiz!',
  bodyPt: 'O evento deste fim de semana foi cancelado enquanto reformulamos a liga. Avisaremos quando ela voltar!',
  bodyDe: 'Das Event an diesem Wochenende fällt aus, während wir die Liga überarbeiten. Wir sagen Bescheid, wenn sie zurück ist!',
  bodyFr: "L'événement de ce week-end est annulé pendant que nous retravaillons la ligue. On vous préviendra à son retour !",
  bodyId: "Acara akhir pekan ini dibatalkan sementara kami membenahi liga. Kami akan memberi tahu saat liga kembali!",
  bodyAr: "أُلغي حدث نهاية هذا الأسبوع ريثما نعيد تنظيم الدوري. سنخبرك عند عودته!",
  bodyIt: 'L’evento di questo fine settimana è annullato mentre rinnoviamo il campionato. Ti avviseremo quando ripartirà!',
  bodyEl: 'Η διοργάνωση αυτού του Σαββατοκύριακου ακυρώνεται όσο ανανεώνουμε τη λίγκα. Θα σε ενημερώσουμε όταν επιστρέψει!',
  bodyRu: 'Турнир в эти выходные отменён, пока мы перерабатываем лигу. Сообщим, когда она вернётся!',
};

let loopTimer: NodeJS.Timeout | null = null;
let tickInFlight = false;
let activeIo: QuizballServer | null = null;
let lastTickHadLive = false;

export function startWlOrchestrator(io: QuizballServer): void {
  activeIo = io;
  // With the launch flag off the loop still runs, but only for HOST-RUN test
  // events (a podcast night has no ops operator force-ticking it); every
  // other tournament stays force-tick only, exactly as before.
  scheduleNext(IDLE_TICK_MS);
  logger.info(
    { orchestration: config.WL_ORCHESTRATION_ENABLED },
    config.WL_ORCHESTRATION_ENABLED
      ? 'WL orchestrator started'
      : 'WL orchestrator started for host-run events only (WL_ORCHESTRATION_ENABLED=false)'
  );
}

export function getWlOrchestratorIo(): QuizballServer | null {
  return activeIo;
}

export function stopWlOrchestrator(): void {
  if (loopTimer) clearTimeout(loopTimer);
  loopTimer = null;
  activeIo = null;
}

function scheduleNext(delayMs: number): void {
  if (loopTimer) clearTimeout(loopTimer);
  loopTimer = setTimeout(() => {
    void loopTick().finally(() => {
      if (activeIo) scheduleNext(lastTickHadLive ? LIVE_TICK_MS : IDLE_TICK_MS);
    });
  }, delayMs);
  loopTimer.unref?.();
}

async function loopTick(): Promise<void> {
  if (tickInFlight || !activeIo) return;
  tickInFlight = true;
  try {
    await wlRunLockedTick(activeIo, { createWeekly: true, hostRunOnly: !config.WL_ORCHESTRATION_ENABLED });
  } catch (error) {
    logger.warn({ err: error }, 'WL orchestrator tick skipped');
  } finally {
    tickInFlight = false;
  }
}

/**
 * The ONE locked entrypoint — used by the loop, the ops force-tick and the
 * two-process harness. Returns false when the lock was not acquired.
 */
export async function wlRunLockedTick(
  io: QuizballServer,
  opts: { createWeekly?: boolean; hostRunOnly?: boolean } = {}
): Promise<boolean> {
  const token = await wlAcquireStrictLock(ORCHESTRATOR_LOCK_KEY, LOCK_TTL_MS);
  if (!token) return false;
  try {
    await wlOrchestratorTick(io, {
      ...opts,
      heartbeat: () => wlRenewStrictLock(ORCHESTRATOR_LOCK_KEY, token, LOCK_TTL_MS),
    });
    return true;
  } finally {
    await wlReleaseStrictLock(ORCHESTRATOR_LOCK_KEY, token);
  }
}

/**
 * One full reconcile pass. `heartbeat` is called between tournaments; a
 * false return means the lock is lost and the pass MUST stop (another
 * process owns the work now).
 */
export async function wlOrchestratorTick(
  io: QuizballServer,
  opts: { createWeekly?: boolean; hostRunOnly?: boolean; heartbeat?: () => Promise<boolean> } = {}
): Promise<void> {
  // The flag-off background loop: host-run test events only.
  const inScope = (t: { is_test: boolean; config: Record<string, unknown> | null }): boolean =>
    config.WL_ORCHESTRATION_ENABLED
    || (t.is_test && (!opts.hostRunOnly || wlIsHostRun(t.config)));
  const redisNow = await wlRedisNowMs();
  if (opts.createWeekly && config.WL_ORCHESTRATION_ENABLED && !config.WL_PAUSED) {
    await ensureUpcomingTournament(redisNow);
  }
  if (opts.createWeekly) {
    try {
      await ensureWeeklyHostRunEvent(redisNow);
    } catch (error) {
      logger.warn({ err: error }, 'WL weekly host-run event ensure failed');
    }
  }

  // With the launch flag off, ONLY test tournaments move — a force-tick can
  // never advance a real event through the stub engine.
  const activeAll = await wlOrchestratorRepo.listActive();
  const active = activeAll.filter(inScope);
  for (const tournament of active) {
    if (opts.heartbeat && !(await opts.heartbeat())) {
      logger.warn('WL orchestrator lock lost mid-pass; aborting');
      return;
    }
    try {
      await advanceTournament(io, tournament, redisNow);
    } catch (error) {
      logger.error({ err: error, tournamentId: tournament.id }, 'WL tournament advance failed');
    }
    try {
      await reconcileWaves(tournament);
    } catch (error) {
      logger.warn({ err: error, tournamentId: tournament.id }, 'WL wave reconcile failed');
    }
  }

  // Waves for RECENTLY TERMINAL tournaments too: a crash between the
  // cancelled CAS and its wave must heal on later passes even though the
  // row left listActive. Flag rule applies here as well.
  const recentTerminalAll = await wlOrchestratorRepo.listRecentlyTerminal(48);
  const recentTerminal = recentTerminalAll.filter(inScope);
  for (const t of recentTerminal) {
    if (opts.heartbeat && !(await opts.heartbeat())) {
      logger.warn('WL orchestrator lock lost mid-wave-reconcile; aborting');
      return;
    }
    try {
      await reconcileWaves(t);
    } catch (error) {
      logger.warn({ err: error, tournamentId: t.id }, 'WL terminal wave reconcile failed');
    }
  }

  // Outbox drain — includes TERMINAL tournaments with outstanding work.
  // Same flag rule as advancement: with orchestration disabled, only test
  // tournaments may produce side effects (waves, emissions, cursors).
  const pendingWorkAll = await wlEventsRepo.listTournamentsWithPendingWork();
  const pendingWork = config.WL_ORCHESTRATION_ENABLED
    ? pendingWorkAll
    : await filterTestTournamentIds(pendingWorkAll, opts.hostRunOnly === true);
  for (const tournamentId of pendingWork) {
    if (opts.heartbeat && !(await opts.heartbeat())) {
      logger.warn('WL orchestrator lock lost mid-drain; aborting');
      return;
    }
    try {
      await wlDeliverPending(io, tournamentId, opts.heartbeat);
      await wlDeliverSpectator(io, tournamentId);
    } catch (error) {
      if (error instanceof WlLockLostError) {
        logger.warn({ tournamentId }, 'WL orchestrator lock lost mid-delivery; aborting pass');
        return;
      }
      logger.error({ err: error, tournamentId }, 'WL outbox drain failed');
    }
  }

  // Cadence from POST-processing state, so entering a live phase speeds the
  // next pass up immediately.
  // Only rows this pass actually drives: an out-of-scope leftover test row
  // stuck in a live phase must not pin the loop to the fast cadence.
  const after = (await wlOrchestratorRepo.listActive()).filter(inScope);
  lastTickHadLive = after.some((t) => LIVE_STATUSES.has(t.status))
    || pendingWork.length > 0;
}

/**
 * Scoped advance+drain for one tournament (wl_tick hints + harness). Honors
 * the SAME gates as the loop: the launch flag (a persisted timer firing
 * after a restart must not advance a real tournament while orchestration is
 * disabled) and the strict lock (never racing the reconciler).
 */
export async function wlAdvanceOneTournament(io: QuizballServer, tournamentId: string): Promise<void> {
  const t0 = await wlOrchestratorRepo.getById(tournamentId);
  if (!t0) return;
  if (!config.WL_ORCHESTRATION_ENABLED && !t0.is_test) return;
  const token = await wlAcquireStrictLock(ORCHESTRATOR_LOCK_KEY, LOCK_TTL_MS);
  if (!token) return; // the lock holder's pass will cover this work
  try {
    await wlAdvanceOneLocked(io, tournamentId);
  } finally {
    await wlReleaseStrictLock(ORCHESTRATOR_LOCK_KEY, token);
  }
}

async function wlAdvanceOneLocked(io: QuizballServer, tournamentId: string): Promise<void> {
  const redisNow = await wlRedisNowMs();
  const t = await wlOrchestratorRepo.getById(tournamentId);
  if (!t) return;
  if (!['completed', 'cancelled', 'voided'].includes(t.status)) {
    try {
      await advanceTournament(io, t, redisNow);
    } catch (error) {
      logger.error({ err: error, tournamentId }, 'WL tournament advance failed');
    }
  }
  await wlDeliverPending(io, tournamentId);
  await wlDeliverSpectator(io, tournamentId);
}

function scheduleView(t: WlOrchestratorTournament): WlScheduleView {
  const cfg = wlConfigFrom(t.config);
  return {
    status: t.status,
    entryOpensAtMs: t.entry_opens_at ? Date.parse(t.entry_opens_at) : null,
    entryClosesAtMs: t.entry_closes_at ? Date.parse(t.entry_closes_at) : null,
    qualifierStartsAtMs: t.qualifier_starts_at ? Date.parse(t.qualifier_starts_at) : null,
    finalStartsAtMs: t.final_starts_at ? Date.parse(t.final_starts_at) : null,
    checkinWindowMs: cfg.checkin_window_ms,
  };
}

async function advanceTournament(
  io: QuizballServer,
  t: WlOrchestratorTournament,
  redisNow: number
): Promise<void> {
  if (t.status === 'scheduled') {
    await wlOrchestratorRepo.transition({
      tournamentId: t.id, from: 'scheduled', to: 'content_pending', redisTimeMs: redisNow,
    });
    t = await wlOrchestratorRepo.getById(t.id) ?? t;
  }
  if (t.status === 'content_pending') {
    const seeded = await getWlEngine(t).seedContent(t);
    if (seeded) {
      await wlOrchestratorRepo.transition({
        tournamentId: t.id, from: 'content_pending', to: 'ready', redisTimeMs: redisNow,
      });
      t = await wlOrchestratorRepo.getById(t.id) ?? t;
    }
  }

  const due = wlDueTransition(scheduleView(t), redisNow);
  if (due) {
    const moved = await wlOrchestratorRepo.transition({
      tournamentId: t.id, from: t.status, to: due, redisTimeMs: redisNow,
    });
    if (moved) t = await wlOrchestratorRepo.getById(t.id) ?? t;
  }

  // Roster bots can't win prizes and never touch the wallet — see wl-bots.ts.
  const botMinField = Number((t.config as Record<string, unknown> | null)?.['bot_fill_min_field'] ?? 0);
  // Show nights: this many bots on top of whoever registered (weak ones, see wl-bots.ts).
  const botExtra = Number((t.config as Record<string, unknown> | null)?.['bot_fill_extra'] ?? 0);
  const botsOn = botMinField > 0 || botExtra > 0;
  if (t.status === 'final_checkin' && botsOn) {
    const { wlBotFinalCheckin } = await import('./wl-bots.js');
    await wlBotFinalCheckin(t.id);
  }

  const view = scheduleView(t);
  if (
    t.status === 'checkin'
    && view.qualifierStartsAtMs != null
    && redisNow >= view.qualifierStartsAtMs
  ) {
    // Bot fill happens exactly ONCE, at the check-in CUTOFF: every human who
    // is coming has checked in, so the target can't be overshot by late
    // arrivals (bots are never removed once entered).
    if (botExtra > 0) {
      const { wlFillBotsToTarget } = await import('./wl-bots.js');
      await wlFillBotsToTarget(t.id, botExtra, { extra: true });
    } else if (botMinField > 0) {
      const { wlFillBotsToTarget } = await import('./wl-bots.js');
      await wlFillBotsToTarget(t.id, botMinField);
    }
    const checkedIn = await wlOrchestratorRepo.checkedInCount(t.id);
    if (checkedIn < WL_MIN_FIELD) {
      await wlOrchestratorRepo.transition({
        tournamentId: t.id, from: 'checkin', to: 'cancelled', redisTimeMs: redisNow,
        cancelledReason: 'not_enough_players',
        eventPayload: { checked_in: checkedIn },
      });
      // The cancellation wave is delivered by reconcileWaves (state-derived,
      // crash-resumable) — not fired inline here.
      return;
    }
    await getWlEngine(t).startQualifier(t, redisNow);
    return;
  }

  if (t.status === 'game_live' || t.status === 'break' || t.status === 'final_live') {
    // Before the game moves on: a cut or a final result must see the points a background check has just brought.
    await wlSettleSkyClaims(io, t.id, redisNow).catch((error) => {
      logger.warn({ err: error, tournamentId: t.id }, 'WL late Sky Shot answers failed');
    });
    await getWlEngine(t).advance(t, redisNow);
    if (botsOn && t.status !== 'break') {
      const { wlBotAnswerTick } = await import('./wl-bots.js');
      await wlBotAnswerTick(t.id).catch((error) => {
        logger.warn({ err: error, tournamentId: t.id }, 'WL bot answer tick failed');
      });
    }
    return;
  }

  if (
    t.status === 'final_checkin'
    && view.finalStartsAtMs != null
    && redisNow >= view.finalStartsAtMs
  ) {
    await getWlEngine(t).adjudicateFinalStart(t, redisNow);
  }
}

async function filterTestTournamentIds(ids: string[], hostRunOnly: boolean): Promise<string[]> {
  if (ids.length === 0) return ids;
  const rows = await sql<{ id: string }[]>`
    SELECT id FROM wl_tournaments
    WHERE id = ANY(${sql.array(ids)}::uuid[]) AND is_test = true
      AND (${!hostRunOnly} OR config ? 'host_email')
  `;
  return rows.map((r) => r.id);
}

/**
 * State-derived notification waves — idempotent and resumable: each pass
 * re-derives which waves a tournament OWES from its current status and
 * tops them up to candidate exhaustion. Crash anywhere ⇒ healed next pass.
 */
async function reconcileWaves(t: WlOrchestratorTournament): Promise<void> {
  // Host-run events (podcast night) send nothing: their "kickoff" is a 30s
  // countdown the hosts start live, so time-to-kickoff reminders would all
  // fire at once, and Weekend League copy doesn't fit them anyway.
  if (wlIsHostRun(t.config)) return;
  // Paused: no invitations or reminders for a real event awaiting its ops
  // cancel; terminal waves (the cancellation notice) still go out.
  if (config.WL_PAUSED && !t.is_test && !['completed', 'cancelled', 'voided'].includes(t.status)) return;
  const {
    wlEnsureStartedWave, wlNotifyEntrants, wlEmailEntrants,
    CHECKIN_OPEN_CONTENT, FINAL_CHECKIN_CONTENT,
    REMINDER_1H_CONTENT, REMINDER_30M_CONTENT,
    qualifiedContent, finalReminder30mContent,
  } = await import('./wl-notifications.js');
  // Kickoff reminders: T-60 and T-30 before the qualifier, to registered
  // participants, in-app always + email when a provider is configured.
  // Window-gated (not point-in-time) so a restart inside the window still
  // delivers, and a compressed test event naturally fires only the waves
  // whose windows exist. Recipient-idempotent, so re-running is free.
  // Entry-opened announcement to QP-qualified non-entrants (real events
  // only — a sandbox event must not email the whole qualified base).
  // Throttled to one scan per 10 minutes: the qualified-population GROUP BY
  // over the QP ledger is too heavy for every reconciler pass, and a
  // 10-minute lag for a newly qualified player's announcement is invisible.
  // Late qualifiers keep getting picked up all week (no done-flag).
  if (!t.is_test && t.status === 'entry_open') {
    let due = false;
    try {
      const { wlRedis } = await import('./wl-redis.js');
      due = (await wlRedis().set(`wl:entrywave:${t.id}`, '1', { NX: true, PX: 600_000 })) === 'OK';
    } catch { /* Redis down → try again next pass */ }
    if (due) {
      const { wlNotifyQualifiedEntryOpen } = await import('./wl-notifications.js');
      const cfg = (t.config ?? {}) as Record<string, unknown>;
      const target = Number(cfg['qp_target']);
      await wlNotifyQualifiedEntryOpen(t.id, Number.isFinite(target) && target > 0 ? target : 200);
    }
  }
  const qualifierStartMs = t.qualifier_starts_at ? Date.parse(String(t.qualifier_starts_at)) : NaN;
  const preGame = ['ready', 'entry_open', 'entry_closed', 'checkin'].includes(t.status);
  if (preGame && Number.isFinite(qualifierStartMs)) {
    const untilStart = qualifierStartMs - Date.now();
    const reminderStates = ['entered', 'playing'];
    // TEST events never send EMAIL. A load test signs up hundreds of synthetic
    // users with real addresses, and a compressed test event fires its "1 hour
    // to kickoff" reminder seconds after creation — one 500-player fleet run
    // burned an entire day's Resend quota. In-app waves still fire so the
    // notification path stays testable.
    const mayEmail = !t.is_test;
    if (untilStart > 0 && untilStart <= 60 * 60_000) {
      await wlNotifyEntrants(t.id, 'reminder_1h', REMINDER_1H_CONTENT, reminderStates);
      if (mayEmail) await wlEmailEntrants(t.id, 'reminder_1h', REMINDER_1H_CONTENT, reminderStates);
    }
    if (untilStart > 0 && untilStart <= 30 * 60_000) {
      await wlNotifyEntrants(t.id, 'reminder_30m', REMINDER_30M_CONTENT, reminderStates);
      if (mayEmail) await wlEmailEntrants(t.id, 'reminder_30m', REMINDER_30M_CONTENT, reminderStates);
    }
  }
  const inPlay = ['checkin', 'game_live', 'break', 'qualifier_done', 'final_checkin', 'final_live']
    .includes(t.status);
  if (!t.is_test && inPlay) {
    await wlEnsureStartedWave(t.id);
  }
  // Test events notify ENTRANTS ONLY — the admin/harness sandbox must never
  // blast the broad started audience, but a joined tester still gets the
  // real notification experience at check-in.
  if (t.is_test && inPlay) {
    await wlNotifyEntrants(t.id, 'checkin_open', CHECKIN_OPEN_CONTENT, ['entered', 'playing', 'finalist']);
  }
  // Finalists (real and test): you're through — and when the final window
  // opens, confirm the seat. Tiny audiences, recipient-idempotent. The
  // congrats gets an EMAIL leg too (2026-08-09: 6/28 finalists no-showed the
  // final; in-app alone doesn't reach players who close the tab Saturday).
  const finalStartMs = t.final_starts_at ? Date.parse(String(t.final_starts_at)) : NaN;
  const checkinWindowMs = wlConfigFrom(t.config).checkin_window_ms;
  if (['qualifier_done', 'final_checkin', 'final_live'].includes(t.status)) {
    const qualified = qualifiedContent(finalStartMs, checkinWindowMs);
    await wlNotifyEntrants(t.id, 'qualified', qualified, ['finalist']);
    if (!t.is_test) await wlEmailEntrants(t.id, 'qualified', qualified, ['finalist']);
  }
  // T-30 before the final: window-gated like the Saturday reminders, so a
  // restart inside the window still delivers.
  if (['qualifier_done', 'final_checkin'].includes(t.status) && Number.isFinite(finalStartMs)) {
    const untilFinal = finalStartMs - Date.now();
    if (untilFinal > 0 && untilFinal <= 30 * 60_000) {
      const reminder = finalReminder30mContent(finalStartMs, checkinWindowMs);
      await wlNotifyEntrants(t.id, 'final_reminder_30m', reminder, ['finalist']);
      if (!t.is_test) await wlEmailEntrants(t.id, 'final_reminder_30m', reminder, ['finalist']);
    }
  }
  if (t.status === 'final_checkin') {
    await wlNotifyEntrants(t.id, 'final_checkin_open', FINAL_CHECKIN_CONTENT, ['finalist']);
  }
  if (t.status === 'cancelled') {
    await wlNotifyEntrants(t.id, 'cancelled', config.WL_PAUSED ? WL_PAUSED_CANCEL_CONTENT : {
      titleEn: 'Weekend League cancelled',
      titleKa: 'უიქენდის ლიგა გაუქმდა',
      bodyEn: 'Not enough players checked in this week. See you next Saturday!',
      bodyKa: 'ამ კვირას საკმარისმა მოთამაშემ ვერ გაიარა ჩექინი. შეხვედრამდე მომავალ შაბათს!',
      titleEs: 'Weekend League cancelada',
      titleTr: 'Weekend League iptal edildi',
      titlePt: 'Weekend League cancelada',
      titleDe: 'Weekend League abgesagt',
      titleFr: 'Weekend League annulée',
      titleId: "Weekend League dibatalkan",
      titleAr: "أُلغي دوري نهاية الأسبوع",
      titleIt: 'Weekend League annullata',
      titleEl: 'Το Weekend League ακυρώθηκε',
      bodyEs: 'Esta semana no confirmaron suficientes jugadores. ¡Nos vemos el próximo sábado!',
      bodyTr: 'Bu hafta yeterli oyuncu giriş yapmadı. Gelecek cumartesi görüşmek üzere!',
      bodyPt: 'Não tivemos jogadores suficientes confirmados nesta semana. Até sábado que vem!',
      bodyDe: 'Diese Woche haben sich nicht genug Spieler eingecheckt. Bis nächsten Samstag!',
      bodyFr: 'Pas assez de joueurs ont fait leur check-in cette semaine. Rendez-vous samedi prochain !',
      bodyId: "Pekan ini, jumlah pemain yang check-in belum cukup. Sampai jumpa Sabtu depan!",
      bodyAr: "لم يؤكد عدد كافٍ من اللاعبين حضورهم هذا الأسبوع. نلتقي السبت المقبل!",
      bodyIt: 'Questa settimana non ci sono stati abbastanza check-in. Ci vediamo sabato prossimo!',
      bodyEl: 'Αυτή την εβδομάδα δεν έκαναν check-in αρκετοί παίκτες. Τα λέμε το επόμενο Σάββατο!',
      titleRu: 'Weekend League отменена',
      bodyRu: 'На этой неделе отметилось недостаточно игроков. До следующей субботы!',
    }, ['entered', 'playing', 'cancelled']);
  }
}

const HOST_RUN_SLUG = SHOW_PACK_SLUGS[0];
/** Weak bots added on top of the registered players at each show night's kickoff. */
const WL_SHOW_BOTS = 35;
/** The show is Sky Shot: every answer is typed, so each question stays open this long. */
export const WL_SHOW_QUESTION_TIME_MS = 25_000;

/**
 * Orshabatoba: there is always an upcoming show to register for. Each Monday's
 * event opens as soon as the previous show night finishes (at the latest Monday
 * 00:00 Georgian) and stays open until the host presses Start (a Monday
 * cancelled ahead of time is skipped); the show airs at
 * 22:00 and the hosts start the game whenever they like during it. An earlier week's
 * event the host never started is cancelled first, so it can't outrank the
 * new one. A unique index on (event_slug, event_date) keeps this to one row
 * per week even if two processes race here.
 */
async function ensureWeeklyHostRunEvent(nowMs: number): Promise<void> {
  const hostEmail = config.WL_HOST_EVENT_EMAIL;
  if (!hostEmail || !hostEmail.includes('@')) return;
  // Once this Monday's show has finished, the next Monday's event opens for registration right away; a Monday whose
  // show was already finished or cancelled (even ahead of time) is skipped, so registration never stays shut.
  const finished = new Set<string>();
  let week = wlHostRunUpcoming(nowMs, finished);
  // Walk every finished Monday, however many: each pass adds a new date, and there are only so many rows.
  for (;;) {
    const row = await wlOrchestratorRepo.getHostRunEvent(HOST_RUN_SLUG, week.eventDate);
    if (!row || !['completed', 'cancelled', 'voided'].includes(row.status)) break;
    finished.add(week.eventDate);
    week = wlHostRunUpcoming(nowMs, finished);
  }
  for (const stale of await wlOrchestratorRepo.listStaleHostRun(HOST_RUN_SLUG, week.eventDate)) {
    await wlOrchestratorRepo.transition({
      tournamentId: stale.id, from: stale.status, to: 'cancelled', redisTimeMs: nowMs,
      cancelledReason: 'host_run_not_started', onlyIfNotStarted: true,
    });
  }
  const existing = await wlOrchestratorRepo.getHostRunEvent(HOST_RUN_SLUG, week.eventDate);
  if (existing) {
    // An event opened before the show's clock changed gets today's value, as long as the host has not pressed Start.
    await wlOrchestratorRepo.setHostRunQuestionTime(existing.id, WL_SHOW_QUESTION_TIME_MS);
    await ensureShowNightPack(existing.id, week.eventDate);
    return;
  }

  const created = await wlOrchestratorRepo.createWithInitialEvent({
    weekKey: null,
    isTest: true,
    config: buildWlConfig({
      launch_edition: true,
      free_entry: true,
      qp_target: 0,
      question_time_ms: WL_SHOW_QUESTION_TIME_MS,
      dispatch_lead_ms: 3_000,
      break_ms: 45_000,
      checkin_window_ms: 600_000,
      spectator_delay_ms: 1_000,
      bot_fill_min_field: 0,
      bot_fill_extra: WL_SHOW_BOTS,
      reward_payout: false,
      single_game: true,
      host_email: hostEmail,
      event_slug: HOST_RUN_SLUG,
      event_date: week.eventDate,
      scheduled_at: wlHostRunShowAt(week.eventDate),
    }),
    entryOpensAt: new Date(week.entryOpensAtMs),
    entryClosesAt: new Date(week.entryClosesAtMs),
    qualifierStartsAt: null,
    finalStartsAt: null,
    redisTimeMs: nowMs,
  });
  if (created) {
    logger.info({ eventDate: week.eventDate, tournamentId: created.id }, 'WL weekly host-run event created');
    await ensureShowNightPack(created.id, week.eventDate);
  }
}

/**
 * The show night's questions: the stored pack, and when nobody stored one, the default Sky Shot pack built from the
 * question library. A failure to build the default must never keep a stored pack from loading.
 */
async function ensureShowNightPack(tournamentId: string, eventDate: string): Promise<void> {
  await ensureDefaultShowPack(HOST_RUN_SLUG, eventDate).catch((error) => {
    logger.warn({ err: error, tournamentId, eventDate }, 'WL show: default pack could not be built');
  });
  await applyWeeklyShowPack(tournamentId, eventDate);
}

/**
 * The Monday's hand-written pack (wl_show_packs), if one is stored: loaded
 * into the event before the bank draw, and re-loaded whenever the stored pack
 * changes — but never once the host has pressed Start.
 */
export async function applyWeeklyShowPack(tournamentId: string, eventDate: string): Promise<void> {
  const pack = await findShowPack(HOST_RUN_SLUG, eventDate);
  if (!pack) return;
  const applied = await wlOrchestratorRepo.applyShowPack({
    tournamentId,
    slots: showPackSlots(pack),
    layout: showPackLayout(pack),
    hash: showPackHash(pack),
  });
  if (applied) {
    logger.warn({ tournamentId, eventDate, rounds: pack.rounds.length }, 'WL show pack loaded');
  }
}

/**
 * Create the current-or-next applicable weekly event once its ENTRY OPEN is
 * inside the horizon. The calendar function owns week attribution (Sunday
 * belongs to the ongoing event; only a final that already started rolls to
 * next Saturday) — a Thursday-evening or weekend deploy bootstraps the
 * ongoing week instead of skipping to the next one.
 */
async function ensureUpcomingTournament(nowMs: number): Promise<void> {
  const schedule = wlUpcomingEventSchedule(nowMs);
  if (schedule.entryOpensAtMs > nowMs + CREATION_HORIZON_MS) return;
  const existing = await wlOrchestratorRepo.getByWeekKey(schedule.weekKey);
  if (existing) return;

  const created = await wlOrchestratorRepo.createWithInitialEvent({
    weekKey: schedule.weekKey,
    isTest: false,
    config: buildWlConfig({ launch_edition: true }),
    entryOpensAt: new Date(schedule.entryOpensAtMs),
    entryClosesAt: new Date(schedule.entryClosesAtMs),
    qualifierStartsAt: new Date(schedule.qualifierStartsAtMs),
    finalStartsAt: new Date(schedule.finalStartsAtMs),
    redisTimeMs: nowMs,
  });
  if (created) {
    logger.info({ weekKey: schedule.weekKey, tournamentId: created.id }, 'WL weekly tournament created');
  }
}
