import type { Request, Response } from 'express';
import { footballGridAdminService } from './football-grid-admin.service.js';
import { footballGridDifficultyService } from './football-grid-difficulty.service.js';
import { footballGridHqService, type HqBoardState } from './football-grid-hq.service.js';
import type { FootballGridAdminReportProposal } from './football-grid-admin.schemas.js';

export const footballGridAdminController = {
  async hqOverview(_req: Request, res: Response): Promise<void> {
    res.json(await footballGridHqService.overview());
  },
  async hqBoards(req: Request, res: Response): Promise<void> {
    res.json(await footballGridHqService.boards(req.validated.query as { theme?: string; state?: HqBoardState; q?: string; limit: number; offset: number }));
  },
  async hqBoard(req: Request, res: Response): Promise<void> {
    res.json(await footballGridHqService.board((req.validated.params as { boardId: string }).boardId));
  },
  async hqTest(req: Request, res: Response): Promise<void> {
    const { cell, text } = req.validated.body as { cell: number; text: string };
    res.json(await footballGridHqService.test((req.validated.params as { boardId: string }).boardId, cell, text));
  },
  async hqConditions(_req: Request, res: Response): Promise<void> {
    res.json(await footballGridHqService.conditions());
  },
  async hqRefused(_req: Request, res: Response): Promise<void> {
    res.json(await footballGridHqService.refused());
  },
  async hqUpdates(_req: Request, res: Response): Promise<void> {
    res.json(await footballGridHqService.updates());
  },
  async inspectRewards(req: Request, res: Response): Promise<void> {
    const { matchId } = req.validated.params as { matchId: string };
    res.json(await footballGridAdminService.inspectRewards(matchId));
  },
  async releaseHeldCoin(req: Request, res: Response): Promise<void> {
    const { eventId } = req.validated.params as { eventId: string };
    const { reason } = req.validated.body as { reason: string };
    await footballGridAdminService.releaseHeldCoin(eventId, req.user!.id, reason);
    res.status(204).end();
  },
  async reverseCoin(req: Request, res: Response): Promise<void> {
    const { eventId } = req.validated.params as { eventId: string };
    const { reason } = req.validated.body as { reason: string };
    await footballGridAdminService.reverseCoin(eventId, req.user!.id, reason);
    res.status(204).end();
  },
  async releaseHeldPoints(req: Request, res: Response): Promise<void> {
    const { eventId } = req.validated.params as { eventId: string };
    const { reason } = req.validated.body as { reason: string };
    await footballGridAdminService.releaseHeldPoints(eventId, req.user!.id, reason);
    res.status(204).end();
  },
  async reversePoints(req: Request, res: Response): Promise<void> {
    const { eventId } = req.validated.params as { eventId: string };
    const { reason } = req.validated.body as { reason: string };
    await footballGridAdminService.reversePoints(eventId, req.user!.id, reason);
    res.status(204).end();
  },
  async listReports(req: Request, res: Response): Promise<void> {
    const { status, limit } = req.validated.query as { status?: string; limit: number };
    res.json({ reports: await footballGridAdminService.listReports(status, limit) });
  },
  async searchPlayers(req: Request, res: Response): Promise<void> {
    const { q } = req.validated.query as { q: string };
    res.json({ players: await footballGridAdminService.searchPlayers(q) });
  },
  async checkProposedPlayer(req: Request, res: Response): Promise<void> {
    const { reportId } = req.validated.params as { reportId: string };
    const { playerId } = req.validated.query as { playerId: string };
    res.json(await footballGridAdminService.checkProposedPlayer(reportId, playerId));
  },
  async saveReportProposal(req: Request, res: Response): Promise<void> {
    const { reportId } = req.validated.params as { reportId: string };
    const proposal = req.validated.body as FootballGridAdminReportProposal;
    res.json(await footballGridAdminService.saveReportProposal({
      reportId, proposal, actorUserId: req.user!.id,
    }));
  },
  async decideReport(req: Request, res: Response): Promise<void> {
    const { reportId } = req.validated.params as { reportId: string };
    const body = req.validated.body as { status: 'accepted' | 'rejected' | 'duplicate' | 'closed'; notes: string; decisionReleaseId?: string | null };
    await footballGridAdminService.decideReport({ ...body, reportId, actorUserId: req.user!.id });
    res.status(204).end();
  },
  async quarantineContent(req: Request, res: Response): Promise<void> {
    const body = req.validated.body as {
      releaseId: string;
      boardId?: string | null;
      action: 'disable' | 'enable';
      reason: string;
      expiresAt?: string | null;
    };
    const quarantine = await footballGridAdminService.quarantineContent({
      ...body,
      actorUserId: req.user!.id,
    });
    footballGridHqService.forgetBoards();
    res.status(201).json({ quarantine });
  },
  async listQuarantines(req: Request, res: Response): Promise<void> {
    const query = req.validated.query as { releaseId?: string; boardId?: string; limit: number };
    res.json({ quarantines: await footballGridAdminService.listQuarantines(query) });
  },
  /** The board checker: stored scores by label and verdict, and the boards whose label does not fit. */
  async listDifficulty(req: Request, res: Response): Promise<void> {
    const query = req.validated.query as { verdict?: 'keep' | 'move' | 'retire'; basis?: 'measured' | 'predicted'; theme?: string; limit: number };
    const [summary, boards] = await Promise.all([
      footballGridDifficultyService.storedSummary(),
      footballGridDifficultyService.listBoards(query),
    ]);
    res.json({ summary, boards });
  },
  async recomputeDifficulty(_req: Request, res: Response): Promise<void> {
    const { summary } = await footballGridDifficultyService.recompute({ write: true });
    res.json({ summary });
  },
  async applyDifficulty(req: Request, res: Response): Promise<void> {
    const body = req.validated.body as { boardIds?: string[]; basis?: 'measured' | 'predicted' };
    const { applied } = await footballGridDifficultyService.applySuggested({ ...body, actor: `user:${req.user!.id}` });
    res.json({ applied });
  },
  async renamePlayer(req: Request, res: Response): Promise<void> {
    const { playerId } = req.validated.params as { playerId: string };
    const body = req.validated.body as { nameEn?: string; nameKa?: string; reason: string };
    const edit = await footballGridAdminService.renamePlayer({
      playerId,
      ...body,
      actor: `user:${req.user!.id}`,
    });
    res.status(200).json({ edit });
  },
};
