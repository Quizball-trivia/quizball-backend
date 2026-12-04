import { Router } from 'express';
import { z } from 'zod';
import { authMiddleware } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { AppError, ErrorCode } from '../../core/errors.js';
import { BADGE_BY_KEY, badgesVisible } from '../../modules/badges/badges.definitions.js';
import { cabinetFor } from '../../modules/badges/badges.compose.js';
import { badgesRepo } from '../../modules/badges/badges.repo.js';
import { nameCategories, scopeParams } from '../../modules/badges/badges.flair.js';
import { assertCapability } from '../../modules/users/capabilities.js';
import { unlockFeedActive } from '../../modules/unlocks/unlocks.record.js';

const router = Router();
router.use(authMiddleware);

const assertOn = () => {
  if (!badgesVisible()) throw new AppError('Badges are switched off', 403, ErrorCode.FEATURE_DISABLED);
};

/** The caller's cabinet: every badge (earned and locked, with progress), the cabinet tier, streaks, titles, pins. */
router.get('/me', async (req, res) => {
  assertCapability(req.user!, 'wallet');
  res.setHeader('Cache-Control', 'private, no-store');
  res.json(await cabinetFor(req.user!.id));
});

/** Badges granted or raised in the last 10 minutes and not seen yet (the unlock strip after a result). */
router.get('/me/new', async (req, res) => {
  assertCapability(req.user!, 'wallet');
  res.setHeader('Cache-Control', 'private, no-store');
  // The unlock feed announces new grades while it is on (never both).
  if (!badgesVisible() || (await unlockFeedActive())) {
    res.json({ badges: [] });
    return;
  }
  const rows = (await badgesRepo.recentUnseen(req.user!.id, 10)).filter((g) => g.badge_key !== 'professor' && !BADGE_BY_KEY.get(g.badge_key)?.titleOnly);
  const badges = rows.map((g) => ({ ref: `grant:${g.id}`, badge: g.badge_key, scope: g.scope_key, params: scopeParams(g.scope_key), grade: g.grade, at: g.graded_at.toISOString() }));
  await nameCategories(badges.map((b) => b.params));
  res.json({ badges });
});

const seenBodySchema = z.object({ refs: z.array(z.string().min(3).max(80).regex(/^(grant|event|legacy):[A-Za-z0-9_-]+$/)).min(1).max(100) }).strict();

/** Marks badges seen (the cabinet's dots; the event ceremony's own seen state is separate). */
router.post('/me/seen', validate({ body: seenBodySchema }), async (req, res) => {
  assertCapability(req.user!, 'wallet');
  assertOn();
  await badgesRepo.markSeen(req.user!.id, (req.validated.body as z.infer<typeof seenBodySchema>).refs);
  res.status(204).end();
});

export { router as badgesRoutes };
