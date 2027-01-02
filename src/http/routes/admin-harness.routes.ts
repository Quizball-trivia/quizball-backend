import { alarmMark, markAlarm } from '../../modules/harness/harness.evidence.js';
import { Router } from 'express';
import { copiesQuerySchema, copyParamSchema, keepCopyBodySchema } from '../../modules/harness/harness.kick-off-copies.js';
import { decideReplyBodySchema, outreachSettingsSchema, setInvestorBodySchema } from '../../modules/harness/harness.outreach.js';
import { validate } from '../middleware/validate.js';
import { authMiddleware } from '../middleware/auth.js';
import { requireRole } from '../middleware/require-role.js';
import {
  agentSlugParamSchema,
  footballClubParamSchema,
  footballPeopleQuerySchema,
  madeQuerySchema,
  makerParamSchema,
  switchMakerBodySchema,
  decideRefusedBodySchema,
  decideFindBodySchema,
  findParamSchema,
  findsQuerySchema,
  closeReportSchema, reopenReportSchema,
  refusedParamSchema,
  refusedQuerySchema,
  reportsQuerySchema,
  transfersQuerySchema,
  trebleListParamSchema,
  tryAnswerBodySchema,
  trialBodySchema,
  trialGameParamSchema,
  trialQuestionsQuerySchema,
  applyAskBodySchema,
  createGameChangeBodySchema,
  acceptIdeaBodySchema,
  createIdeaBodySchema,
  refuseIdeaBodySchema,
  setEngTaskBodySchema,
  scoutIdeasBodySchema,
  createReportBodySchema,
  dayGameParamSchema,
  dayRoundActionBodySchema,
  dayRoundParamSchema,
  mergeGameChangeBodySchema,
  replanGameChangeBodySchema,
  approveShowPackBodySchema,
  sendShowEmailBodySchema,
  briefParamSchema,
  createAskBodySchema,
  createEventBodySchema,
  createProposalBodySchema,
  idParamSchema,
  categoryParamSchema,
  createRequestBodySchema,
  contentDayParamSchema,
  hurtDayBodySchema,
  undoHurtDayBodySchema,
  countryDaysQuerySchema,
  countryGameParamSchema,
  countryOrderParamSchema,
  countryParamSchema,
  createCountryOrderBodySchema,
  createWishBodySchema,
  wishCategoriesQuerySchema,
  contentMapQuerySchema,
  gameItemsParamSchema,
  gameItemsQuerySchema,
  harnessController,
  itemActionBodySchema,
  itemParamSchema,
  localDeskEditorAddBodySchema,
  localDeskEditorParamSchema,
  localDeskEditorRightBodySchema,
  policyKeyParamSchema,
  setDirectionBodySchema,
  marksQuerySchema,
  setMarkBodySchema,
  setMarketMixBodySchema,
  setCountryLevelsBodySchema,
  settleMarkBodySchema,
  setPolicyBodySchema,
  seatParamSchema,
  setSeatEmailBodySchema,
  setSteeringBodySchema,
  swapShowQuestionBodySchema,
  updateHarnessSettingsBodySchema,
} from '../../modules/harness/index.js';

// Admin-only: the CMS Content tab for the new agent harness (`harness` schema).
// Reading is open to every CMS admin; changing settings and policies is for
// HQ owners only, and steering (priorities, direction, orders, decisions on
// questions) for any active team member (both checked in the service).
const router = Router();
router.use(authMiddleware, requireRole('admin'));

