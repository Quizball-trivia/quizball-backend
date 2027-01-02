import { Router } from 'express';
import { healthRoutes } from './health.routes.js';
import { authRoutes } from './auth.routes.js';
import { usersRoutes } from './users.routes.js';
import { seasonsRoutes } from './seasons.routes.js';
import { categoriesRoutes } from './categories.routes.js';
import { questionsRoutes } from './questions.routes.js';
import { featuredCategoriesRoutes } from './featured-categories.routes.js';
import { statsRoutes } from './stats.routes.js';
import { lobbiesRoutes } from './lobbies.routes.js';
import { rankedRoutes } from './ranked.routes.js';
import { storeRoutes } from './store.routes.js';
import { activityRoutes } from './activity.routes.js';
import { dailyChallengesRoutes } from './daily-challenges.routes.js';
import { objectivesRoutes } from './objectives.routes.js';
import { notificationsRoutes } from './notifications.routes.js';
import { weekendLeagueRoutes } from './weekend-league.routes.js';
import { wlOpsRoutes } from './wl-ops.routes.js';
import { announcementsRoutes } from './announcements.routes.js';
import { adminDailyChallengesRoutes } from './admin-daily-challenges.routes.js';
import { adminUsersRoutes } from './admin-users.routes.js';
import { adminStatsRoutes } from './admin-stats.routes.js';
import { adminAnalyticsRoutes } from './admin-analytics.routes.js';
import { adminAnnouncementsRoutes } from './admin-announcements.routes.js';
import { adsRoutes } from './ads.routes.js';
import { adminAdsRoutes } from './admin-ads.routes.js';
import { adminLeaderboardRoutes } from './admin-leaderboard.routes.js';
import { adminAgentsRoutes } from './admin-agents.routes.js';
import { adminHqRoutes } from './admin-hq.routes.js';
import { adminHarnessRoutes } from './admin-harness.routes.js';
import { localDeskRoutes } from './local-desk.routes.js';
import { adminKickOffRoutes } from './admin-kick-off.routes.js';
import { adminDoubtCheckerRoutes } from './admin-doubt-checker.routes.js';
import { adminQuestionCheckerRoutes } from './admin-question-checker.routes.js';
import { adminDailyTypesRoutes } from './admin-daily-types.routes.js';
import { adminGoalBoardsRoutes } from './admin-goal-boards.routes.js';
import { adminSkyShotRoutes } from './admin-sky-shot.routes.js';
import { adminContentGapsRoutes } from './admin-content-gaps.routes.js';
import { adminWlRoutes } from './admin-wl.routes.js';
import { friendsRoutes } from './friends.routes.js';
import { translationRoutes } from './translation.routes.js';
import { opsRoutes } from './ops.routes.js';
import { botGovernorRoutes } from './bot-governor.routes.js';
import { botTuningRoutes } from './bot-tuning.routes.js';
import { feedbackRoutes } from './feedback.routes.js';
import { gameReportsRoutes } from './game-reports.routes.js';
import { emailRoutes } from './email.routes.js';
import { campaignQuizzesRoutes } from './campaign-quizzes.routes.js';
import { adminCampaignQuizzesRoutes } from './admin-campaign-quizzes.routes.js';
import { agentCampaignQuizzesRoutes } from './agent-campaign-quizzes.routes.js';
import { agentMakersRoutes } from './agent-makers.routes.js';
import { agentShortsRoutes } from './agent-shorts.routes.js';
import { adminShortsRoutes } from './admin-shorts.routes.js';
import { auctionRoutes } from './auction.routes.js';
import { leaderboardsRoutes } from './leaderboards.routes.js';
import { localContentRoutes } from './local-content.routes.js';
import { adminAuctionRoutes } from './admin-auction.routes.js';
import { adminPlayerClueCardsRoutes } from './admin-player-clue-cards.routes.js';
import { adminAuctionPipelineRoutes } from './admin-auction-pipeline.routes.js';
import { adminRetentionRoutes } from './admin-retention.routes.js';
import { guessTheGoalRoutes } from './guess-the-goal.routes.js';
import { swaggerRoutes } from '../openapi/index.js';
import { config } from '../../core/config.js';

import { footballGridRoutes } from './football-grid.routes.js';

import { freeKicksRoutes } from './free-kicks.routes.js';

import { triviaMinesRoutes } from './trivia-mines.routes.js';

