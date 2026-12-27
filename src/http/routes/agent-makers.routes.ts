import { Router } from 'express';
import { makerMachineAuth } from '../middleware/maker-machine-auth.js';
import { validate } from '../middleware/validate.js';
import { answersQuerySchema, answersReadSchema, footballCopySchema, harnessController, makerSyncBodySchema, refusalReadsBodySchema, refusedReportSchema, transfersReportSchema } from '../../modules/harness/index.js';

// The machines that run content makers outside HQ: "may I run?", "this is what happened", the football database's
// copy for HQ, the refused answers its daily check read again, the transfers of the season, and what stands still. Nothing else.
const router = Router();
router.use(makerMachineAuth);
router.post('/sync', validate({ body: makerSyncBodySchema }), harnessController.syncMakers);
router.post('/football', validate({ body: footballCopySchema }), harnessController.receiveFootball);
router.post('/refused', validate({ body: refusedReportSchema }), harnessController.receiveRefused);
router.post('/refused/reads', validate({ body: refusalReadsBodySchema }), harnessController.refusalReads);
router.get('/reported-answers', validate({ query: answersQuerySchema }), harnessController.reportedAnswers);
router.post('/reported-answers/read', validate({ body: answersReadSchema }), harnessController.reportedAnswersRead);
router.post('/transfers', validate({ body: transfersReportSchema }), harnessController.receiveTransfers);
router.get('/alarms', harnessController.outputAlarms);
router.get('/transfers/news', harnessController.transferNews);

export const agentMakersRoutes = router;
