import { expect, it, vi } from 'vitest';
import { dailyBoardWarmer } from '../../src/modules/grid-daily/grid-daily.warm.js';

const now = new Date('2026-12-18T01:00:00Z'); // 17th in Buenos Aires
const days = new Map([13,14,15,16,17,18].map(n=>['2026-12-'+n,{boardId:String(n)}] as const));
it('only warms published current/recent days once and retries failed boards', async () => {
  let version: string | null = null;
  const load = vi.fn().mockRejectedValueOnce(new Error('busy')).mockResolvedValue(null);
  const failed = vi.fn();
  const run = dailyBoardWarmer({days:async()=>days,version:()=>version,load,failed});
  await run(now);
  expect(load).not.toHaveBeenCalled();
  version = 'v1';
  await Promise.all([run(now),run(now)]);
  expect(load.mock.calls.map(([id])=>id)).toEqual(['17','16','15','14']);
  expect(failed).toHaveBeenCalledOnce();
  await run(now);
  expect(load).toHaveBeenCalledTimes(5);
  expect(load).toHaveBeenLastCalledWith('17','v1');
  await run(new Date('2026-12-18T04:00:00Z'));
  expect(load).toHaveBeenCalledTimes(6);
  expect(load).toHaveBeenLastCalledWith('18','v1');
  version = 'v2';
  await run(now);
  expect(load).toHaveBeenCalledTimes(10);
});