import { buscaminasRoutes } from './buscaminas.routes.js';
import { pistasRoutes } from './pistas.routes.js';
import { ultimoRoutes } from './ultimo.routes.js';
import { sharedPlayerDailyRoutes } from './shared-player-daily.routes.js';
import { skyShotRoutes } from './sky-shot.routes.js';
import { datoFalsoRoutes } from './dato-falso.routes.js';
import { conexionesRoutes } from './conexiones.routes.js';
import { newGamesRoutes } from './new-games.routes.js';
import { nameChainDailyRoutes } from './name-chain-daily.routes.js';
import { tenableDailyRoutes } from './tenable-daily.routes.js';
import { darts501Routes } from './darts501.routes.js';
import { draftRoutes } from './draft.routes.js';
import { minutoRoutes } from './minuto.routes.js';
import { footballRaceRoutes } from './football-race.routes.js';
import { codenamesRoutes } from './codenames.routes.js';
import { practiceQuestionsRoutes } from './practice-questions.routes.js';
import { practiceSetsRoutes } from './practice-sets.routes.js';
import { gridDailyRoutes } from './grid-daily.routes.js';

import { squadSpinRoutes } from './squad-spin.routes.js';

import { guestRoutes } from './guest.routes.js';
import { zoneMatchRoutes } from './zone-match.routes.js';
import { momentsRoutes } from './moments.routes.js';
import { profileItemsRoutes } from './profile-items.routes.js';
import { badgesRoutes } from './badges.routes.js';
import { stickersRoutes } from './stickers.routes.js';
import { rankRoutes } from './rank.routes.js';
import { seasonRoadRoutes } from '../../modules/season-road/season-road.routes.js';
import { unlocksRoutes } from '../../modules/unlocks/unlocks.routes.js';
import { playRoutes } from '../../modules/play/play.routes.js';
import { rewardsRoutes } from './rewards.routes.js';

import { roadToGoalRoutes } from './road-to-goal.routes.js';

import { adminFootballGridRoutes } from './admin-football-grid.routes.js';

import { rejectPartnerCredentials } from '../middleware/auth.js';
import { partnerRoutes } from './partner.routes.js';

const router = Router();

// Health check (not versioned)
router.use(healthRoutes);

// API documentation (controlled by DOCS_ENABLED env var)
if (config.DOCS_ENABLED) {
  router.use(swaggerRoutes);
}

// API v1 routes
router.use('/api/v1', rejectPartnerCredentials);
router.use('/api/v1/auth', authRoutes);
router.use('/api/v1/users', usersRoutes);
router.use('/api/v1/seasons', seasonsRoutes);
router.use('/api/v1/friends', friendsRoutes);
router.use('/api/v1/categories', categoriesRoutes);
router.use('/api/v1/questions', questionsRoutes);
router.use('/api/v1/featured-categories', featuredCategoriesRoutes);
router.use('/api/v1/stats', statsRoutes);
router.use('/api/v1/lobbies', lobbiesRoutes);
router.use('/api/v1/ranked', rankedRoutes);
router.use('/api/v1/store', storeRoutes);
router.use('/api/v1/daily-challenges', dailyChallengesRoutes);
router.use('/api/v1/local-content', localContentRoutes);
router.use('/api/v1/objectives', objectivesRoutes);
router.use('/api/v1/notifications', notificationsRoutes);
router.use('/api/v1/weekend-league', weekendLeagueRoutes);
router.use('/api/v1/internal/ops/wl', wlOpsRoutes);
router.use('/api/v1/announcements', announcementsRoutes);
router.use('/api/v1/admin/activity', activityRoutes);
router.use('/api/v1/admin/daily-challenges', adminDailyChallengesRoutes);
router.use('/api/v1/admin/users', adminUsersRoutes);
router.use('/api/v1/admin/stats', adminStatsRoutes);
router.use('/api/v1/admin/analytics', adminAnalyticsRoutes);
router.use('/api/v1/admin/announcements', adminAnnouncementsRoutes);
router.use('/api/v1/ads', adsRoutes);
router.use('/api/v1/admin/ads', adminAdsRoutes);
router.use('/api/v1/admin/leaderboard', adminLeaderboardRoutes);
router.use('/api/v1/admin/translation', translationRoutes);
router.use('/api/v1/admin/agents', adminAgentsRoutes);
router.use('/api/v1/admin/hq', adminHqRoutes);
router.use('/api/v1/admin/harness/shorts', adminShortsRoutes);
router.use('/api/v1/admin/harness/local-desk', localDeskRoutes);
router.use('/api/v1/admin/harness', adminHarnessRoutes);
router.use('/api/v1/admin/kick-off', adminKickOffRoutes);
router.use('/api/v1/admin/question-checker', adminQuestionCheckerRoutes);
router.use('/api/v1/admin/doubt-checker', adminDoubtCheckerRoutes);
router.use('/api/v1/admin/daily-questions', adminDailyTypesRoutes);
router.use('/api/v1/admin/goal-boards', adminGoalBoardsRoutes);
router.use('/api/v1/admin/sky-shot', adminSkyShotRoutes);
router.use('/api/v1/admin/content-gaps', adminContentGapsRoutes);
router.use('/api/v1/admin/wl', adminWlRoutes);
router.use('/api/v1/internal/ops', opsRoutes);
router.use('/api/v1/internal/bots/governor', botGovernorRoutes);
router.use('/api/v1/internal/bots/tuning', botTuningRoutes);
router.use('/api/v1/auction', auctionRoutes);
router.use('/api/v1/leaderboards', leaderboardsRoutes);
router.use('/api/v1/admin/auction', adminAuctionRoutes);
router.use('/api/v1/admin/player-clue-cards', adminPlayerClueCardsRoutes);
router.use('/api/v1/admin/auction-pipeline', adminAuctionPipelineRoutes);
router.use('/api/v1/admin/retention', adminRetentionRoutes);
router.use('/api/v1/feedback', feedbackRoutes);
router.use('/api/v1/reports', gameReportsRoutes);
router.use('/api/v1/email', emailRoutes);
router.use('/api/v1/campaign-quizzes', campaignQuizzesRoutes);
router.use('/api/v1/admin/campaign-quizzes', adminCampaignQuizzesRoutes);
router.use('/api/v1/agent/campaign-quizzes', agentCampaignQuizzesRoutes);
router.use('/api/v1/agent/makers', agentMakersRoutes);
router.use('/api/v1/agent/shorts', agentShortsRoutes);
router.use('/api/v1/guess-the-goal', guessTheGoalRoutes);

