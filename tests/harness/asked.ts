import { expect } from 'vitest';

/**
 * Long work on a game server asks `pace` after every few pieces, and the pacer then lets others have their turn. Here the
 * pieces themselves are counted, not the time: how many were read between two asks says the same on any machine.
 */
export function asked() {
  let sinceAsked = 0;
  let most = 0;
  let asks = 0;
  const close = () => { most = Math.max(most, sinceAsked); sinceAsked = 0; };
  return {
    /** The same list; every piece read from it is counted. Read whole in one go (copied, mapped, filtered), all of it counts at once. */
    counted<T>(list: readonly T[]): T[] {
      return new Proxy(list as T[], { get: (target, key, me) => { if (typeof key === 'string' && /^\d+$/.test(key)) sinceAsked += 1; return Reflect.get(target, key, me); } });
    },
    /** Asks, and really gives the others their turn. */
    pace: async (): Promise<void> => { asks += 1; close(); await new Promise<void>((r) => setImmediate(r)); },
    /** No more than `few` pieces were read between two asks, and it did ask over a long list. */
    expectFew(few: number, leastAsks: number): void {
      close();
      expect(most).toBeLessThanOrEqual(few);
      expect(most).toBeGreaterThan(0);
      expect(asks).toBeGreaterThanOrEqual(leastAsks);
    },
  };
}