router.get('/overview', harnessController.overview);
router.get('/online-now', harnessController.onlineNow);
router.get('/games', harnessController.games);
router.get('/games/changes', harnessController.gameChanges);
router.post('/games/changes', validate({ body: createGameChangeBodySchema }), harnessController.createGameChange);
router.post('/games/changes/:id/replan', validate({ params: idParamSchema, body: replanGameChangeBodySchema }), harnessController.replanGameChange);
router.post('/games/changes/:id/cancel', validate({ params: idParamSchema }), harnessController.cancelGameChange);
router.get('/content/map', validate({ query: contentMapQuerySchema }), harnessController.contentMap);
router.get('/content/flow', harnessController.contentFlow);
router.get('/content/games', harnessController.gameLines);
router.get('/content/made', validate({ query: madeQuerySchema }), harnessController.made);
router.get('/content/made/:id/texts', validate({ params: idParamSchema }), harnessController.madeTexts);
router.get('/content/games/:game', validate({ params: dayGameParamSchema }), harnessController.gameLine);
router.get('/content/games/:game/:shelf', validate({ params: gameItemsParamSchema, query: gameItemsQuerySchema }), harnessController.gameItems);
router.get('/answer-checks', harnessController.answerChecks);
router.post('/answer-checks/try', validate({ body: tryAnswerBodySchema }), harnessController.tryAnswer);
router.get('/answer-checks/games', harnessController.trialGames);
router.get('/answer-checks/games/:game/questions', validate({ params: trialGameParamSchema, query: trialQuestionsQuerySchema }), harnessController.trialQuestions);
router.post('/answer-checks/games/:game/try', validate({ params: trialGameParamSchema, body: trialBodySchema }), harnessController.trialTry);
router.get('/answer-tester', harnessController.answerTester);
router.get('/answer-tester/finds', validate({ query: findsQuerySchema }), harnessController.answerFinds);
router.post('/answer-tester/finds/:id', validate({ params: findParamSchema, body: decideFindBodySchema }), harnessController.decideFind);
router.get('/transfers', validate({ query: transfersQuerySchema }), harnessController.transfers);
router.get('/transfers/scout', harnessController.transferScout);
router.get('/refused', validate({ query: refusedQuerySchema }), harnessController.refused);
router.get('/player-reports', validate({ query: reportsQuerySchema }), harnessController.playerReports);
router.get('/player-reports/finder-preview', harnessController.playerReportFinderPreview);
router.put('/player-reports/fine', validate({ body: closeReportSchema }), harnessController.playerReportFine);
router.put('/player-reports/reopen', validate({ body: reopenReportSchema }), harnessController.playerReportReopen);
router.put('/refused/:id/state', validate({ params: refusedParamSchema, body: decideRefusedBodySchema }), harnessController.decideRefused);
router.get('/football', harnessController.football);
router.get('/football/summary', harnessController.footballSummary);
router.get('/football/people', validate({ query: footballPeopleQuerySchema }), harnessController.footballPeople);
router.get('/football/clubs/:id', validate({ params: footballClubParamSchema }), harnessController.footballClub);
router.put('/content/games/:game/:shelf/mark', validate({ params: gameItemsParamSchema, body: setMarkBodySchema }), harnessController.setMark);
router.put('/content/treble-men/:list/on', validate({ params: trebleListParamSchema }), harnessController.putTrebleMen);
router.get('/content/desk', harnessController.desk);
router.get('/content/wishes/categories', validate({ query: wishCategoriesQuerySchema }), harnessController.wishCategories);
router.post('/content/wishes', validate({ body: createWishBodySchema }), harnessController.createWish);
router.post('/content/wishes/:id/cancel', validate({ params: idParamSchema }), harnessController.cancelWish);
router.get('/content/marks', validate({ query: marksQuerySchema }), harnessController.marks);
router.put('/content/marks/:id/settled', validate({ params: idParamSchema, body: settleMarkBodySchema }), harnessController.settleMark);
router.get('/market-mix', harnessController.marketMix);
router.put('/market-mix', validate({ body: setMarketMixBodySchema }), harnessController.setMarketMix);
router.get('/countries', validate({ query: countryDaysQuerySchema }), harnessController.countries);
router.get('/countries/:market', validate({ params: countryParamSchema, query: countryDaysQuerySchema }), harnessController.country);
router.get('/countries/:market/asked', validate({ params: countryParamSchema }), harnessController.countryAsked);
router.get('/countries/:market/games/:game', validate({ params: countryGameParamSchema, query: countryDaysQuerySchema }), harnessController.countryGame);
router.put('/countries/:market/games/:game/levels', validate({ params: countryGameParamSchema, query: countryDaysQuerySchema, body: setCountryLevelsBodySchema }), harnessController.setCountryLevels);
router.post('/countries/:market/orders', validate({ params: countryParamSchema, body: createCountryOrderBodySchema }), harnessController.createCountryOrder);
router.post('/countries/:market/orders/:id/cancel', validate({ params: countryOrderParamSchema }), harnessController.cancelCountryOrder);
router.get('/makers', harnessController.makers);
router.get('/output', harnessController.output);
router.post('/maker-costs/alarms', validate({ body: alarmMark }), async (req, res) => {
  const found = await markAlarm(alarmMark.parse(req.validated.body));
  res.status(found ? 200 : 404).json({ found });
});
router.get('/maker-costs', harnessController.makerCosts);
router.get('/kick-off-copies', validate({ query: copiesQuerySchema }), harnessController.kickOffCopies);
router.get('/kick-off-copies/:id', validate({ params: copyParamSchema }), harnessController.kickOffCopy);
router.put('/kick-off-copies/:id/keep', validate({ params: copyParamSchema, body: keepCopyBodySchema }), harnessController.keepKickOffCopy);
router.get('/reads', harnessController.reads);
router.put('/makers/:id/on', validate({ params: makerParamSchema, body: switchMakerBodySchema }), harnessController.switchMaker);
router.post('/makers/:id/run', validate({ params: makerParamSchema }), harnessController.runMaker);
router.get('/agents/work', harnessController.agentsWork);
router.get('/agents/:slug/work', validate({ params: agentSlugParamSchema }), harnessController.agentLatest);
router.put('/agents/:slug/on', validate({ params: agentSlugParamSchema, body: switchMakerBodySchema }), harnessController.switchAgent);
router.get('/content/map/:game/days/:day', validate({ params: contentDayParamSchema }), harnessController.contentDay);
router.get('/hurt-days', harnessController.hurtDays);
router.post('/hurt-days/:game/:day/remake', validate({ params: contentDayParamSchema, body: hurtDayBodySchema }), harnessController.remakeHurtDay);
router.post('/hurt-days/:game/:day/undo', validate({ params: contentDayParamSchema, body: undoHurtDayBodySchema }), harnessController.undoHurtDay);
router.get('/days', harnessController.days);
router.get('/days/:game/rounds', validate({ params: dayGameParamSchema }), harnessController.dayRounds);
router.post('/days/:game/build', validate({ params: dayGameParamSchema }), harnessController.buildDays);
router.post('/days/:game/rounds/:id/release', validate({ params: dayRoundParamSchema, body: dayRoundActionBodySchema }), harnessController.releaseDayRound);
router.post('/days/:game/rounds/:id/restore', validate({ params: dayRoundParamSchema, body: dayRoundActionBodySchema }), harnessController.restoreDayRound);
router.get('/feedback', harnessController.feedback);
router.post('/feedback/read', harnessController.readFeedback);
router.post('/feedback/past-emails', harnessController.importFeedbackEmails);
router.get('/outreach', harnessController.outreach);
router.patch('/outreach', validate({ body: outreachSettingsSchema }), harnessController.updateOutreach);
router.get('/outreach/investors/:id/messages', validate({ params: idParamSchema }), harnessController.outreachMessages);
router.patch('/outreach/investors/:id', validate({ params: idParamSchema, body: setInvestorBodySchema }), harnessController.setInvestor);
router.post('/outreach/replies/:id', validate({ params: idParamSchema, body: decideReplyBodySchema }), harnessController.decideInvestorReply);
router.get('/reports', harnessController.reports);
router.post('/reports', validate({ body: createReportBodySchema }), harnessController.createReport);
router.post('/reports/:id/archive', validate({ params: idParamSchema }), harnessController.archiveReport);
router.post('/games/changes/:id/build', validate({ params: idParamSchema }), harnessController.buildGameChange);
router.post('/games/changes/:id/merge', validate({ params: idParamSchema, body: mergeGameChangeBodySchema }), harnessController.mergeGameChange);
router.post('/games/changes/:id/discard', validate({ params: idParamSchema }), harnessController.discardGameChange);
router.patch('/settings', validate({ body: updateHarnessSettingsBodySchema }), harnessController.updateSettings);
router.put('/accounts/:id/email', validate({ params: seatParamSchema, body: setSeatEmailBodySchema }), harnessController.setSeatEmail);
router.post('/accounts/refresh', harnessController.refreshAccounts);
router.put('/policies/:key', validate({ params: policyKeyParamSchema, body: setPolicyBodySchema }), harnessController.setPolicy);

