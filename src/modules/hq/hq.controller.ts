import type { Request, Response } from 'express';
import { hqAnalyticsService } from './hq.analytics.service.js';
import { hqMainNumbers } from './hq.main-numbers.js';
import type { AnalyticsQuery } from './hq.schemas.js';
import { getTableDerbyDashboard } from '../partner-stats/index.js';
import { hqMoneyService, type MoneyQuery, type PurchasesQuery } from '../hq-money/index.js';

// Admin controller for the CMS "HQ" numbers: analytics, partners and money. Thin HTTP ↔ service layer.
export const hqController = {
  async analytics(req: Request, res: Response): Promise<void> {
    const { days, fresh } = req.validated.query as AnalyticsQuery;
    res.json(await hqAnalyticsService.analytics(days, fresh ? { fresh: true } : undefined));
  },
  async mainNumbers(req: Request, res: Response): Promise<void> {
    const fresh = req.query.fresh === '1' || req.query.fresh === 'true';
    res.json(await hqMainNumbers.get(fresh ? { fresh: true } : undefined));
  },
  async posthog(req: Request, res: Response): Promise<void> {
    const { days, fresh } = req.validated.query as AnalyticsQuery;
    res.json(await hqAnalyticsService.posthog(days, fresh ? { fresh: true } : undefined));
  },
  async tableDerby(_req: Request, res: Response): Promise<void> {
    res.json(await getTableDerbyDashboard());
  },
  async money(req: Request, res: Response): Promise<void> {
    res.json(await hqMoneyService.sales(req.validated.query as MoneyQuery));
  },
  async moneyPurchases(req: Request, res: Response): Promise<void> {
    res.json(await hqMoneyService.purchases(req.validated.query as PurchasesQuery));
  },
  async moneyStripe(req: Request, res: Response): Promise<void> {
    res.json(await hqMoneyService.stripe(req.validated.query as MoneyQuery));
  },
};
