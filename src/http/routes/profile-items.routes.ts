import { Router } from 'express';
import { authMiddleware } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { assertCapability } from '../../modules/users/capabilities.js';
import { storeService } from '../../modules/store/store.service.js';
import { cardAnimationBodySchema, profileItemsService, type CardAnimationBody } from '../../modules/profile-items/profile-items.service.js';
import { zoneQuoteParamsSchema } from '../../modules/zone-items/zone-items.service.js';
import { getProfileSettings, setProfileSettings } from '../../modules/profile-items/profile-showcase.service.js';
import { profileSettingsBodySchema, type ProfileSettingsBody } from '../../modules/profile-items/profile-privacy.js';
import { getIdentityLoadout, identityLoadoutBodySchema, setIdentityLoadout, type IdentityLoadoutBody } from '../../modules/profile-items/profile-items.loadout.js';

const router = Router();

router.use(authMiddleware);

/** The caller's card animations: owned ids, the picked one, the Animate-my-card switch. */
router.get('/card-animations', async (req, res) => {
  assertCapability(req.user!, 'wallet');
  res.setHeader('Cache-Control', 'private, no-store');
  res.json(await profileItemsService.getCardAnimations(req.user!.id));
});

/** { animation?: id | null, on?: boolean }: pick (owned only; null = the free default) and/or switch on/off. */
router.put('/card-animations', validate({ body: cardAnimationBodySchema }), async (req, res) => {
  assertCapability(req.user!, 'wallet');
  res.setHeader('Cache-Control', 'private, no-store');
  res.json(await profileItemsService.setCardAnimation(req.user!.id, req.validated.body as CardAnimationBody));
});

/** The identity loadout: frame (+ stamp of an earned one), earned title, pinned badges, home stadium, and what the caller owns. */
router.get('/loadout', async (req, res) => {
  assertCapability(req.user!, 'wallet');
  res.setHeader('Cache-Control', 'private, no-store');
  res.json(await getIdentityLoadout(req.user!.id));
});

/** { frame?: id | null, frameStamp?: ref | null, title?: { id, ref } | null, pins?: ref[] ≤ 3, stadium?: id | null }: owned / earned only. */
router.put('/loadout', validate({ body: identityLoadoutBodySchema }), async (req, res) => {
  assertCapability(req.user!, 'wallet');
  res.setHeader('Cache-Control', 'private, no-store');
  res.json(await setIdentityLoadout(req.user!.id, req.validated.body as IdentityLoadoutBody));
});

/** What a profile item costs this account now (the bundle: 25 % off the animations not owned yet). */
router.get('/quote/:slug', validate({ params: zoneQuoteParamsSchema }), async (req, res) => {
  assertCapability(req.user!, 'wallet');
  res.setHeader('Cache-Control', 'private, no-store');
  res.json(await storeService.quoteGameItem(req.user!.id, (req.validated.params as { slug: string }).slug));
});

/** Season 3 profile settings: who sees the Collection and the Stats (everyone | friends | only_me), the Showcase picks. */
router.get('/profile-settings', async (req, res) => {
  assertCapability(req.user!, 'wallet');
  res.setHeader('Cache-Control', 'private, no-store');
  res.json(await getProfileSettings(req.user!.id));
});

/** { collectionVisibility?, statsVisibility?, showcase?: keys[] ≤ 5 | null }: showcase keys must be owned now. */
router.put('/profile-settings', validate({ body: profileSettingsBodySchema }), async (req, res) => {
  assertCapability(req.user!, 'wallet');
  res.setHeader('Cache-Control', 'private, no-store');
  res.json(await setProfileSettings(req.user!.id, req.validated.body as ProfileSettingsBody));
});

export { router as profileItemsRoutes };
