import { rollout, rolloutKey } from './modules/auth/jwks-rollout.js';
import { monitorReplicas } from './core/replica-monitor.js';
import { startStallRecorder } from './core/stall-recorder.js';
import { getRedisClient as replicaRedis } from './realtime/redis.js';
import { startPartyRewardReconciler, stopPartyRewardReconciler } from './realtime/party-reward-reconciler.js';
import { startMobilePushWorker,stopMobilePushWorker } from './modules/notifications/mobile-push.worker.js';
import { startGuestJourneyWorker, stopGuestJourneyWorker } from './modules/guest/guest-journey.worker.js';
import { startPartnerDeliveryWorker, stopPartnerDeliveryWorker } from './modules/partners/delivery/worker.js';
import { getScoreDeliveryHealth } from './modules/partners/delivery/deliveries.js';
import { registerScoreDeliveryStatus } from './modules/partners/partner-status.js';
import { startRegisteredMemberCountWorker, stopRegisteredMemberCountWorker } from './modules/analytics/registered-members.worker.js';
import { startAnalyticsBoardWarmer, stopAnalyticsBoardWarmer } from './modules/analytics-board/index.js';
import { startAudienceWorker, stopAudienceWorker } from './modules/audience/index.js';
import { startPlayerEventsWorker, stopPlayerEventsWorker } from './modules/player-events/player-events.worker.js';
import { startTableDerbyStatsSync, stopTableDerbyStatsSync } from './modules/partner-stats/index.js';
import { startHqLinkedGuestWorker, stopHqLinkedGuestWorker } from './modules/hq/index.js';
import { startAnswerSeat } from './modules/open-answers/open-answers.seat.js';
import { startGuestDaysTimer, stopGuestDaysTimer } from './modules/daily-challenges/guest-days.maker.js';
import { startLocalQuestionsTimer, stopLocalQuestionsTimer } from './modules/daily-challenges/local-questions.js';
import { startCountryPlaysLoop, startGameBuildLoop, startMakerSwitches, startReportsLoop, startShowPackLoop, startTryAgainLoop, stopCountryPlaysLoop, stopGameBuildLoop, stopReportsLoop, stopShowPackLoop, stopTryAgainLoop } from './modules/harness/index.js';
import { marketMixService } from './modules/markets/index.js';
import { startPartnerJanitor, stopPartnerJanitor } from './modules/partners/partner-janitor.js';
import { startAdsSettlementWorker, stopAdsSettlementWorker } from './modules/ads/index.js';
import { startPartnerDailiesSweeper, stopPartnerDailiesSweeper } from './modules/partners/games/dailies/daily-sweeper.js';
import { startQuizBoardSweeper, stopQuizBoardSweeper } from './modules/partners/games/quiz-board/index.js';
import { startPartnerRtgMinesSweeper, stopPartnerRtgMinesSweeper } from './modules/partners/games/road-to-goal/partner-rtg-mines.sweeper.js';
import { startPartnerGuessTheGoalSweeper, stopPartnerGuessTheGoalSweeper } from './modules/partners/games/guess-the-goal/index.js';
import { startPartnerFakeFactSweeper, stopPartnerFakeFactSweeper } from './modules/partners/games/fake-fact/index.js';
import { startPartnerCardDetectiveSweeper, stopPartnerCardDetectiveSweeper } from './modules/partners/games/card-detective/index.js';
import { startGuestSweeper, stopGuestSweeper } from './modules/guest/index.js';
import { startRoadToGoalSweeper, stopRoadToGoalSweeper, startRoadToGoalBots, stopRoadToGoalBots } from './modules/road-to-goal/index.js';
import { startSquadSpinSweeper, stopSquadSpinSweeper, startSquadSpinBots, stopSquadSpinBots } from './modules/squad-spin/index.js';
import { stopContentGapsRecorder } from './modules/content-gaps/content-gaps.recorder.js';
import { startContentGapsSweeper, stopContentGapsSweeper } from './modules/content-gaps/content-gaps.sweeper.js';
import { stopAppTelemetry } from './modules/app-telemetry/app-telemetry.queue.js';
import { startAppTelemetrySweeper, stopAppTelemetrySweeper } from './modules/app-telemetry/app-telemetry.sweeper.js';
import { startItemOwnershipSweeper, stopItemOwnershipSweeper } from './modules/items/items.ownership.js';
import { startAllItemsSweeper, stopAllItemsSweeper } from './modules/store/all-items.js';
import { startRealMoneyReconciler, stopRealMoneyReconciler } from './modules/store/real-money.reconcile.js';
import { startTriviaMinesSweeper, stopTriviaMinesSweeper, startTriviaMinesBots, stopTriviaMinesBots } from './modules/trivia-mines/index.js';
import { startFreeKicksSweeper, stopFreeKicksSweeper, startFreeKicksBots, stopFreeKicksBots } from './modules/free-kicks/index.js';
import { startBuscaminasReadinessCheck } from './modules/buscaminas/index.js';
import { startPistasReadinessCheck } from './modules/pistas/index.js';
import { startUltimoReadinessCheck } from './modules/ultimo/index.js';
import { startSharedPlayerDailyReadinessCheck } from './modules/shared-player-daily/shared-player-daily.service.js';
import { startSharedPlayerDailySweep } from './modules/shared-player-daily/shared-player-daily.countries.js';
import { startSkyShotLearner } from './modules/sky-shot/sky-shot.learn.js';
import { startSkyShotReadinessCheck } from './modules/sky-shot/sky-shot.service.js';
import { startNameChainDailyReadinessCheck } from './modules/name-chain-daily/name-chain-daily.service.js';
import { startTenableDailyReadinessCheck } from './modules/tenable-daily/tenable-daily.service.js';
import { startDarts501ReadinessCheck } from './modules/darts501-daily/darts501-daily.service.js';
import { startDraftReadinessCheck } from './modules/draft/draft-daily.service.js';
import { startMinutoReadinessCheck } from './modules/minuto/index.js';
import { startFootballRaceReadinessCheck } from './modules/football-race/index.js';
import { startCodenamesReadinessCheck } from './modules/codenames/index.js';
import { startDatoFalsoReadinessCheck } from './modules/dato-falso/index.js';
import { startConexionesReadinessCheck } from './modules/conexiones/index.js';
import { startNewGamesReadinessCheck } from './modules/new-games/new-games.service.js';
import { warmRaceTournaments } from './modules/room/games/football-race/football-race.releases.js';
import { isRoomGameEnabled } from './modules/room/room.config.js';
import { dailyBoardWarmer } from './modules/grid-daily/grid-daily.warm.js';
import { countryBoardsToWarm } from './modules/grid-daily/grid-daily.countries.js';
import { gridDailyContent } from './modules/grid-daily/grid-daily.service.js';
import { startGridDailyReadinessCheck } from './modules/grid-daily/index.js';
import { startFootballerNamesLoader } from './modules/footballers/footballers.names.loader.js';
import { warmFootballGridNamesakes } from './modules/football-grid/football-grid-namesakes.js';
import { footballGridJudge, footballGridJudgeWarmer } from './modules/football-grid/football-grid-judge.service.js';
import { warmGridRoster } from './modules/football-grid/football-grid-typeahead.controller.js';
import { overlaysForStart } from './modules/wordgame-daily/wordgame-daily.shared.js';
import { registerReadinessGate, registerWarmup, untilLoaded } from './core/readiness.js';
import { countryDailySwitches } from './modules/daily/daily.countries.settings.js';
import { createServer } from 'http';
import { startSeason3FeedbackWorker, stopSeason3FeedbackWorker } from './modules/feedback/season3.service.js';
import { startRewards, stopRewards } from './modules/rewards/rewards.ranked.js';
import { startDailyAttemptSweeper, stopDailyAttemptSweeper } from './modules/daily-challenges/verified/attempt.service.js';
import { stopWlRewardsWorker } from './modules/weekend-league/wl-rewards.js';
import { createApp } from './app.js';
import { config } from './core/config.js';
import { startContentFreshnessCheck } from './core/content-freshness.js';
import { startAllowedWords } from './modules/questions/broken-words.allowed.js';
import { logger } from './core/logger.js';
import { shutdownLokiLogStream } from './core/loki.js';
import { shutdownTelemetry } from './core/otel.js';
import {
  dbPoolStats,
  disconnectDb,
  withDbWatchdogProbe,
} from './db/index.js';
import { DbWatchdog } from './db/watchdog.js';
import {
  handOverZoneMatchBots,
  initSocketServer,
  socketWorkPending,
  stopPartnerRankedRealtime,
  stopRealtimeLoops,
  stopSharedWork,
} from './realtime/socket-server.js';
import { closeToPlayers, handOverPlayers, handoverPlan } from './realtime/server-handover.js';
import { retireServer, startServingHeartbeat } from './realtime/serving-servers.js';
import { closeRedisClients, SUBSCRIBER_QUIT_MS } from './realtime/redis.js';
import { shutdownAnalyticsEvents, shutdownPostHog } from './core/analytics.js';
import { startAiFriendResponder, stopAiFriendResponder } from './modules/friends/ai-friend-responder.service.js';
import {
  startBotChallengeResponder,
  stopBotChallengeResponder,
} from './modules/lobbies/bot-challenge-responder.service.js';
import { startBotRenameWorker, stopBotRenameWorker } from './modules/bots/bot-rename.service.js';
import {
  startDailyComebackReminderWorker,
  stopDailyComebackReminderWorker,
} from './modules/daily-challenges/daily-comeback-reminders.worker.js';
import {
  startRetentionEmailWorker,
  stopRetentionEmailWorker,
} from './modules/retention-email/retention-email.worker.js';

