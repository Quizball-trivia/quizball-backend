import { Router } from 'express';
import { makerMachineAuth } from '../middleware/maker-machine-auth.js';
import { validate } from '../middleware/validate.js';
import { footballCopySchema, harnessController, makerSyncBodySchema, refusedReportSchema } from '../../modules/harness/index.js';

// The machines that run content makers outside HQ: "may I run?", "this is what happened", the football database's
// copy for HQ, and the refused answers its daily check read again. Nothing else.
const router = Router();
router.use(makerMachineAuth);
router.post('/sync', validate({ body: makerSyncBodySchema }), harnessController.syncMakers);
router.post('/football', validate({ body: footballCopySchema }), harnessController.receiveFootball);
router.post('/refused', validate({ body: refusedReportSchema }), harnessController.receiveRefused);

export const agentMakersRoutes = router;
