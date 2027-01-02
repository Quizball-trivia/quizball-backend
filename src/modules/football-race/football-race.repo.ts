import type { TransactionSql } from '../../db/index.js';
import { COUNTRY_DAYS, countryScope, whileAlike, WORLD, WORLD_SCOPE } from '../daily/daily.countries.js';
import { whileDecided } from '../daily/daily.countries.settings.js';
import { createDailyRunsRepo } from '../daily/daily.repo.js';
import type { FootballRaceDayRow, FootballRaceRunRow, LeaderboardEntry, RunState } from './football-race.types.js';

export const FOOTBALL_RACE_GAME = 'football-race';
export const FOOTBALL_RACE_RUNS = 'football_race_runs';

/** The kit's runs repo for the world's days or one country's; a finished run's board stat is `picks`. */
export function createFootballRaceRepo(market: string = WORLD) {
  // The score already orders fewer picks first; equal scores go by the earlier finish.
  const runs = createDailyRunsRepo<RunState, FootballRaceRunRow, LeaderboardEntry, FootballRaceDayRow>(
    { runs: FOOTBALL_RACE_RUNS, days: market === WORLD ? 'football_race_days' : COUNTRY_DAYS, payload: market === WORLD ? 'race' : 'content', stat: 'picks' },
    { statTiebreak: false, payloadAs: 'race', scope: market === WORLD ? WORLD_SCOPE : countryScope(FOOTBALL_RACE_GAME, market) },
  );
  return {
    ...(market === WORLD ? runs : whileDecided(FOOTBALL_RACE_GAME, whileAlike({
      game: FOOTBALL_RACE_GAME, market, worldDays: 'football_race_days', world: "w.race->'data'->'tournament'->>'id'", own: "d.content->'data'->'tournament'->>'id'",
    }, runs))),
    saveState(
      tx: TransactionSql,
      id: string,
      data: { state: RunState; stateVersion: number; contentVersion: number; completion: { score: number; picks: number } | null },
    ): Promise<FootballRaceRunRow | null> {
      const c = data.completion;
      return runs.saveState(tx, id, { ...data, completion: c ? { score: c.score, stat: c.picks } : null });
    },
  };
}
export const footballRaceRepo = createFootballRaceRepo();
export type FootballRaceRepo = typeof footballRaceRepo;