// Until every gate below is registered: the socket server starts its loops before that.
let booted = false;
registerReadinessGate('boot', () => booted);
const app = createApp(monitorReplicas(replicaRedis, dbPoolStats));
const httpServer = createServer(app);
const io = await initSocketServer(httpServer);
if (config.NODE_ENV !== 'local' && config.SUPABASE_URL && !config.SUPABASE_JWKS_URL) {
  rollout.start(replicaRedis, rolloutKey(config.NODE_ENV, config.SUPABASE_URL));
}

// Node's 5s keep-alive default is shorter than the Railway edge proxy's
// connection-reuse window: the proxy can send a request down a connection the
// app is simultaneously closing, surfacing as sporadic 502/ECONNRESET at the
// edge. Outlive the proxy's idle timeout so the proxy always closes first.
httpServer.keepAliveTimeout = 75_000;
httpServer.headersTimeout = 80_000;

const server = httpServer.listen(config.PORT, () => {
  logger.info(
    {
      port: config.PORT,
      env: config.NODE_ENV,
    },
    `Server started on port ${config.PORT} with Socket.IO`
  );
  startServingHeartbeat();
});
startAiFriendResponder();
startGuestSweeper();
startGuestJourneyWorker();
// Idle until PARTNER_FREECROCO_CONFIG carries Freecroco's score-events webhook.
startPartnerDeliveryWorker();
registerScoreDeliveryStatus(async () => ({ ...(await getScoreDeliveryHealth()), measuredAt: new Date() }));
startRegisteredMemberCountWorker();
startAudienceWorker();
startPlayerEventsWorker();
startAnalyticsBoardWarmer();
// Idle until TD_STATS_DATABASE_URL is set: Table Derby's player counts into partner_daily_stats.
startTableDerbyStatsSync();
startHqLinkedGuestWorker();
startShowPackLoop();
startMakerSwitches();
startAnswerSeat();
for (const game of ['zone_match', 'quiz', 'free_kicks', 'daily_challenges']) marketMixService.warm(game);
startReportsLoop();
startCountryPlaysLoop();
// Questions whose check broke off go through it again.
startTryAgainLoop();
startLocalQuestionsTimer();
registerReadinessGate('country-days', countryDailySwitches.loaded);
void untilLoaded(async () => { await countryDailySwitches.get(); return countryDailySwitches.loaded(); });
startGuestDaysTimer();
startGameBuildLoop();
startPartnerJanitor();
startAdsSettlementWorker();
startPartnerDailiesSweeper();
startQuizBoardSweeper();
startPartnerRtgMinesSweeper();
startPartnerGuessTheGoalSweeper();
startPartnerFakeFactSweeper();
startPartnerCardDetectiveSweeper();
startRoadToGoalSweeper();
startRoadToGoalBots();
startSquadSpinSweeper();
startContentGapsSweeper();
startAppTelemetrySweeper();
startItemOwnershipSweeper();
startAllItemsSweeper();
startRealMoneyReconciler();
startSquadSpinBots();
startTriviaMinesSweeper();
startPartyRewardReconciler();
startTriviaMinesBots();
startFreeKicksSweeper();
startFreeKicksBots();
// Both no-op when PERSISTENT_BOTS_ENABLED is off (checked inside each start).
startBotChallengeResponder();
startBotRenameWorker();
startDailyComebackReminderWorker();
startMobilePushWorker();
startRetentionEmailWorker();
startSeason3FeedbackWorker();
startRewards();
startDailyAttemptSweeper();
// Loads the Buscaminas days in the background; warns once if none are seeded.
startBuscaminasReadinessCheck();
// Same for the Pistas futboleras days.
startPistasReadinessCheck();
startUltimoReadinessCheck();
startSkyShotReadinessCheck();
startSkyShotLearner();
startSharedPlayerDailySweep();
registerWarmup('shared-player-daily', startSharedPlayerDailyReadinessCheck());
registerWarmup('name-chain-daily', startNameChainDailyReadinessCheck());
startFootballerNamesLoader();
registerWarmup('word-game-overlays', overlaysForStart('ar').then(() => undefined));
registerWarmup('tenable-daily', startTenableDailyReadinessCheck());
registerWarmup('darts501-daily', startDarts501ReadinessCheck());
startDraftReadinessCheck();
startMinutoReadinessCheck();
startFootballRaceReadinessCheck();
startCodenamesReadinessCheck();
startDatoFalsoReadinessCheck();
startConexionesReadinessCheck();
startNewGamesReadinessCheck();
// A room match must never wait on a cold release load under its lock: load the enabled release at boot.
if (isRoomGameEnabled('football_race')) {
  void warmRaceTournaments().then(
    (n) => logger.info({ tournaments: n }, 'Football Horserace release loaded'),
    (error: unknown) => logger.warn({ err: error }, 'Football Horserace release could not be loaded at boot'),
  );
}
startGridDailyReadinessCheck();
// Grid typos are vetoed against every footballer's name once this lands: start loading it now, not on the first answer.
warmFootballGridNamesakes();
// The active shared judge version too, and whichever version is activated later (polled): the first answer after a
// deploy or an activation must not pay a multi-second load. In the background; answers work cold meanwhile.
footballGridJudgeWarmer.start();
// Join the existing first check before starting another large Grid query.
const warmBoards = dailyBoardWarmer({
  version: footballGridJudgeWarmer.warmedVersion,
  days: () => gridDailyContent.get(),
  countries: () => countryBoardsToWarm(),
  load: (id, version) => footballGridJudge.getJudgedBoard(id, version),
  failed: (err) => logger.warn({ err }, 'Grid daily board prefetch failed'),
});
registerWarmup('grid-roster', footballGridJudgeWarmer.check().then(warmGridRoster).then(async () => {
  const started = performance.now();
  await warmBoards();
  logger.info({ ms: Math.round(performance.now() - started) }, 'Grid daily board prefetch finished');
  setInterval(() => { void warmBoards(); }, 300_000).unref();
}));
// Startup readiness: a new deployment takes traffic once that first warm-up settled (warm, nothing active or failed),
// within the shared readiness cap, so players do not pay the load after a deploy (Railway checks it at deploy time only).
registerReadinessGate('football-grid-judge', () => footballGridJudgeWarmer.isFirstCheckSettled());
booted = true;

