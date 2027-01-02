import type { Request, Response } from 'express';
import { gamesHub } from './harness.games.js';
import { onlineNow } from './harness.online-now.js';
import type { DecideReplyBody, OutreachSettings, SetInvestorBody } from './harness.outreach.js';
import { contentMap } from './harness.content-map.js';
import { contentFlow } from './harness.flow.js';
import { gameLines } from './harness.game-lines.js';
import { AuthorizationError, NotFoundError } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { answerChecks } from './harness.answer-checks.js';
import { tryAnswer, type TryAnswer } from './harness.try-answer.js';
import { answerTester, type DecideFind, type FindsQuery } from './harness.answer-tester.js';
import { answerTrial, type TrialBody } from './harness.answer-trial.js';
import { factDays, type FactDays } from './harness.fact-days.js';
import { footballDatabase, type FootballCopy } from './harness.football.js';
import { jobCauses, type JobCausesBody } from './harness.job-causes.js';
import { refusalReads, type RefusalReadsBody } from './harness.refusal-reads.js';
import { playerReports, type CloseReport, type ReopenReport, type ReportsQuery } from './harness.player-reports.js';
import { refusedAnswers, type DecideRefused, type RefusedQuery, type RefusedReport } from './harness.refused.js';
import { makersService, type MakerSync } from './harness.makers.js';
import type { MakerHost } from './harness.makers.list.js';
import { output } from './harness.output.js';
import { makerCosts } from './harness.maker-costs.js';
import { hurtDays, type HurtDay } from './harness.days.hurt.js';
import { readsBoard } from './harness.reads.js';
import type { ShelfPage } from './harness.game-shelves.js';
import { qualityReader } from './harness.quality.js';
import { madeToday, type MadeQuery } from './harness.made.js';
import { agentWork } from './harness.agent-work.js';
import { trebleMen } from './harness.treble-men.js';
import type { TrebleMenBody } from './harness.treble-men.rules.js';
import { transferScout } from './harness.transfer-scout.js';
import { transfers, type TransfersQuery, type TransfersReport } from './harness.transfers.js';
import { contentMarks, type MarksQuery, type SetMarkBody } from './harness.marks.js';
import { countries } from './harness.countries.js';
import { localDesk, type LocalDeskActor } from './harness.local-desk.js';
import { editorPages, type EditorAnswerBody, type EditorGoalBody, type EditorPage } from './harness.editor-pages.js';
import { editorRights } from './local-editor.js';
import {
  localDeskEditorsService,
  type LocalDeskEditorAddBody,
  type LocalDeskEditorParam,
  type LocalDeskEditorRightBody,
} from './harness.local-desk-editors.js';
import type {
  LocalDeskConfirmIdeaBody,
  LocalDeskCreateOrderBody,
  LocalDeskDecisionParam,
  LocalDeskDeclineIdeaBody,
  LocalDeskCampaignParam,
  LocalDeskTopicParam,
  LocalDeskIdeaParam,
  LocalDeskOrderParam,
  LocalDeskPressParam,
  LocalDeskReadQuery,
  LocalDeskBringBackBody,
  LocalDeskReadItBody,
  LocalDeskReviewBody,
  LocalDeskReviewParam,
} from './harness.local-desk.pure.js';
import { countryOrders } from './harness.country-orders.js';
import { marketMix, type SetMarketMixBody } from './harness.market-mix.js';
import { kickOffCopies, type CopiesQuery, type KeepCopyBody } from './harness.kick-off-copies.js';
import { contentWishes, type OrderGame } from './harness.wishes.js';
import { harnessService } from './harness.service.js';
import type {
  ApplyAskBody,
  CountryDaysQuery,
  CountryGameParam,
  CountryOrderParam,
  CountryParam,
  CreateCountryOrderBody,
  CreateWishBody,
  SetCountryLevelsBody,
  CreateGameChangeBody,
  AcceptIdeaBody,
  CreateIdeaBody,
  RefuseIdeaBody,
  SetEngTaskBody,
  ScoutIdeasBody,
  CreateReportBody,
  ReplanGameChangeBody,
  ApproveShowPackBody,
  SendShowEmailBody,
  BriefParam,
  CreateAskBody,
  CreateEventBody,
  CreateProposalBody,
  IdParam,
  CategoryParam,
  CreateRequestBody,
  GameItemsQuery,
  ItemActionBody,
  ItemParam,
  PolicyKeyParam,
  SetDirectionBody,
  MergeGameChangeBody,
  SetPolicyBody,
  SetSteeringBody,
  SwapShowQuestionBody,
  UpdateHarnessSettingsBody,
  SeatParam,
  SetSeatEmailBody,
} from './harness.schemas.js';

const userId = (req: Request) => req.user?.id ?? null;
/** A page with what the Quality Reader and the team said of each item. */
const said = async (game: string, shelf: string, page: ShelfPage, me: string | null) => contentMarks.onPage(game, shelf, await qualityReader.onPage(game, shelf, page), me);

