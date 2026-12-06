/**
 * A partial update of one affinity share is checked against the stored other share before it reaches the database,
 * whose CHECK would otherwise reject the merged sum as a 500.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';
import type { Request, Response } from 'express';

import { BadRequestError } from '../../src/core/errors.js';
import { config } from '../../src/core/config.js';
import { tuningRepo } from '../../src/modules/bots/tuning/tuning.repo.js';
import { tuningController } from '../../src/modules/bots/tuning/tuning.controller.js';

const TOKEN = 'affinity-merge-test-token';

function req(body: Record<string, unknown>): Request {
  return { headers: { 'x-ops-report-token': TOKEN }, validated: { body } } as unknown as Request;
}

const botTuningUpdate = (body: Record<string, unknown>) => tuningController.updateTuning(req(body), {} as Response);

describe('bot tuning affinity shares', () => {
  const original = config.OPS_REPORT_TOKEN;
  beforeEach(() => {
    (config as { OPS_REPORT_TOKEN?: string }).OPS_REPORT_TOKEN = TOKEN;
    vi.spyOn(tuningRepo, 'getOverrides').mockResolvedValue({ version: 1 } as Awaited<ReturnType<typeof tuningRepo.getOverrides>>);
  });
  afterEach(() => {
    (config as { OPS_REPORT_TOKEN?: string }).OPS_REPORT_TOKEN = original;
    vi.restoreAllMocks();
  });

  it('refuses a country share that, with the default language share, exceeds 1', async () => {
    const write = vi.spyOn(tuningRepo, 'updateOverrides');
    await expect(tuningController.updateTuning(req({ sameCountryShare: 0.8 }), {} as Response))
      .rejects.toThrow(BadRequestError);
    expect(write).not.toHaveBeenCalled();
  });

  it('lets the same share through when the language share is lowered with it', async () => {
    const write = vi.spyOn(tuningRepo, 'updateOverrides').mockRejectedValue(new Error('reached the write'));
    await expect(tuningController.updateTuning(req({ sameCountryShare: 0.8, sameLanguageShare: 0.2 }), {} as Response))
      .rejects.toThrow('reached the write');
    expect(write).toHaveBeenCalledOnce();
  });

  it('turns the database constraint (a concurrent update of the other share) into a 400', async () => {
    vi.spyOn(tuningRepo, 'updateOverrides').mockRejectedValue(
      Object.assign(new Error('violates check constraint'), { code: '23514', constraint_name: 'bot_tuning_country_affinity_rail' }),
    );
    await expect(botTuningUpdate({ sameCountryShare: 0.7 })).rejects.toThrow(BadRequestError);
  });
});
