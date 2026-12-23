import type { Request, Response } from 'express';
import { AuthenticationError, ConflictError, NotFoundError } from '../../core/errors.js';
import { isLegacyApp } from '../../http/legacy-app.js';
import { verifiedDailies } from './verified/flag.js';
import { dailyChallengesService } from './daily-challenges.service.js';
import { dailyChallengeAttempts, type AttemptAction } from './verified/attempt.service.js';
import { rulesFor } from './verified/attempt.rules.js';
import type {
  CompleteDailyChallengeBody,
  DailyChallengeLocaleQuery,
  DailyChallengeParam,
  SetDailyComebackReminderBody,
  UpdateDailyChallengeConfigBody,
  PassChainLinkBody,
} from './daily-challenges.schemas.js';

export { verifiedDailies };

/** Under Season 3 a challenge without server rules (FIFA Cards, retired) is not playable: its session carries answers. */
export function assertVerifiable(challengeType: string): void {
  if (!rulesFor(challengeType as never)) throw new NotFoundError('Daily challenge not available');
}

export function attemptRequired(): never {
  throw new ConflictError('Daily challenge results are recorded by the server', { reason: 'attempt_required' });
}

function getRequestLocale(req: Request): string | undefined {
  const query = req.validated.query as DailyChallengeLocaleQuery | undefined;
  if (query?.locale) {
    return query.locale;
  }

  const acceptLanguage = req.headers['accept-language'];
  if (typeof acceptLanguage !== 'string') {
    return undefined;
  }

  return acceptLanguage.split(',')[0]?.trim();
}

export const dailyChallengesController = {
  async list(req: Request, res: Response): Promise<void> {
    const items = await dailyChallengesService.listActiveChallenges(req.user!.id, getRequestLocale(req));
    res.json({ items });
  },

  async recommendations(req: Request, res: Response): Promise<void> {
    const query = req.validated.query as { locale?: string; justPlayed?: string; limit?: number };
    const items = await dailyChallengesService.listRecommendations(
      req.user!.id,
      query.justPlayed,
      query.limit ?? 2,
      getRequestLocale(req)
    );
    res.json({ items });
  },

  async statSniperLeaderboard(req: Request, res: Response): Promise<void> {
    res.json(await dailyChallengesService.getStatSniperLeaderboard(req.user!.id));
  },

  async passChainLink(req: Request, res: Response): Promise<void> {
    const body = req.validated.body as PassChainLinkBody;
    const result = await dailyChallengesService.linkPassChain(req.user!.id, body, body.locale ?? getRequestLocale(req));
    res.json(result);
  },

  async createSession(req: Request, res: Response): Promise<void> {
    const { challengeType } = req.validated.params as DailyChallengeParam;
    if (verifiedDailies() && !isLegacyApp(req)) {
      assertVerifiable(challengeType);
      res.json(await dailyChallengeAttempts.start({ kind: 'member', userId: req.user!.id }, challengeType, getRequestLocale(req)));
      return;
    }
    const session = await dailyChallengesService.getChallengeSession(req.user!.id, challengeType, getRequestLocale(req));
    res.json(session);
  },

  async comebackState(req: Request, res: Response): Promise<void> {
    const result = await dailyChallengesService.getComebackState(req.user!.id);
    res.json(result);
  },

  async setComebackReminder(req: Request, res: Response): Promise<void> {
    const body = req.validated.body as SetDailyComebackReminderBody;
    const result = await dailyChallengesService.setComebackReminder(req.user!.id, body.enabled);
    res.json(result);
  },

  async complete(req: Request, res: Response): Promise<void> {
    if (verifiedDailies() && !isLegacyApp(req)) attemptRequired();
    const { challengeType } = req.validated.params as DailyChallengeParam;
    const body = req.validated.body as CompleteDailyChallengeBody;
    const result = await dailyChallengesService.completeChallenge(req.user!.id, challengeType, body.score, body.outcomes);
    res.json(result);
  },

  async resetDev(req: Request, res: Response): Promise<void> {
    const { challengeType } = req.validated.params as DailyChallengeParam;
    const user = req.user;
    if (!user) {
      throw new AuthenticationError('Authentication required');
    }

    dailyChallengesService.assertDevResetAllowed(user.role);
    const result = await dailyChallengesService.resetChallengeForToday(user.id, challengeType);
    await dailyChallengeAttempts.resetForToday(user.id, challengeType);
    res.json(result);
  },

  async getAttempt(req: Request, res: Response): Promise<void> {
    if (!verifiedDailies()) throw new NotFoundError('Attempt not found');
    const { attemptId } = req.validated.params as { attemptId: string };
    res.json(await dailyChallengeAttempts.get({ kind: 'member', userId: req.user!.id }, attemptId));
  },

  async openAttemptItem(req: Request, res: Response): Promise<void> {
    if (!verifiedDailies()) throw new NotFoundError('Attempt not found');
    const { attemptId } = req.validated.params as { attemptId: string };
    const { index } = req.validated.body as { index: number };
    res.json(await dailyChallengeAttempts.open({ kind: 'member', userId: req.user!.id }, attemptId, index));
  },

  async actOnAttempt(req: Request, res: Response): Promise<void> {
    if (!verifiedDailies()) throw new NotFoundError('Attempt not found');
    const { attemptId } = req.validated.params as { attemptId: string };
    const body = req.validated.body as { index: number; version: number; action: AttemptAction };
    res.json(await dailyChallengeAttempts.act({ kind: 'member', userId: req.user!.id }, attemptId, body));
  },

  async listAdmin(_req: Request, res: Response): Promise<void> {
    const items = await dailyChallengesService.listAdminConfigs();
    res.json({ items });
  },

  async updateAdmin(req: Request, res: Response): Promise<void> {
    const { challengeType } = req.validated.params as DailyChallengeParam;
    const body = req.validated.body as UpdateDailyChallengeConfigBody;
    const result = await dailyChallengesService.updateConfig(challengeType, {
      ...body,
      settings: body.settings ?? {},
    });
    res.json(result);
  },
};
