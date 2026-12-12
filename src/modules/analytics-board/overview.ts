import { config } from '../../core/config.js';
import { AppError } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { downloadSnapshot } from './snapshot-storage.js';
import { parseOverview, type Overview } from './overview-contract.js';
export { overviewTile } from './overview-contract.js';

export const usesOverview = () =>
  config.NODE_ENV === 'prod' && config.ANALYTICS_BOARD_SNAPSHOTS === 'clickhouse-prod-v2';
export type WindowDays = 7 | 30 | 90;
export function standardWindow(days: number): days is WindowDays {
  return days === 7 || days === 30 || days === 90;
}

let last: Overview | undefined;
let pending: Promise<void> | undefined;
let retryAt = 0;

export async function readOverview(): Promise<Overview> {
  if (Date.now() >= retryAt) {
    pending ??= downloadSnapshot('overview-v2.json')
      .then((raw) => {
        const next = parseOverview(raw);
        if (last && Date.parse(next.computedAt) < Date.parse(last.computedAt)) throw Error('Older HQ snapshot');
        last = next;
      })
      .catch(() => {
        logger.warn('HQ overview unavailable, retaining last validated snapshot');
      })
      .finally(() => {
        retryAt = Date.now() + 5000;
        pending = undefined;
      });
    await pending;
  }
  if (!last) throw new AppError('HQ analytics temporarily unavailable', 503);
  return last;
}
