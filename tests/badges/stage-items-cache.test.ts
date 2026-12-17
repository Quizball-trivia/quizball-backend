import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

const db = vi.hoisted(() => ({ read: vi.fn<() => Promise<unknown[]>>(), reads: 0 }));
vi.mock('../../src/db/index.js', () => {
  const sql = (strings: TemplateStringsArray) => {
    if (!strings[0]!.trim().startsWith('SELECT u.id')) return {};
    db.reads += 1;
    return db.read();
  };
  return { sql };
});

const { config } = await import('../../src/core/config.js');
const { resetStageItemsCache, stageItemsForMatch } = await import('../../src/modules/badges/badges.flair.js');

const A = '00000000-0000-4000-8000-000000000001';
const row = { id: A, is_ai: false, ball: 'leather', celebration: null, tifo: 'inferno' };

describe('stageItemsForMatch', () => {
  beforeEach(() => {
    config.SEASON3_ITEMS_ENABLED = true;
    resetStageItemsCache();
    db.reads = 0;
  });
  afterEach(() => {
    config.SEASON3_ITEMS_ENABLED = false;
    vi.useRealTimers();
  });

  it('reads once per match and keeps the answer for the following snapshots', async () => {
    db.read.mockResolvedValue([row]);
    const first = await stageItemsForMatch('m1', [A, 'guest-id']);
    expect(first?.get(A)).toEqual({ ball: 'leather', tifo: 'inferno' });
    expect(await stageItemsForMatch('m1', [A])).toBe(first);
    expect(db.reads).toBe(1);
  });

  it('tries again on the next snapshot after a failed read', async () => {
    db.read.mockRejectedValueOnce(new Error('pool down')).mockResolvedValue([row]);
    expect((await stageItemsForMatch('m2', [A]))?.size ?? 0).toBe(0);
    expect((await stageItemsForMatch('m2', [A]))?.get(A)).toEqual({ ball: 'leather', tifo: 'inferno' });
    expect(db.reads).toBe(2);
  });

  it('lets only the snapshot that started a slow read wait for it', async () => {
    vi.useFakeTimers();
    let settle: (rows: unknown[]) => void = () => undefined;
    db.read.mockReturnValue(new Promise((resolve) => { settle = resolve; }));
    const first = stageItemsForMatch('m3', [A]);
    await vi.advanceTimersByTimeAsync(300);
    expect(await first).toBeNull();
    // A read still in flight: the next snapshot goes without at once instead of waiting another 300 ms.
    expect(await stageItemsForMatch('m3', [A])).toBeNull();
    settle([row]);
    await vi.advanceTimersByTimeAsync(0);
    expect((await stageItemsForMatch('m3', [A]))?.get(A)).toEqual({ ball: 'leather', tifo: 'inferno' });
    expect(db.reads).toBe(1);
  });

  it('reads nothing when the items are switched off', async () => {
    config.SEASON3_ITEMS_ENABLED = false;
    expect(await stageItemsForMatch('m4', [A])).toBeNull();
    expect(db.reads).toBe(0);
  });
});