const dbWatchdog = new DbWatchdog({
  probe: () => withDbWatchdogProbe(async (tx) => {
    await tx.unsafe('SELECT 1');
  }, 2_000, Math.max(500, config.DB_WATCHDOG_TIMEOUT_MS - 500)),
  intervalMs: config.DB_WATCHDOG_INTERVAL_MS,
  timeoutMs: config.DB_WATCHDOG_TIMEOUT_MS,
  maxFailures: config.DB_WATCHDOG_FAILURES,
  onFailure: (error, failures, maxFailures) => {
    logger.error(
      { error, failures, maxFailures, pool: dbPoolStats() },
      'Database watchdog probe failed'
    );
  },
  onRecovery: (previousFailures) => {
    logger.info({ previousFailures, pool: dbPoolStats() }, 'Database watchdog recovered');
  },
  onFatal: (error) => {
    logger.fatal(
      { error, pool: dbPoolStats() },
      'Database pool is unrecoverable; exiting so Railway replaces this replica'
    );
    process.exit(1);
  },
});

if (config.NODE_ENV !== 'local' && config.DB_WATCHDOG_ENABLED) {
  dbWatchdog.start();
}
startContentFreshnessCheck();
startAllowedWords();

// Names what makes this server stand still. It begins once the loading at start, which is known to be busy, is over.
if (config.NODE_ENV !== 'local' && config.STALL_RECORDER_ENABLED) {
  setTimeout(() => { startStallRecorder(); }, 3 * 60_000).unref();
}

