import { defineConfig, mergeConfig } from 'vitest/config';
import baseConfig from './vitest.config.js';

/**
 * CI tier = the default suite minus a QUARANTINE list of tests that were
 * already failing on `staging` when CI was introduced (2026-07-31, WL PR1).
 * CI must be green on NEW breakage to be worth anything; these are a
 * burn-down list, not an allowance — remove entries as they get fixed.
 *
 * Why each is here:
 *  - match-realtime.service / challenge-accept-bot-guard: DB-integration
 *    files that throw ECONNREFUSED instead of self-skipping when no local
 *    database exists (every other *.integration.test.ts probes-and-skips).
 */
export default mergeConfig(baseConfig, defineConfig({
  test: {
    exclude: [
      'tests/realtime/match-realtime.service.integration.test.ts',
      'tests/lobbies/challenge-accept-bot-guard.integration.test.ts',
    ],
  },
}));
