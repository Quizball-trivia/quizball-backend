import type { Request, Response } from 'express';
import { CLIENT_PLATFORM_HEADER, knownPlatform } from '../../core/client-platform.js';
import { playerOf } from '../wordgame-daily/wordgame-daily.shared.js';
import type { GameReportBody } from './game-reports.schemas.js';
import { gameReportsService } from './game-reports.service.js';

/** The same answer whatever became of it: it must not tell which rounds exist or what they ask. */
export async function fileGameReport(req: Request, res: Response): Promise<void> {
  await gameReportsService.file(req.validated.body as GameReportBody, playerOf(req), knownPlatform(req.headers[CLIENT_PLATFORM_HEADER]));
  res.status(204).end();
}
