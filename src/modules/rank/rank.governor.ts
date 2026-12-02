import type { TransactionSql } from '../../db/index.js';
import { db } from './rank.db.js';
import { config } from '../../core/config.js';
import { FROZEN_GOVERNOR_CONFIG, stepGovernor, type GovernorConfig, type GovernorState } from '../bots/governor/governor-state-machine.js';

/**
 * The bot governor, per game: the ranked ladder's state machine (smoothed win rate against people, dead band, cooldown,
 * hard bounds, and the rule that a bot near the tenth person is only ever pushed down), with one state per roster bot
 * and game and the margins of the per-game RP scale. The trim it keeps is an addend to the bot's strength in that game
 * (see `botSkill`), pinned on the admission when a table forms: it changes the next match, never a running one.
 */
const GAME_GOVERNOR_CONFIG: GovernorConfig = { ...FROZEN_GOVERNOR_CONFIG, topProtectionMarginRp: 80, topProtectionCriticalRp: 30 };

interface StateRow { adjustment: number; winrate_ema: number | null; winrate_samples: number; samples_at_adjustment: number; adjusted_at: Date | null; last_match_id: string | null }

export async function botAdjustment(tx: TransactionSql, botUserId: string, gameKey: string): Promise<number> {
  if (!config.BOT_GOVERNOR_ENABLED) return 0;
  const [row] = await db(tx)<Array<{ adjustment: number }>>`SELECT adjustment FROM game_bot_governor WHERE bot_user_id = ${botUserId} AND game_key = ${gameKey}`;
  return row ? Number(row.adjustment) : 0;
}

/** One settled result of a bot against a person, inside the settlement's transaction; a match is counted once. */
export async function observeBotResult(tx: TransactionSql, input: { botUserId: string; gameKey: string; matchId: string; won: boolean; botRp: number; humanTenthRp: number | null; now: Date }): Promise<void> {
  await db(tx)`INSERT INTO game_bot_governor (bot_user_id, game_key) VALUES (${input.botUserId}, ${input.gameKey}) ON CONFLICT DO NOTHING`;
  const [row] = await db(tx)<StateRow[]>`
    SELECT adjustment, winrate_ema, winrate_samples, samples_at_adjustment, adjusted_at, last_match_id FROM game_bot_governor
    WHERE bot_user_id = ${input.botUserId} AND game_key = ${input.gameKey} FOR UPDATE`;
  if (!row || row.last_match_id === input.matchId) return;
  const state: GovernorState = {
    adjustment: Number(row.adjustment), winrateEma: row.winrate_ema === null ? null : Number(row.winrate_ema), winrateSamples: row.winrate_samples,
    updatedAt: row.adjusted_at, samplesAtAdjustment: row.samples_at_adjustment,
  };
  const { next } = stepGovernor(state, { botRp: input.botRp, humanTop10Rp: input.humanTenthRp, won: input.won, now: input.now, enabled: config.BOT_GOVERNOR_ENABLED, config: GAME_GOVERNOR_CONFIG });
  await db(tx)`
    UPDATE game_bot_governor SET adjustment = ${next.adjustment}, winrate_ema = ${next.winrateEma}, winrate_samples = ${next.winrateSamples},
      samples_at_adjustment = ${next.samplesAtAdjustment}, adjusted_at = ${next.updatedAt}, last_match_id = ${input.matchId}, updated_at = clock_timestamp()
    WHERE bot_user_id = ${input.botUserId} AND game_key = ${input.gameKey}`;
}