router.put('/steering/:categoryId', validate({ params: categoryParamSchema, body: setSteeringBodySchema }), harnessController.setSteering);
router.put('/direction', validate({ body: setDirectionBodySchema }), harnessController.setDirection);
router.post('/requests', validate({ body: createRequestBodySchema }), harnessController.createRequest);
router.post('/requests/:briefId/cancel', validate({ params: briefParamSchema }), harnessController.cancelRequest);
router.post('/items/:itemId/action', validate({ params: itemParamSchema, body: itemActionBodySchema }), harnessController.itemAction);
router.post('/events', validate({ body: createEventBodySchema }), harnessController.createEvent);
router.post('/events/:id/cancel', validate({ params: idParamSchema }), harnessController.cancelEvent);
router.post('/proposals', validate({ body: createProposalBodySchema }), harnessController.createProposal);
router.post('/proposals/:id/go-live', validate({ params: idParamSchema }), harnessController.proposalGoLive);
router.post('/proposals/:id/cancel', validate({ params: idParamSchema }), harnessController.cancelProposal);
router.post('/ideas', validate({ body: createIdeaBodySchema }), harnessController.createIdea);
router.post('/ideas/scout', validate({ body: scoutIdeasBodySchema }), harnessController.scoutIdeas);
router.post('/ideas/:id/accept', validate({ params: idParamSchema, body: acceptIdeaBodySchema }), harnessController.acceptIdea);
router.post('/ideas/:id/refuse', validate({ params: idParamSchema, body: refuseIdeaBodySchema }), harnessController.refuseIdea);
router.get('/engineering', harnessController.engineering);
router.post('/engineering/:id/status', validate({ params: idParamSchema, body: setEngTaskBodySchema }), harnessController.setEngTask);
router.post('/asks', validate({ body: createAskBodySchema }), harnessController.createAsk);
router.post('/asks/:id/apply', validate({ params: idParamSchema, body: applyAskBodySchema }), harnessController.applyAsk);
router.post('/asks/:id/dismiss', validate({ params: idParamSchema }), harnessController.dismissAsk);
router.get('/show/email', harnessController.showEmailState);
router.post('/show/email/test', harnessController.testShowEmail);
router.post('/show/email/send', validate({ body: sendShowEmailBodySchema }), harnessController.sendShowEmail);
router.post('/show/:id/swap', validate({ params: idParamSchema, body: swapShowQuestionBodySchema }), harnessController.swapShowQuestion);
router.post('/show/:id/new', validate({ params: idParamSchema }), harnessController.newShowPack);
router.post('/show/:id/check', validate({ params: idParamSchema }), harnessController.checkShowPack);
router.post('/show/:id/approve', validate({ params: idParamSchema, body: approveShowPackBodySchema }), harnessController.approveShowPack);

// Admin-only management of Local Desk editors (mounted behind requireRole('admin') so editors always get 403).
router.get('/local-desk-editors', harnessController.localDeskEditorsList);
router.post('/local-desk-editors', validate({ body: localDeskEditorAddBodySchema }), harnessController.localDeskEditorsAdd);
router.put('/local-desk-editors/:userId/right', validate({ params: localDeskEditorParamSchema, body: localDeskEditorRightBodySchema }), harnessController.localDeskEditorsRight);
router.delete('/local-desk-editors/:userId', validate({ params: localDeskEditorParamSchema }), harnessController.localDeskEditorsDisable);

export { router as adminHarnessRoutes };
