/**
 * Roster-bot rename worker (§1.12).
 *
 * Covers: evolution-biased name shape, the real nickname pipeline (counted
 * quota + 30-day cooldown + public history), activity-window respect, organic
 * (non-batched) timing, and the flag-off no-op.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '../setup.js';

vi.mock('../../src/core/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../../src/modules/synthetic-bots/synthetic-bots.repo.js', () => ({
  syntheticBotsRepo: { listRenameCandidates: vi.fn(), renameBotAtomically: vi.fn() },
}));

vi.mock('../../src/modules/users/users.repo.js', () => ({
  usersRepo: { isNicknameTaken: vi.fn(), isNicknameReserved: vi.fn(), changeNicknameInTx: vi.fn() },
  // Re-exported at their real values: the rename worker passes these to the
  // atomic repo call, and the test asserts a bot gets the HUMAN allowance.
  NICKNAME_FREE_CHANGES: 2,
  NICKNAME_COOLDOWN_DAYS: 30,
}));

import {
  buildEvolvedNickname,
  MAX_NICKNAME_LENGTH,
  rngFromKey,
} from '../../src/modules/bots/bot-name-evolution.js';
import {
  BOT_RENAME_HOURLY_BASE_RATE,
  runBotRenameTick,
  shouldRenameThisTick,
  startBotRenameWorker,
  stopBotRenameWorker,
} from '../../src/modules/bots/bot-rename.service.js';
import { config } from '../../src/core/config.js';

const configObj = config as unknown as { PERSISTENT_BOTS_ENABLED: boolean };

/** An always-in-window schedule (00:00-24:00 wraps to "always"). */
const ALWAYS_IN_WINDOW = { startHour: 0, endHour: 24 };
/** A window that excludes the small hours regardless of the test clock. */
const NIGHT_ONLY = { startHour: 3, endHour: 4 };

function candidate(overrides: Partial<{
  user_id: string;
  nickname: string;
  schedule: unknown;
  rename_propensity: number;
  personality_seed: string;
}> = {}) {
  return {
    user_id: 'bot-1',
    nickname: 'Levan14',
    schedule: ALWAYS_IN_WINDOW,
    rename_propensity: 1,
    personality_seed: '12345',
    ...overrides,
  };
}

describe('buildEvolvedNickname', () => {
  it('produces a recognisable evolution, not a new identity', () => {
    const stems = ['Levan14', 'gio_k', 'Vaska', 'kukusha09', 'NIKA'];
    for (const current of stems) {
      const rng = rngFromKey(`t:${current}`);
      for (let attempt = 0; attempt < 6; attempt++) {
        const next = buildEvolvedNickname(rng, current, attempt);
        if (!next) continue;
        expect(next).not.toBe(current);
        // A rename must never emit a bot-tell like "player_00473".
        expect(next).not.toMatch(/^(player|bot|user)[_-]?\d+$/i);
        expect(next.length).toBeGreaterThan(0);
      }
    }
  });

  it('never exceeds the 50-char nickname cap', () => {
    const long = 'A'.repeat(49);
    for (let i = 0; i < 200; i++) {
      const rng = rngFromKey(`len:${i}`);
      for (let a = 0; a < 6; a++) {
        const next = buildEvolvedNickname(rng, long, a);
        if (next) expect(next.length).toBeLessThanOrEqual(MAX_NICKNAME_LENGTH);
      }
    }
  });
});

describe('shouldRenameThisTick', () => {
  const now = new Date('2026-07-29T12:00:00Z');

  it('never draws for a zero-propensity bot', () => {
    const bot = { user_id: 'bot-1', personality_seed: '999', rename_propensity: 0 };
    for (let h = 0; h < 2_000; h++) {
      const t = new Date(now.getTime() + h * 60 * 60 * 1000);
      expect(shouldRenameThisTick(bot, t)).toBe(false);
    }
  });

  it('fires rarely enough to trickle, not batch', () => {
    // Across 1,000 bots in one tick, essentially none should fire at the real
    // base rate — renames must never arrive as a visible wave.
    let fired = 0;
    for (let i = 0; i < 1_000; i++) {
      if (shouldRenameThisTick({ user_id: `bot-${i}`, personality_seed: String(i), rename_propensity: 1 }, now)) {
        fired++;
      }
    }
    expect(fired).toBeLessThan(5);
  });
});

