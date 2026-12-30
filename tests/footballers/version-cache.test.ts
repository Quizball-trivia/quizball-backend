import { describe, expect, it } from 'vitest';
import '../setup.js';

const { createVersionCache } = await import('../../src/modules/footballers/footballers.overlay.js');

describe('versions kept in memory', () => {
  it('keeps one that was dropped and asked for again while it loads once more; one nobody asked for stays out', async () => {
    let open: () => void = () => undefined;
    let gate: Promise<void> | null = null;
    const cache = createVersionCache(async (version: string) => { if (version === 'a') await gate; return { version } as never; }, 2);
    for (const asked of [true, false]) {
      cache.forget();
      gate = null;
      await cache.get('a');
      await cache.get('b');
      gate = new Promise((resolve) => { open = resolve; });
      const again = cache.loadAgain('a');
      await cache.get('c');
      expect(cache.held('a')).toBeUndefined();
      const mine = asked ? cache.get('a') : null;
      open();
      await again;
      await mine;
      expect(cache.held('a') !== undefined).toBe(asked);
    }
  });

  it('a look is not a use', async () => {
    const cache = createVersionCache(async (version: string) => ({ version }) as never, 2);
    await cache.get('a');
    await cache.get('b');
    cache.held('a');
    expect(cache.peek('b')).toBeDefined();
    await cache.get('c');
    expect(cache.peek('a')).toBeDefined();
    expect(cache.peek('b')).toBeUndefined();
  });
});
