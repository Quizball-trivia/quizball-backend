import { rollout, rolloutKey } from './modules/auth/jwks-rollout.js';
import { monitorReplicas } from './core/replica-monitor.js';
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
import { startTableDerbyStatsSync, stopTableDerbyStatsSync } from './modules/partner-stats/index.js';
import { startHqLinkedGuestWorker, stopHqLinkedGuestWorker } from './modules/hq/index.js';
import { startGameBuildLoop, startReportsLoop, startShowPackLoop, stopGameBuildLoop, stopReportsLoop, stopShowPackLoop } from './modules/harness/index.js';
import { startPartnerJanitor, stopPartnerJanitor } from './modules/partners/partner-janitor.js';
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
import { startItemOwnershipSweeper, stopItemOwnershipSweeper } from './modules/items/items.ownership.js';
import { startRealMoneyReconciler, stopRealMoneyReconciler } from './modules/store/real-money.reconcile.js';
import { startTriviaMinesSweeper, stopTriviaMinesSweeper, startTriviaMinesBots, stopTriviaMinesBots } from './modules/trivia-mines/index.js';
import { startFreeKicksSweeper, stopFreeKicksSweeper, startFreeKicksBots, stopFreeKicksBots } from './modules/free-kicks/index.js';
import { startBuscaminasReadinessCheck } from './modules/buscaminas/index.js';
import { startPistasReadinessCheck } from './modules/pistas/index.js';
import { startUltimoReadinessCheck } from './modules/ultimo/index.js';
import { startSharedPlayerDailyReadinessCheck } from './modules/shared-player-daily/shared-player-daily.service.js';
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
import { warmRaceTournaments } from './modules/room/games/football-race/football-race.releases.js';
import { isRoomGameEnabled } from './modules/room/room.config.js';
import { dailyBoardWarmer } from './modules/grid-daily/grid-daily.warm.js';
import { gridDailyContent } from './modules/grid-daily/grid-daily.service.js';
import { startGridDailyReadinessCheck } from './modules/grid-daily/index.js';
import { startFootballerNamesLoader } from './modules/footballers/footballers.names.loader.js';
import { warmFootballGridNamesakes } from './modules/football-grid/football-grid-namesakes.js';
import { footballGridJudge, footballGridJudgeWarmer } from './modules/football-grid/football-grid-judge.service.js';
import { warmGridRoster } from './modules/football-grid/football-grid-typeahead.controller.js';
import { overlaysForStart } from './modules/wordgame-daily/wordgame-daily.shared.js';
import { registerReadinessGate, registerWarmup } from './core/readiness.js';
import { createServer } from 'http';
import { startSeason3FeedbackWorker, stopSeason3FeedbackWorker } from './modules/feedback/season3.service.js';
import { startRewards, stopRewards } from './modules/rewards/rewards.ranked.js';
import { startDailyAttemptSweeper, stopDailyAttemptSweeper } from './modules/daily-challenges/verified/attempt.service.js';
import { stopWlRewardsWorker } from './modules/weekend-league/wl-rewards.js';
import { createApp } from './app.js';
import { config } from './core/config.js';
import { logger } from './core/logger.js';
import { shutdownLokiLogStream } from './core/loki.js';
import { shutdownTelemetry } from './core/otel.js';
import {
  dbPoolStats,
  disconnectDb,
  withDbWatchdogProbe,
} from './db/index.js';
import { DbWatchdog } from './db/watchdog.js';
import { initSocketServer, stopPartnerRankedRealtime } from './realtime/socket-server.js';
import { closeRedisClients } from './realtime/redis.js';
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
});
startAiFriendResponder();
startGuestSweeper();
startGuestJourneyWorker();
// Idle until PARTNER_FREECROCO_CONFIG carries Freecroco's score-events webhook.
startPartnerDeliveryWorker();
registerScoreDeliveryStatus(async () => ({ ...(await getScoreDeliveryHealth()), measuredAt: new Date() }));
startRegisteredMemberCountWorker();
startAudienceWorker();
startAnalyticsBoardWarmer();
// Idle until TD_STATS_DATABASE_URL is set: Table Derby's player counts into partner_daily_stats.
startTableDerbyStatsSync();
startHqLinkedGuestWorker();
startShowPackLoop();
startReportsLoop();
startGameBuildLoop();
startPartnerJanitor();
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
startItemOwnershipSweeper();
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

// Graceful shutdown
const shutdown = async (signal: string) => {
  logger.info({ signal }, 'Received shutdown signal');
  dbWatchdog.stop();
  stopRoadToGoalBots();
  stopSquadSpinBots();
  stopTriviaMinesBots();
  stopFreeKicksBots();
  // Stop responder ticks immediately (server.close waits for open connections,
  // during which the interval could still fire) and drain the in-flight tick
  // before the DB pool closes so a mid-tick accept never hits a closing pool.
  stopShowPackLoop();
  stopReportsLoop();
  stopGameBuildLoop();
  const responderStopped = Promise.all([
    stopAiFriendResponder(),
    stopGuestSweeper(),
    stopGuestJourneyWorker(),
    stopPartnerDeliveryWorker(),
    stopRegisteredMemberCountWorker(),
    stopAudienceWorker(),
    stopAnalyticsBoardWarmer(),
    stopTableDerbyStatsSync(),
    stopHqLinkedGuestWorker(),
    stopPartnerJanitor(),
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
    stopRewards(),
    stopDailyAttemptSweeper(),
    stopWlRewardsWorker(),
    footballGridJudgeWarmer.stop(),
  ]).catch((error) => {
    logger.error({ error }, 'Shutdown cleanup step failed');
  });
  // A Freecroco ranked reconciliation still running settles through the socket server: let it finish first.
  await stopPartnerRankedRealtime().catch((error) => logger.error({ error }, 'Shutdown cleanup step failed'));
  io.close();
  server.close(async () => {
    await responderStopped;
    // Requests are done: drain the content-gap and analytics-event buffers (bounded) and let a running sweep finish, before the pool closes.
    await Promise.allSettled([stopContentGapsRecorder(), stopContentGapsSweeper(), stopItemOwnershipSweeper(), stopRealMoneyReconciler(), shutdownAnalyticsEvents()]);
    const results = await Promise.allSettled([
      closeRedisClients(),
      shutdownPostHog(),
      shutdownLokiLogStream(),
      shutdownTelemetry(),
      disconnectDb(),
    ]);
    for (const result of results) {
      if (result.status === 'rejected') {
        logger.error({ error: result.reason }, 'Shutdown cleanup step failed');
      }
    }
    logger.info('Server closed');
    process.exit(0);
  });
};

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