// Graceful shutdown: hand the players over, let local work run out, then close from the outside in.
// scripts/chaos/deploy-handover.ts plays a deploy against real servers.
const SHUTDOWN_GRACE_MS = Math.max(10, Number(process.env.RAILWAY_DEPLOYMENT_DRAINING_SECONDS) || 0) * 1000;
let shuttingDown = false;

/** The steps below add up to 36 s when every one of them is stuck; a shorter grace period shortens them all. */
const CLOSE_SCALE = Math.min(1, (handoverPlan(SHUTDOWN_GRACE_MS).closeMs - 2_000) / 36_000);

/** Waits for the work, but not for ever: one stuck step must not cost the ones after it. */
const bounded = async (step: string, fullMs: number, work: Promise<unknown>, atLeastMs = 0): Promise<void> => {
  const ms = Math.round(Math.max(fullMs * CLOSE_SCALE, atLeastMs));
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<'late'>((resolve) => { timer = setTimeout(() => resolve('late'), ms); });
  const result = await Promise.race([work.catch((error) => logger.error({ error, step }, 'Shutdown cleanup step failed')), late]);
  clearTimeout(timer);
  if (result === 'late') logger.warn({ step, ms, socketWork: socketWorkPending(), pool: dbPoolStats() }, 'Shutdown step took too long; going on without it');
};