router.use('/api/v1/football-grid', footballGridRoutes);

router.use('/api/v1/free-kicks', freeKicksRoutes);

router.use('/api/v1/trivia-mines', triviaMinesRoutes);

router.use('/api/v1/buscaminas', buscaminasRoutes);

router.use('/api/v1/pistas', pistasRoutes);
router.use('/api/v1/ultimo', ultimoRoutes);
router.use('/api/v1/shared-player', sharedPlayerDailyRoutes);
router.use('/api/v1/sky-shot', skyShotRoutes);
router.use('/api/v1/dato-falso', datoFalsoRoutes);
router.use('/api/v1/conexiones', conexionesRoutes);
router.use('/api/v1/name-chain', nameChainDailyRoutes);
router.use('/api/v1/tenable', tenableDailyRoutes);
router.use('/api/v1/darts501', darts501Routes);
router.use('/api/v1/draft', draftRoutes);
router.use('/api/v1/minuto', minutoRoutes);
router.use('/api/v1/football-race', footballRaceRoutes);
router.use('/api/v1/codenames', codenamesRoutes);
router.use('/api/v1/practice-questions', practiceQuestionsRoutes);
router.use('/api/v1/practice-sets', practiceSetsRoutes);
router.use('/api/v1/grid-daily', gridDailyRoutes);
router.use('/api/v1', newGamesRoutes());

router.use('/api/v1/squad-spin', squadSpinRoutes);

router.use('/api/v1/guest', guestRoutes);
router.use('/api/v1/zone-match', zoneMatchRoutes);
router.use('/api/v1/profile-items', profileItemsRoutes);
router.use('/api/v1/moments', momentsRoutes);
router.use('/api/v1/badges', badgesRoutes);
router.use('/api/v1/stickers', stickersRoutes);
router.use('/api/v1/rank', rankRoutes);
router.use('/api/v1/season-road', seasonRoadRoutes);
router.use('/api/v1/unlocks', unlocksRoutes);
router.use('/api/v1/play', playRoutes);
router.use('/api/v1/rewards', rewardsRoutes);

router.use('/api/v1/road-to-goal', roadToGoalRoutes);

router.use('/api/v1/admin/football-grid', adminFootballGridRoutes);

// Partner integration at the API root: /partner/v1 (machine, browser, player) and /partner-admin/v1 (staff).
router.use(partnerRoutes);

export const routes = router;
