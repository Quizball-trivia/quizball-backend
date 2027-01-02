import { observe, watchSnapshot } from '../../modules/harness/harness.evidence.js';
import { Router } from 'express';
import { makerMachineAuth, watchMachineAuth } from '../middleware/maker-machine-auth.js';
import { validate } from '../middleware/validate.js';
import { answerLinksSchema, answersQuerySchema, answersReadSchema, factDaysSchema, footballCopySchema, harnessController, jobCausesBodySchema, makerSyncBodySchema, refusalReadsBodySchema, refusedReportSchema, transfersReportSchema, trebleMenBodySchema } from '../../modules/harness/index.js';

// The machines that run content makers outside HQ: "may I run?", "this is what happened", the football database's
// copy for HQ, which stored boards its records call wrong, the refused answers its daily check read again, the transfers
// of the season. Nothing else.
// What stands still is for the one that sends the message.
const router = Router();
router.use(makerMachineAuth);
router.post('/sync', validate({ body: makerSyncBodySchema }), harnessController.syncMakers);
router.post('/football', validate({ body: footballCopySchema }), harnessController.receiveFootball);
router.post('/fact-days', watchMachineAuth, validate({ body: factDaysSchema }), harnessController.receiveFactDays);
router.post('/refused', validate({ body: refusedReportSchema }), harnessController.receiveRefused);
router.post('/refused/reads', validate({ body: refusalReadsBodySchema }), harnessController.refusalReads);
router.post('/causes', validate({ body: jobCausesBodySchema }), harnessController.jobCauses);
router.get('/tester-facts', harnessController.testerFacts);
router.get('/reported-answers', validate({ query: answersQuerySchema }), harnessController.reportedAnswers);
router.post('/reported-answers/links', validate({ body: answerLinksSchema }), harnessController.reportedAnswerLinks);
router.post('/reported-answers/read', validate({ body: answersReadSchema }), harnessController.reportedAnswersRead);
router.post('/transfers', validate({ body: transfersReportSchema }), harnessController.receiveTransfers);
router.post('/alarms', watchMachineAuth, validate({ body: watchSnapshot }), async (req, res) => {
  const { source, alarms } = watchSnapshot.parse(req.validated.body);
  await observe(source, alarms, new Date());
  res.sendStatus(204);
});
router.get('/alarms', watchMachineAuth, harnessController.outputAlarms);
router.get('/transfers/news', harnessController.transferNews);
router.get('/treble-men', harnessController.trebleMenNow);
router.post('/treble-men', validate({ body: trebleMenBodySchema }), harnessController.receiveTrebleMen);

export const agentMakersRoutes = router;