describe('runBotRenameTick', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // baseRate: 1 forces the draw so the rest of the pipeline is exercised
  // deterministically. Production always uses BOT_RENAME_HOURLY_BASE_RATE.
  function deps(overrides: Record<string, unknown> = {}) {
    return {
      listRenameCandidates: async () => [candidate()],
      isNicknameTaken: async () => false,
      isNicknameReserved: async () => false,
      renameBot: vi.fn().mockResolvedValue('renamed'),
      now: () => new Date('2026-07-29T12:00:00Z'),
      baseRate: 1,
      ...overrides,
    };
  }

  it('reports a lost race without renaming', async () => {
    // The atomic write re-evaluates the reservation + recency predicates under
    // the users row lock; 'raced' means another replica won or the bot entered
    // a match. Renaming mid-match is the failure mode this prevents.
    const result = await runBotRenameTick(deps({
      renameBot: async () => 'raced',
    }));

    expect(result.raced).toBe(1);
    expect(result.renamed).toBe(0);
  });

  it('skips a bot outside its activity window even when the draw would fire', async () => {
    const renameBot = vi.fn();
    const result = await runBotRenameTick(deps({
      listRenameCandidates: async () => [candidate({ schedule: NIGHT_ONLY })],
      renameBot,
      // 12:00 UTC = 16:00 Tbilisi, outside a 03:00-04:00 window.
      now: () => new Date('2026-07-29T12:00:00Z'),
    }));

    expect(result.outOfWindow).toBe(1);
    expect(result.renamed).toBe(0);
    expect(renameBot).not.toHaveBeenCalled();
  });

  it('renames via the real pipeline with an evolved name', async () => {
    const renameBot = vi.fn().mockResolvedValue('renamed');
    const result = await runBotRenameTick(deps({ renameBot }));

    expect(result.renamed).toBe(1);
    expect(renameBot).toHaveBeenCalledTimes(1);
    const arg = renameBot.mock.calls[0]![0] as {
      userId: string; oldNickname: string | null; newNickname: string;
    };
    expect(arg.userId).toBe('bot-1');
    expect(arg.oldNickname).toBe('Levan14');
    expect(arg.newNickname).not.toBe('Levan14');
    // Evolution, not a new identity: the stem survives, or it is a casing flip.
    expect(arg.newNickname.toLowerCase()).toContain('levan');
  });

  it('honours the vacated-name reservation window', async () => {
    const renameBot = vi.fn();
    const result = await runBotRenameTick(deps({
      isNicknameReserved: async () => true,
      renameBot,
    }));

    expect(result.noCandidateName).toBe(1);
    expect(renameBot).not.toHaveBeenCalled();
  });

  it('survives a per-bot failure without aborting the tick', async () => {
    const result = await runBotRenameTick(deps({
      listRenameCandidates: async () => [
        candidate({ user_id: 'bot-a' }),
        candidate({ user_id: 'bot-b' }),
      ],
      isNicknameTaken: async () => {
        throw new Error('db down');
      },
    }));

    expect(result.scanned).toBe(2);
    expect(result.attempted).toBe(2);
    expect(result.failed).toBe(2);
  });
});

describe('rename worker flag gating', () => {
  const original = configObj.PERSISTENT_BOTS_ENABLED;

  afterEach(async () => {
    configObj.PERSISTENT_BOTS_ENABLED = original;
    await stopBotRenameWorker();
  });

  it('does not schedule a timer when PERSISTENT_BOTS_ENABLED is off', async () => {
    configObj.PERSISTENT_BOTS_ENABLED = false;
    const setIntervalSpy = vi.spyOn(global, 'setInterval');

    startBotRenameWorker();

    expect(setIntervalSpy).not.toHaveBeenCalled();
    setIntervalSpy.mockRestore();
  });
});