/** How old an answer is by this server's clock: the browser's own may be wrong. */
const withAge = <T extends { at: string }>(value: T): T & { ageMs: number } => ({ ...value, ageMs: Math.max(0, Date.now() - Date.parse(value.at)) });

const hurtDayOf = (req: Request): HurtDay => ({ ...(req.validated.params as { game: string; day: string }), version: (req.validated.body as { version: string }).version });

export const harnessController = {
  /** How many people are online this second, and what they are doing. */
  async onlineNow(_req: Request, res: Response): Promise<void> {
    res.json(await onlineNow.read());
  },

  /** The Games hub: every game, its state, its plays and where to play a preview. Read-only. */
  async games(_req: Request, res: Response): Promise<void> {
    res.json(await gamesHub.overview());
  },
  async gameChanges(_req: Request, res: Response): Promise<void> {
    res.json({ items: await harnessService.gameChanges(), building: { connected: harnessService.buildingConnected() } });
  },
  async createGameChange(req: Request, res: Response): Promise<void> {
    res.status(201).json(await harnessService.createGameChange(req.validated.body as CreateGameChangeBody, userId(req)));
  },
  async replanGameChange(req: Request, res: Response): Promise<void> {
    res.json(await harnessService.replanGameChange((req.validated.params as IdParam).id, (req.validated.body as ReplanGameChangeBody).request, userId(req)));
  },
  async cancelGameChange(req: Request, res: Response): Promise<void> {
    res.json(await harnessService.cancelGameChange((req.validated.params as IdParam).id, userId(req)));
  },

  /** Reports written by the desk agents (Growth Analyst, Investor Scout, ...). */
  async reports(_req: Request, res: Response): Promise<void> {
    res.json(await harnessService.reports());
  },
  async createReport(req: Request, res: Response): Promise<void> {
    res.status(201).json(await harnessService.createReport((req.validated.body as CreateReportBody).agent, userId(req)));
  },
  async archiveReport(req: Request, res: Response): Promise<void> {
    res.json(await harnessService.archiveReport((req.validated.params as IdParam).id, userId(req)));
  },
  /** The content map: every game, what it runs on, and its next days. */
  async contentMap(req: Request, res: Response): Promise<void> {
    res.json(await contentMap.overview((req.validated.query as { days?: number }).days));
  },
  /** The live map: who makes each game's content, from what, and what is running now. */
  async contentFlow(_req: Request, res: Response): Promise<void> {
    res.json(await contentFlow.view());
  },
  /** What each country is shown more or less of in Kick Off. */
  async marketMix(_req: Request, res: Response): Promise<void> {
    res.json(await marketMix.view());
  },
  async setMarketMix(req: Request, res: Response): Promise<void> {
    res.json(await marketMix.set(req.validated.body as SetMarketMixBody, userId(req)));
  },
  /** What the people of each country play, and what a person can change there. */
  async countries(req: Request, res: Response): Promise<void> {
    res.json(await countries.list((req.validated.query as CountryDaysQuery).days));
  },
  async country(req: Request, res: Response): Promise<void> {
    res.json(await countries.view((req.validated.params as CountryParam).market, (req.validated.query as CountryDaysQuery).days));
  },
  async countryGame(req: Request, res: Response): Promise<void> {
    const { market, game } = req.validated.params as CountryGameParam;
    res.json(await countries.game(market, game, (req.validated.query as CountryDaysQuery).days));
  },
  async setCountryLevels(req: Request, res: Response): Promise<void> {
    const { market, game } = req.validated.params as CountryGameParam;
    res.json(await countries.setLevels(market, game, req.validated.body as SetCountryLevelsBody, (req.validated.query as CountryDaysQuery).days, userId(req)));
  },
  /** Every game: what a person can ask for in it, and what was asked for lately. */
  async desk(_req: Request, res: Response): Promise<void> {
    res.json(await contentWishes.desk());
  },
  /** What was asked for one country. */
  async countryAsked(req: Request, res: Response): Promise<void> {
    res.json(await contentWishes.askedFor((req.validated.params as CountryParam).market));
  },
  /** The categories new questions can go to. */
  async wishCategories(req: Request, res: Response): Promise<void> {
    res.json({ categories: await countryOrders.categories((req.validated.query as { order: OrderGame }).order) });
  },
  async createWish(req: Request, res: Response): Promise<void> {
    res.status(201).json(await contentWishes.create(req.validated.body as CreateWishBody, userId(req)));
  },
  async cancelWish(req: Request, res: Response): Promise<void> {
    res.json(await contentWishes.cancel((req.validated.params as IdParam).id, userId(req)));
  },
  async createCountryOrder(req: Request, res: Response): Promise<void> {
    res.status(201).json(await countryOrders.create((req.validated.params as CountryParam).market, req.validated.body as CreateCountryOrderBody, userId(req)));
  },
  async cancelCountryOrder(req: Request, res: Response): Promise<void> {
    const { market, id } = req.validated.params as CountryOrderParam;
    res.json(await countryOrders.cancel(market, id, userId(req)));
  },
  /** Every game: who makes what it asks, whether that works, and how much was made lately. */
  async gameLines(_req: Request, res: Response): Promise<void> {
    res.json(withAge(await gameLines.list()));
  },
  async gameLine(req: Request, res: Response): Promise<void> {
    const { game } = req.validated.params as { game: string };
    const line = await gameLines.one(game);
    // Read now: the line itself may be a few seconds old, and a mark just made must be on it.
    const first = line.first && { ...line.first, page: await said(game, line.first.shelf, line.first.page, userId(req)) };
    res.json(withAge({ ...line, first }));
  },
  /** The questions themselves, by category, kind or day. */
  async gameItems(req: Request, res: Response): Promise<void> {
    const { game, shelf } = req.validated.params as { game: string; shelf: string };
    res.json(await said(game, shelf, await gameLines.items(game, shelf, req.validated.query as GameItemsQuery), userId(req)));
  },
  /** What the agents wrote on a day, question by question, with every step each one took. */
  async made(req: Request, res: Response): Promise<void> {
    res.json(await madeToday.view(req.validated.query as MadeQuery, userId(req)));
  },
  /** One question of the bank in every language it is written in. */
  async madeTexts(req: Request, res: Response): Promise<void> {
    res.json(await madeToday.texts((req.validated.params as { id: string }).id));
  },
  /** What every content agent does now, and what it made in the last 24 hours. */
  async agentsWork(_req: Request, res: Response): Promise<void> {
    res.json(withAge(await agentWork.view()));
  },
  /** The latest things one agent made. */
  async agentLatest(req: Request, res: Response): Promise<void> {
    res.json(await agentWork.latest((req.validated.params as { slug: string }).slug, userId(req)));
  },
  /** Good or bad, and why: one person's word on one item. */
  async setMark(req: Request, res: Response): Promise<void> {
    const { game, shelf } = req.validated.params as { game: string; shelf: string };
    // That list shows questions of the others: a mark is kept where the question itself is.
    if (shelf === 'judged') throw new NotFoundError('Mark it in the list it is asked from');
    res.json(await contentMarks.set(game, gameLines.shelf(game, shelf), req.validated.body as SetMarkBody, userId(req)));
  },
  async marks(req: Request, res: Response): Promise<void> {
    res.json(await contentMarks.view(req.validated.query as MarksQuery));
  },
  async settleMark(req: Request, res: Response): Promise<void> {
    res.json(await contentMarks.settle((req.validated.params as { id: string }).id, (req.validated.body as { settled: boolean }).settled, userId(req)));
  },
  /** How each game judges answers, and what the last check of real answers found. */
  async answerChecks(_req: Request, res: Response): Promise<void> {
    res.json(await answerChecks());
  },

  /** A text read as the games would read it. */
  async tryAnswer(req: Request, res: Response): Promise<void> {
    res.json(tryAnswer(req.validated.body as TryAnswer));
  },
  /** The games a typed answer can be tried in, by each game's own rules. */
  async trialGames(_req: Request, res: Response): Promise<void> {
    res.json({ games: answerTrial.games() });
  },
  async trialQuestions(req: Request, res: Response): Promise<void> {
    res.json(await answerTrial.questions((req.validated.params as { game: string }).game, (req.validated.query as { q?: string }).q));
  },
  async trialTry(req: Request, res: Response): Promise<void> {
    res.json(await answerTrial.try((req.validated.params as { game: string }).game, req.validated.body as TrialBody));
  },
  /** The Answer Tester: what it does now and what it tried; then what the games refused, and what was added. */
  async answerTester(_req: Request, res: Response): Promise<void> {
    res.json(await answerTester.overview());
  },
  async answerFinds(req: Request, res: Response): Promise<void> {
    res.json(await answerTester.finds(req.validated.query as FindsQuery));
  },
  async decideFind(req: Request, res: Response): Promise<void> {
    res.json(await answerTester.decide((req.validated.params as { id: string }).id, req.validated.body as DecideFind, req.user?.id));
  },
  /** What our football database holds: every club with its counts, and the faults found in it. */
  async football(_req: Request, res: Response): Promise<void> {
    res.json(await footballDatabase.list());
  },
  /** The same without the clubs, for the pages that only show totals. */
  async footballSummary(_req: Request, res: Response): Promise<void> {
    res.json(await footballDatabase.summary());
  },
  /** A machine: the football database's copy for HQ. Only from the computer it lives on. */
  async receiveFootball(req: Request, res: Response): Promise<void> {
    if (res.locals.makerHost !== 'facts') throw new AuthorizationError('The football database does not live on this machine');
    res.json(await footballDatabase.receive(req.validated.body as FootballCopy));
  },
  /** A machine: which stored boards the match records call wrong. Only from the computer they live on (watchMachineAuth). */
  async receiveFactDays(req: Request, res: Response): Promise<void> {
    res.json(await factDays.receive(req.validated.body as FactDays));
  },
  /** A machine: one day of refused answers, read again. Only from the computer the check runs on. */
  async receiveRefused(req: Request, res: Response): Promise<void> {
    if (res.locals.makerHost !== 'facts') throw new AuthorizationError('The answer check does not run on this machine');
    res.json(await refusedAnswers.receive(req.validated.body as RefusedReport));
  },
  /** The same machine: refused answers for the outside readers, and what they said of the ones before. */
  async refusalReads(req: Request, res: Response): Promise<void> {
    if (res.locals.makerHost !== 'facts') throw new AuthorizationError('The answer check does not run on this machine');
    res.json(await refusalReads.exchange(req.validated.body as RefusalReadsBody));
    },
  /** The data server: the log of a job that gave up, and what was said of the ones before. */
  async jobCauses(req: Request, res: Response): Promise<void> {
    if (res.locals.makerHost !== 'facts') throw new AuthorizationError('The jobs do not run on this machine');
    res.json(await jobCauses.exchange(req.validated.body as JobCausesBody));
  },
  /** The same computer: the answers players say were right, to be judged with the refused ones; and which of them it has. */
  async testerFacts(_req: Request, res: Response): Promise<void> {
    if (res.locals.makerHost !== 'facts') throw new AuthorizationError('The answer check does not run on this machine');
    res.json({ finds: await answerTester.factsForProof() });
  },
  async reportedAnswers(req: Request, res: Response): Promise<void> {
    if (res.locals.makerHost !== 'facts') throw new AuthorizationError('The answer check does not run on this machine');
    res.json(await playerReports.answers((req.validated.query as { limit: number }).limit));
  },
  async reportedAnswerLinks(req: Request, res: Response): Promise<void> {
    if (res.locals.makerHost !== 'facts') throw new AuthorizationError('The answer check does not run on this machine');
    res.json(await playerReports.linkAnswers(req.validated.body as Parameters<typeof playerReports.linkAnswers>[0]));
  },
  async reportedAnswersRead(req: Request, res: Response): Promise<void> {
    if (res.locals.makerHost !== 'facts') throw new AuthorizationError('The answer check does not run on this machine');
    res.json(await playerReports.answersRead((req.validated.body as { ids: string[] }).ids));
  },
  /** A machine: who joined which club this season, from the Transfer Watcher. */
  async receiveTransfers(req: Request, res: Response): Promise<void> {
    if (res.locals.makerHost !== 'facts') throw new AuthorizationError('The Transfer Watcher does not run on this machine');
    const report = req.validated.body as TransfersReport;
    res.json({ ...(await transfers.receive(report)), news: await transferScout.matched(report.news) });
  },
  /** The same machine: what the Transfer Scout found, to put into the football database. */
  async transferNews(_req: Request, res: Response): Promise<void> {
    if (res.locals.makerHost !== 'facts') throw new AuthorizationError('The Transfer Watcher does not run on this machine');
    res.json(await transferScout.forDatabase());
  },
  /** The same machine: the footballers Football Treble sells now, and a new list of them. */
  async trebleMenNow(_req: Request, res: Response): Promise<void> {
    if (res.locals.makerHost !== 'facts') throw new AuthorizationError('Football Treble’s list is not made on this machine');
    res.json(await trebleMen.forMaker());
  },
  async receiveTrebleMen(req: Request, res: Response): Promise<void> {
    if (res.locals.makerHost !== 'facts') throw new AuthorizationError('Football Treble’s list is not made on this machine');
    res.json(await trebleMen.receive(req.validated.body as TrebleMenBody));
  },
  async putTrebleMen(req: Request, res: Response): Promise<void> {
    res.json(await trebleMen.put((req.validated.params as { list: string }).list, req.user?.id));
  },
  async transferScout(_req: Request, res: Response): Promise<void> {
    res.json(await transferScout.view());
  },
  async transfers(req: Request, res: Response): Promise<void> {
    res.json(await transfers.view(req.validated.query as TransfersQuery));
  },
  /** Typed answers our games refused: per day and game, and the ones that were right or need a look. */
  async refused(req: Request, res: Response): Promise<void> {
    const [list, reports] = [await refusedAnswers.list(req.validated.query as RefusedQuery), await playerReports.summary().catch((err: unknown) => { logger.warn({ err }, 'Players’ reports unavailable'); return null; })];
    res.json({ ...list, reports });
  },
  /** What players reported in the games, a page at a time, and "It is fine" for one of them. */
  async playerReports(req: Request, res: Response): Promise<void> {
    res.json(await playerReports.list(req.validated.query as ReportsQuery));
  },
  async playerReportFinderPreview(req: Request, res: Response): Promise<void> {
    res.json(await playerReports.finderPreview(req.user?.id));
  },
  async playerReportFine(req: Request, res: Response): Promise<void> {
    res.json(await playerReports.fine(req.validated.body as CloseReport, req.user?.id));
  },
  async playerReportReopen(req: Request, res: Response): Promise<void> {
    res.json(await playerReports.reopen(req.validated.body as ReopenReport, req.user?.id));
  },
  async decideRefused(req: Request, res: Response): Promise<void> {
    res.json(await refusedAnswers.decide((req.validated.params as { id: string }).id, req.validated.body as DecideRefused, req.user?.id));
  },
  async footballPeople(req: Request, res: Response): Promise<void> {
    res.json(await footballDatabase.people((req.validated.query as { q: string }).q));
  },
  async footballClub(req: Request, res: Response): Promise<void> {
    res.json(await footballDatabase.club((req.validated.params as { id: string }).id));
  },
  /** Everything that makes content outside HQ's own agents. */
  async makers(_req: Request, res: Response): Promise<void> {
    res.json(await makersService.list());
  },
  /** Kick Off's copies that are not as in the question bank. */
  async kickOffCopies(req: Request, res: Response): Promise<void> {
    res.json({ ...(await kickOffCopies.status(req.validated.query as CopiesQuery)), can: await harnessService.mayDecideCopies(userId(req)) });
  },
  async kickOffCopy(req: Request, res: Response): Promise<void> {
    res.json(await kickOffCopies.pair((req.validated.params as { id: string }).id));
  },
  async keepKickOffCopy(req: Request, res: Response): Promise<void> {
    res.json(await harnessService.keepCopy((req.validated.params as { id: string }).id, req.validated.body as KeepCopyBody, userId(req)));
  },
  /** What really came out for every game, the AI accounts, and what somebody must hear of. */
  async output(_req: Request, res: Response): Promise<void> {
    res.json(await output.board());
  },
  async makerCosts(req: Request, res: Response): Promise<void> {
    const { proofTables } = await import('./harness.evidence.js');
    const board = { ...await makerCosts.board(), tables: await proofTables() };
    if (req.accepts(['json', 'html']) === 'html') {
      res.type('html').send(makerCosts.page(board));
      return;
    }
    res.json(board);
  },
  /** How much of what players get was read by a checker. */
  async reads(_req: Request, res: Response): Promise<void> {
    res.json(await readsBoard.get());
  },
  async outputAlarms(_req: Request, res: Response): Promise<void> {
    res.json(await output.alarms());
  },
  async switchMaker(req: Request, res: Response): Promise<void> {
    res.json(await makersService.setOn((req.validated.params as { id: string }).id, (req.validated.body as { on: boolean }).on, req.user?.id));
  },
  async runMaker(req: Request, res: Response): Promise<void> {
    res.json(await makersService.runNow((req.validated.params as { id: string }).id, req.user?.id));
  },
  async switchAgent(req: Request, res: Response): Promise<void> {
    res.json(await makersService.setAgent((req.validated.params as { slug: string }).slug, (req.validated.body as { on: boolean }).on, req.user?.id));
  },
  async syncMakers(req: Request, res: Response): Promise<void> {
    res.json(await makersService.sync(res.locals.makerHost as MakerHost, req.validated.body as MakerSync));
  },
  /** What players get from one game on one day. */
  async contentDay(req: Request, res: Response): Promise<void> {
    const { game, day } = req.validated.params as { game: string; day: string };
    res.json(await contentMap.day(game, day));
  },
  /** Stored days that today's facts say are wrong. */
  async hurtDays(_req: Request, res: Response): Promise<void> {
    res.json(await hurtDays.board());
  },
  async remakeHurtDay(req: Request, res: Response): Promise<void> {
    res.status(202).json(await harnessService.remakeHurtDay(hurtDayOf(req), userId(req)));
  },
  async undoHurtDay(req: Request, res: Response): Promise<void> {
    res.json(await harnessService.undoHurtDay({ ...hurtDayOf(req), plan: (req.validated.body as { plan: string }).plan }, userId(req)));
  },
  /** The Day Builder: days ahead and rounds on their way, per daily game. */
  async days(_req: Request, res: Response): Promise<void> {
    res.json(await harnessService.days());
  },
  async dayRounds(req: Request, res: Response): Promise<void> {
    res.json(await harnessService.dayRounds((req.validated.params as { game: string }).game));
  },
  async buildDays(req: Request, res: Response): Promise<void> {
    res.status(202).json(await harnessService.buildDays((req.validated.params as { game: string }).game, userId(req)));
  },
  async releaseDayRound(req: Request, res: Response): Promise<void> {
    const { game, id } = req.validated.params as { game: string; id: string };
    res.json(await harnessService.releaseDayRound(game, id, (req.validated.body as { version: string }).version, userId(req)));
  },
  async restoreDayRound(req: Request, res: Response): Promise<void> {
    const { game, id } = req.validated.params as { game: string; id: string };
    res.json(await harnessService.restoreDayRound(game, id, (req.validated.body as { version: string }).version, userId(req)));
  },
  /** Investor outreach (founders only). */
  async outreach(req: Request, res: Response): Promise<void> {
    res.json(await harnessService.outreach(userId(req)));
  },
  async outreachMessages(req: Request, res: Response): Promise<void> {
    res.json(await harnessService.outreachMessages((req.validated.params as IdParam).id, userId(req)));
  },
  async updateOutreach(req: Request, res: Response): Promise<void> {
    res.json(await harnessService.updateOutreach(req.validated.body as OutreachSettings, userId(req)));
  },
  async setInvestor(req: Request, res: Response): Promise<void> {
    res.json(await harnessService.setInvestor((req.validated.params as IdParam).id, req.validated.body as SetInvestorBody, userId(req)));
  },
  async decideInvestorReply(req: Request, res: Response): Promise<void> {
    res.json(await harnessService.decideInvestorReply((req.validated.params as IdParam).id, req.validated.body as DecideReplyBody, userId(req)));
  },
  /** What players wrote to us, with the Feedback Reader's recap. */
  async feedback(_req: Request, res: Response): Promise<void> {
    res.json(await harnessService.feedback());
  },
  async readFeedback(req: Request, res: Response): Promise<void> {
    res.status(202).json(await harnessService.readFeedback(userId(req)));
  },
  async importFeedbackEmails(req: Request, res: Response): Promise<void> {
    res.status(202).json(await harnessService.importFeedbackEmails(userId(req)));
  },
  async createIdea(req: Request, res: Response): Promise<void> {
    res.status(201).json(await harnessService.createIdea(req.validated.body as CreateIdeaBody, userId(req)));
  },
  async scoutIdeas(req: Request, res: Response): Promise<void> {
    res.status(202).json(await harnessService.scoutIdeas((req.validated.body as ScoutIdeasBody).market, userId(req)));
  },
  async acceptIdea(req: Request, res: Response): Promise<void> {
    res.json(await harnessService.acceptIdea((req.validated.params as IdParam).id, userId(req), (req.validated.body as AcceptIdeaBody | undefined)?.actions));
  },
  async refuseIdea(req: Request, res: Response): Promise<void> {
    res.json(await harnessService.refuseIdea((req.validated.params as IdParam).id, (req.validated.body as RefuseIdeaBody).reason, userId(req)));
  },
  /** Work on the game that the engineers build by hand. */
  async engineering(_req: Request, res: Response): Promise<void> {
    res.json(await harnessService.engineering());
  },
  async setEngTask(req: Request, res: Response): Promise<void> {
    res.json(await harnessService.setEngTask((req.validated.params as IdParam).id, (req.validated.body as SetEngTaskBody).status, userId(req)));
  },
  async buildGameChange(req: Request, res: Response): Promise<void> {
    res.json(await harnessService.buildGameChange((req.validated.params as IdParam).id, userId(req)));
  },
  async mergeGameChange(req: Request, res: Response): Promise<void> {
    res.json(await harnessService.mergeGameChange((req.validated.params as IdParam).id, (req.validated.body as MergeGameChangeBody).seen, userId(req)));
  },
  async discardGameChange(req: Request, res: Response): Promise<void> {
    res.json(await harnessService.discardGameChange((req.validated.params as IdParam).id, userId(req)));
  },
  async overview(_req: Request, res: Response): Promise<void> {
    res.json(await harnessService.overview());
  },
  async updateSettings(req: Request, res: Response): Promise<void> {
    res.json(await harnessService.updateSettings(req.validated.body as UpdateHarnessSettingsBody, userId(req)));
  },
  async setSeatEmail(req: Request, res: Response): Promise<void> {
    const { id } = req.validated.params as SeatParam;
    res.json(await harnessService.setSeatEmail(id, (req.validated.body as SetSeatEmailBody).email, userId(req)));
  },
  async refreshAccounts(req: Request, res: Response): Promise<void> {
    res.json(await harnessService.refreshAccounts(userId(req)));
  },
  async setPolicy(req: Request, res: Response): Promise<void> {
    const { key } = req.validated.params as PolicyKeyParam;
    res.json(await harnessService.setPolicy(key, (req.validated.body as SetPolicyBody).value, userId(req)));
  },
  async setSteering(req: Request, res: Response): Promise<void> {
    const { categoryId } = req.validated.params as CategoryParam;
    res.json(await harnessService.setSteering(categoryId, req.validated.body as SetSteeringBody, userId(req)));
  },
  async setDirection(req: Request, res: Response): Promise<void> {
    res.json(await harnessService.setDirection((req.validated.body as SetDirectionBody).direction, userId(req)));
  },
  async createRequest(req: Request, res: Response): Promise<void> {
    res.status(201).json(await harnessService.createRequest(req.validated.body as CreateRequestBody, userId(req)));
  },
  async cancelRequest(req: Request, res: Response): Promise<void> {
    const { briefId } = req.validated.params as BriefParam;
    res.json(await harnessService.cancelRequest(briefId, userId(req)));
  },
  async itemAction(req: Request, res: Response): Promise<void> {
    const { itemId } = req.validated.params as ItemParam;
    res.json(await harnessService.itemAction(itemId, req.validated.body as ItemActionBody, userId(req)));
  },
  async createEvent(req: Request, res: Response): Promise<void> {
    res.status(201).json(await harnessService.createEvent(req.validated.body as CreateEventBody, userId(req)));
  },
  async cancelEvent(req: Request, res: Response): Promise<void> {
    res.json(await harnessService.cancelEvent((req.validated.params as IdParam).id, userId(req)));
  },
  async createProposal(req: Request, res: Response): Promise<void> {
    res.status(201).json(await harnessService.createProposal(req.validated.body as CreateProposalBody, userId(req)));
  },
  async proposalGoLive(req: Request, res: Response): Promise<void> {
    res.json(await harnessService.proposalGoLive((req.validated.params as IdParam).id, userId(req)));
  },
  async cancelProposal(req: Request, res: Response): Promise<void> {
    res.json(await harnessService.cancelProposal((req.validated.params as IdParam).id, userId(req)));
  },
  async createAsk(req: Request, res: Response): Promise<void> {
    res.status(201).json(await harnessService.createAsk((req.validated.body as CreateAskBody).message, userId(req)));
  },
  async applyAsk(req: Request, res: Response): Promise<void> {
    res.json(await harnessService.applyAsk((req.validated.params as IdParam).id, (req.validated.body as ApplyAskBody).indexes, userId(req)));
  },
  async swapShowQuestion(req: Request, res: Response): Promise<void> {
    res.json(await harnessService.swapShowQuestion((req.validated.params as IdParam).id, req.validated.body as SwapShowQuestionBody, userId(req)));
  },
  async checkShowPack(req: Request, res: Response): Promise<void> {
    res.json(await harnessService.checkShowPack((req.validated.params as IdParam).id, userId(req)));
  },
  async newShowPack(req: Request, res: Response): Promise<void> {
    res.json(await harnessService.newShowPack((req.validated.params as IdParam).id, userId(req)));
  },
  async showEmailState(req: Request, res: Response): Promise<void> {
    res.json(await harnessService.showEmailState(userId(req)));
  },
  async testShowEmail(req: Request, res: Response): Promise<void> {
    res.json(await harnessService.testShowEmail(userId(req)));
  },
  async sendShowEmail(req: Request, res: Response): Promise<void> {
    res.status(202).json(await harnessService.sendShowEmail((req.validated.body as SendShowEmailBody).eventDate, userId(req)));
  },
  async approveShowPack(req: Request, res: Response): Promise<void> {
    res.json(await harnessService.approveShowPack((req.validated.params as IdParam).id, (req.validated.body as ApproveShowPackBody).seen, userId(req)));
  },
  async dismissAsk(req: Request, res: Response): Promise<void> {
    res.json(await harnessService.dismissAsk((req.validated.params as IdParam).id, userId(req)));
  },
  /** HQ -> Local content (Tato's desk): access probe, fast prepared read, review/undo, orders, and ideas. */
  async localDeskMe(req: Request, res: Response): Promise<void> {
    const admin = req.user?.role === 'admin';
    // (Goals and answers have pages of their own for admins, and their menu has no numbers.)
    if (admin) return void res.json({ localEditor: true, role: 'admin', rights: { desk: true, goals: false, answers: false } });
    const rights = await editorRights(req.user?.id);
    res.json({ localEditor: true, role: 'local_editor', rights, waiting: await editorPages.waiting(rights, localDeskActor(req)!) });
  },
  async editorGoals(req: Request, res: Response): Promise<void> {
    res.json(await editorPages.goals(localDeskActor(req)!));
  },
  async editorDecideGoal(req: Request, res: Response): Promise<void> {
    res.json(await editorPages.decideGoal((req.validated.params as IdParam).id, req.validated.body as EditorGoalBody, localDeskActor(req)!));
  },
  async editorAnswers(req: Request, res: Response): Promise<void> {
    res.json(await editorPages.answers(localDeskActor(req)!));
  },
  async editorDecideDoubt(req: Request, res: Response): Promise<void> {
    res.json(await editorPages.decideDoubt((req.validated.params as IdParam).id, req.validated.body as EditorAnswerBody, localDeskActor(req)!));
  },
  async editorDecideRefused(req: Request, res: Response): Promise<void> {
    res.json(await editorPages.decideRefused((req.validated.params as IdParam).id, req.validated.body as EditorAnswerBody, localDeskActor(req)!));
  },
  editorUndo: (page: EditorPage) => async (req: Request, res: Response): Promise<void> => {
    res.json(await editorPages.undo(page, (req.validated.params as LocalDeskDecisionParam).decisionId, localDeskActor(req)!));
  },
  async localDeskRead(req: Request, res: Response): Promise<void> {
    res.json(await localDesk.read(localDeskActor(req), (req.validated?.query ?? {}) as LocalDeskReadQuery));
  },
  async localDeskReview(req: Request, res: Response): Promise<void> {
    res.json(await localDesk.review((req.validated.params as LocalDeskReviewParam).itemId, req.validated.body as LocalDeskReviewBody, localDeskActor(req)));
  },
  async localDeskBringBack(req: Request, res: Response): Promise<void> {
    res.json(await localDesk.bringBack((req.validated.params as LocalDeskReviewParam).itemId, req.validated.body as LocalDeskBringBackBody, localDeskActor(req)));
  },
  async localDeskReadIt(req: Request, res: Response): Promise<void> {
    res.json(await localDesk.readIt((req.validated.params as LocalDeskReviewParam).itemId, req.validated.body as LocalDeskReadItBody, localDeskActor(req)));
  },
  async localDeskUndoDecision(req: Request, res: Response): Promise<void> {
    res.json(await localDesk.undoDecision((req.validated.params as LocalDeskDecisionParam).decisionId, localDeskActor(req)));
  },
  async localDeskCreateOrder(req: Request, res: Response): Promise<void> {
    res.status(201).json(await localDesk.createOrder(req.validated.body as LocalDeskCreateOrderBody, localDeskActor(req)));
  },
  async localDeskPress(req: Request, res: Response): Promise<void> {
    res.json(await localDesk.press((req.validated.params as LocalDeskPressParam).requestKey, localDeskActor(req)));
  },
  async localDeskGiveUpPress(req: Request, res: Response): Promise<void> {
    res.json(await localDesk.giveUpPress((req.validated.params as LocalDeskPressParam).requestKey, localDeskActor(req)));
  },
  async localDeskCancelOrder(req: Request, res: Response): Promise<void> {
    res.json(await localDesk.cancelOrder((req.validated.params as LocalDeskOrderParam).orderId, localDeskActor(req)));
  },
  async localDeskCancelRefill(req: Request, res: Response): Promise<void> {
    res.json(await localDesk.cancelRefill((req.validated.params as LocalDeskOrderParam).orderId, localDeskActor(req)));
  },
  async localDeskConfirmIdea(req: Request, res: Response): Promise<void> {
    res.status(201).json(await localDesk.confirmIdea((req.validated.params as LocalDeskIdeaParam).ideaId, req.validated.body as LocalDeskConfirmIdeaBody, localDeskActor(req)));
  },
  async localDeskStopCampaign(req: Request, res: Response): Promise<void> {
    res.json(await localDesk.stopCampaign((req.validated.params as LocalDeskCampaignParam).campaignId, localDeskActor(req)));
  },
  async localDeskStopTopic(req: Request, res: Response): Promise<void> {
    res.json(await localDesk.stopTopic((req.validated.params as LocalDeskTopicParam).topicId, localDeskActor(req)));
  },
  async localDeskDeclineIdea(req: Request, res: Response): Promise<void> {
    res.json(await localDesk.declineIdea((req.validated.params as LocalDeskIdeaParam).ideaId, req.validated.body as LocalDeskDeclineIdeaBody, localDeskActor(req)));
  },
  /** Admin-only management of people who can open /hq/local. */
  async localDeskEditorsList(_req: Request, res: Response): Promise<void> {
    res.json(await localDeskEditorsService.list());
  },
  async localDeskEditorsAdd(req: Request, res: Response): Promise<void> {
    const actorId = userId(req);
    if (!actorId) throw new AuthorizationError('Authentication required');
    const result = await localDeskEditorsService.add(req.validated.body as LocalDeskEditorAddBody, actorId);
    res.status(result.alreadyActive ? 200 : 201).json(result);
  },
  async localDeskEditorsRight(req: Request, res: Response): Promise<void> {
    const actorId = userId(req);
    if (!actorId) throw new AuthorizationError('Authentication required');
    res.json(await localDeskEditorsService.setRight((req.validated.params as LocalDeskEditorParam).userId, req.validated.body as LocalDeskEditorRightBody, actorId));
  },
  async localDeskEditorsDisable(req: Request, res: Response): Promise<void> {
    const actorId = userId(req);
    if (!actorId) throw new AuthorizationError('Authentication required');
    const { userId: targetId } = req.validated.params as LocalDeskEditorParam;
    res.json(await localDeskEditorsService.disable(targetId, actorId));
  },
};

function localDeskActor(req: Request): LocalDeskActor | null {
  if (!req.user?.id) return null;
  return {
    id: req.user.id,
    name: req.user.nickname?.trim() || req.user.email?.trim() || req.user.id,
    isAdmin: req.user.role === 'admin',
  };
}