const allOf = (work: unknown[]): Promise<void> => Promise.allSettled(work).then((results) => {
  for (const result of results) {
    if (result.status === 'rejected') logger.error({ error: result.reason }, 'Shutdown cleanup step failed');
  }
});

/** Players are gone by then. A request the pooler lost the answer to never ends, and would hold the server until the deadline. */
const WORK_WAIT_MS = 60_000;

/** Socket work and the database both idle for a second. */
const workFinished = async (stillWanted: () => boolean): Promise<void> => {
  for (let idleTicks = 0; idleTicks < 5 && stillWanted();) {
    const db = dbPoolStats();
    idleTicks = socketWorkPending() || io.sockets.sockets.size + db.inflight + db.queued > 0 ? 0 : idleTicks + 1;
    await new Promise((resolve) => { setTimeout(resolve, 200); });
  }
};

const shutdown = async (signal: string) => {
  // The platform and a person may both send one, and more than once.
  if (shuttingDown) return;
  shuttingDown = true;
  const startedAt = Date.now();
  let phase = 'handover';
  logger.info({ signal, graceMs: SHUTDOWN_GRACE_MS }, 'Received shutdown signal');
  setTimeout(() => {
    logger.error({ phase, pool: dbPoolStats() }, 'Shutdown did not finish in time; exiting');
    void shutdownLokiLogStream().finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 1_000);
  }, SHUTDOWN_GRACE_MS - 2_000);

  stopRoadToGoalBots();
  stopSquadSpinBots();
  stopTriviaMinesBots();
  stopFreeKicksBots();
  // Background work moves to the other servers at once; games keep running here until their players are gone.
  stopShowPackLoop();
  stopReportsLoop();
  stopCountryPlaysLoop();
  stopTryAgainLoop();
  stopLocalQuestionsTimer();
  stopGuestDaysTimer();
  stopGameBuildLoop();
  const workersStopped = allOf([
    stopAiFriendResponder(),
    stopGuestSweeper(),
    stopGuestJourneyWorker(),
    stopPartnerDeliveryWorker(),
    stopRegisteredMemberCountWorker(),
    stopAudienceWorker(),
    stopPlayerEventsWorker(),
    stopAnalyticsBoardWarmer(),
    stopTableDerbyStatsSync(),
    stopHqLinkedGuestWorker(),
    stopPartnerJanitor(),
    stopAdsSettlementWorker(),
    stopPartnerDailiesSweeper(),
    stopQuizBoardSweeper(),
    stopPartnerRtgMinesSweeper(),
    stopPartnerGuessTheGoalSweeper(),
    stopPartnerFakeFactSweeper(),
    stopPartnerCardDetectiveSweeper(),
    stopRoadToGoalSweeper(),
    stopSquadSpinSweeper(),
    stopTriviaMinesSweeper(),
    stopPartyRewardReconciler(),
    stopFreeKicksSweeper(),
    stopBotChallengeResponder(),
    stopBotRenameWorker(),
    stopDailyComebackReminderWorker(),
    stopMobilePushWorker(),
    stopRetentionEmailWorker(),
    stopSeason3FeedbackWorker(),
    stopDailyAttemptSweeper(),
    stopWlRewardsWorker(),
    stopAppTelemetrySweeper(),
    footballGridJudgeWarmer.stop(),
  ]);

  await bounded('retire', 2_000, retireServer());
  const handover = config.DEPLOY_HANDOVER_ENABLED && signal === 'SIGTERM'
    ? await handOverPlayers(io, SHUTDOWN_GRACE_MS, {
      onSuccessor: () => bounded('shared work', 30_000, stopSharedWork()),
      onPlayersGone: () => bounded('realtime loops', 8_000, stopRealtimeLoops()),
    }).catch((error) => {
      logger.error({ error }, 'Hand-over failed; closing');
      return null;
    })
    : null;
  if (handover) logger.info(handover, 'Players handed over');

  phase = 'loops';
  dbWatchdog.stop();
  // A Freecroco ranked reconciliation still running settles through the socket server: let it finish first.
  await bounded('loops', 8_000, allOf([stopPartnerRankedRealtime(), stopRealtimeLoops(), workersStopped]));
  let botSeats = 0;
  await bounded('bots', 2_000, handOverZoneMatchBots(io).then((seats) => { botSeats = seats; }));

  phase = 'sockets';
  // Normally nobody is left. Whoever is leaves now, while their disconnect work can still reach the database.
  closeToPlayers(io, true);
  let waiting = true;
  // Disconnects of players who left in the last seconds: they get the time the steps after this one do not need.
  const spareMs = startedAt + SHUTDOWN_GRACE_MS - 3_000 - 18_000 * CLOSE_SCALE - Date.now();
  await bounded('work', 6_000, workFinished(() => waiting), Math.min(WORK_WAIT_MS, spareMs));
  waiting = false;
  // It listens to the results of games that end here: not before the last of that work is done.
  stopRewards();
  // io.close() closes the HTTP server too and waits for it; idle keep-alive connections would hold that for 75 s.
  const freeIdle = setInterval(() => server.closeIdleConnections(), 200);
  server.closeIdleConnections();
  await bounded('sockets', 4_000, io.close());
  clearInterval(freeIdle);
  server.closeAllConnections();

  phase = 'dependencies';
  // Requests are done: drain the content-gap and analytics-event buffers and let a running sweep finish, before the pool closes.
  await bounded('buffers', 5_000, allOf([
    stopContentGapsRecorder(), stopContentGapsSweeper(), stopAppTelemetry(), stopItemOwnershipSweeper(), stopAllItemsSweeper(), stopRealMoneyReconciler(), shutdownAnalyticsEvents(),
  ]));
  await bounded('connections', 7_000, allOf([closeRedisClients(SUBSCRIBER_QUIT_MS * CLOSE_SCALE), shutdownPostHog(), shutdownTelemetry(), disconnectDb()]));
  logger.info({ ...handover, botSeats, totalMs: Date.now() - startedAt }, 'Server closed');
  await bounded('logs', 2_000, shutdownLokiLogStream());
  process.exit(0);
};

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
