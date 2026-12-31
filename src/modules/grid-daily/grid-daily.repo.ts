import type { TransactionSql } from '../../db/index.js';
import { COUNTRY_DAYS, WORLD, WORLD_SCOPE, countryScope } from '../daily/daily.countries.js';
import { createDailyRunsRepo } from '../daily/daily.repo.js';
import type { GridDailyDayRow, GridDailyRunRow, LeaderboardEntry, RunState } from './grid-daily.types.js';

export const GRID_DAILY_GAME = 'grid-daily';
export const GRID_DAILY_RUNS = 'grid_daily_runs';

/** The kit's runs repo for the world's daily grid or one country's; a finished run's board stat is `speed`. */
export function createGridDailyRepo(market: string = WORLD) {
  const world = market === WORLD;
  const runs = createDailyRunsRepo<RunState, GridDailyRunRow, LeaderboardEntry, GridDailyDayRow>(
    { runs: GRID_DAILY_RUNS, days: world ? 'grid_daily_days' : COUNTRY_DAYS, payload: world ? 'board' : 'content', stat: 'speed' },
    // Equal scores: the faster run ranks higher, then the earlier finish.
    { statTiebreak: true, payloadAs: 'board', scope: world ? WORLD_SCOPE : countryScope(GRID_DAILY_GAME, market) },
  );
  return {
    ...runs,
    saveState(
      tx: TransactionSql,
      id: string,
      data: { state: RunState; stateVersion: number; contentVersion: number; completion: { score: number; speed: number } | null },
    ): Promise<GridDailyRunRow | null> {
      const c = data.completion;
      return runs.saveState(tx, id, { ...data, completion: c ? { score: c.score, stat: c.speed } : null });
    },
  };
}

export const gridDailyRepo = createGridDailyRepo();

export type GridDailyRepo = typeof gridDailyRepo;
