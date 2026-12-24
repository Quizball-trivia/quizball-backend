import type { Request, Response } from 'express';
import { appHealthService } from './app-health.service.js';
import type { GroupParams, GroupsQuery, GroupStateBody, OverviewQuery, SessionsQuery, VersionsQuery } from './app-health.schemas.js';

export const appHealthController = {
  async overview(req: Request, res: Response): Promise<void> {
    res.json(await appHealthService.overview(req.validated.query as OverviewQuery));
  },
  async versions(req: Request, res: Response): Promise<void> {
    res.json(await appHealthService.versions(req.validated.query as VersionsQuery));
  },
  async groups(req: Request, res: Response): Promise<void> {
    res.json(await appHealthService.groups(req.validated.query as GroupsQuery));
  },
  async group(req: Request, res: Response): Promise<void> {
    const { fingerprint } = req.validated.params as GroupParams;
    res.json(await appHealthService.group(fingerprint, (req.validated.query as { includeTest: boolean }).includeTest));
  },
  async setGroupState(req: Request, res: Response): Promise<void> {
    const { fingerprint } = req.validated.params as GroupParams;
    await appHealthService.setGroupState(fingerprint, (req.validated.body as GroupStateBody).state, req.user!.id);
    res.status(204).end();
  },
  async sessions(req: Request, res: Response): Promise<void> {
    res.json(await appHealthService.sessions(req.validated.query as SessionsQuery));
  },
  async session(req: Request, res: Response): Promise<void> {
    res.json(await appHealthService.session((req.validated.params as { id: string }).id));
  },
  async alerts(_req: Request, res: Response): Promise<void> {
    res.json(await appHealthService.alerts());
  },
};
