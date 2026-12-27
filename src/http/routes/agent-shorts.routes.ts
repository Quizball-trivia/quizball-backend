import { Router } from 'express';
import { shortsMachineAuth } from '../middleware/maker-machine-auth.js';
import { validate } from '../middleware/validate.js';
import { shortsLinkSchema, shortsService, shortsSyncSchema, shortsUploadSchema, type ShortsLink, type ShortsSync, type ShortsUpload } from '../../modules/harness/harness.shorts.js';

// The server that makes the Shorts, with its own token: "this is what the page shows, what is there to do?" and "where does this file go?".
const router = Router();
router.use(shortsMachineAuth);
router.post('/sync', validate({ body: shortsSyncSchema }), async (req, res) => { res.json(await shortsService.sync(req.validated.body as ShortsSync)); });
router.post('/upload', validate({ body: shortsUploadSchema }), async (req, res) => { res.json(await shortsService.uploadLink(req.validated.body as ShortsUpload)); });
router.post('/link', validate({ body: shortsLinkSchema }), async (req, res) => { res.json(await shortsService.link(req.validated.body as ShortsLink)); });

export const agentShortsRoutes = router;
