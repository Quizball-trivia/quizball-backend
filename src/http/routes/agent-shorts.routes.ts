import { Router } from 'express';
import { shortsMachineAuth } from '../middleware/maker-machine-auth.js';
import { validate } from '../middleware/validate.js';
import { shortsService, shortsSyncSchema, shortsUploadSchema, type ShortsSync, type ShortsUpload } from '../../modules/harness/harness.shorts.js';

// The server that makes the Shorts, with its own token: "this is what the page shows, what is there to do?" and "where does this file go?".
const router = Router();
router.use(shortsMachineAuth);
router.post('/sync', validate({ body: shortsSyncSchema }), async (req, res) => { res.json(await shortsService.sync(req.validated.body as ShortsSync)); });
router.post('/upload', validate({ body: shortsUploadSchema }), async (req, res) => { res.json(await shortsService.uploadLink(req.validated.body as ShortsUpload)); });

export const agentShortsRoutes = router;
