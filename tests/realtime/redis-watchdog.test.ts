import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/core/config.js', () => ({
  config: { REDIS_URL: 'redis://localhost:6379' },
}));

const { fatal } = vi.hoisted(() => ({ fatal: vi.fn() }));
vi.mock('../../src/core/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal },
}));

import { closeRedisClients, runWatchdogTick, __watchdogTestHooks } from '../../src/realtime/redis.js';

type PingBehaviour = 'ok' | 'reject' | 'hang' | { reply: unknown };

function makeClient(name: string, behaviour: () => PingBehaviour) {
  const calls = { ping: 0, disconnect: 0, connect: 0 };
  const client = {
    isOpen: true,
    ping: vi.fn(() => {
      calls.ping += 1;
      const mode = behaviour();
      if (mode === 'ok') return Promise.resolve('PONG');
      if (typeof mode === 'object') return Promise.resolve(mode.reply);
      if (mode === 'reject') return Promise.reject(new Error('ping error'));
      return new Promise<string>(() => {}); // hang forever
    }),
    disconnect: vi.fn(() => {
      calls.disconnect += 1;
      client.isOpen = false;
      return Promise.resolve();
    }),
    connect: vi.fn(() => {
      calls.connect += 1;
      client.isOpen = true;
      return Promise.resolve(client);
    }),
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { name, client: client as any, calls };
}

beforeEach(() => {
  vi.useFakeTimers();
  fatal.mockClear();
  __watchdogTestHooks.resetState();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('redis watchdog tick', () => {
  it('force-reconnects a client whose ping times out', async () => {
    const healthy = makeClient('pub', () => 'ok');
    const dead = makeClient('command', () => 'hang');
    const onFatal = vi.fn();

    const tick = runWatchdogTick([healthy, dead], {
      pingTimeoutMs: 8000,
      onFatal,
    });
    await vi.advanceTimersByTimeAsync(8000);
    await tick;

    expect(dead.calls.disconnect).toBe(1);
    expect(dead.calls.connect).toBe(1);
    expect(healthy.calls.disconnect).toBe(0);
    expect(onFatal).not.toHaveBeenCalled();
    expect(__watchdogTestHooks.getStalledRounds()).toBe(1);
  });

  it.each([['OK'], ['{"id":"another-user"}'], [0], [null]])(
    'treats a PING answered with %j as broken',
    async (reply) => {
      const shifted = makeClient('command', () => ({ reply }));

      await runWatchdogTick([shifted], { onFatal: vi.fn() });

      expect(shifted.calls.disconnect).toBe(1);
      expect(shifted.calls.connect).toBe(1);
      expect(__watchdogTestHooks.getStalledRounds()).toBe(1);
    }
  );

  it('accepts the PING replies of a subscribed client', async () => {
    const text = makeClient('sub', () => ({ reply: 'pong' }));
    const buffer = makeClient('sub', () => ({ reply: Buffer.from('PONG') }));

    await runWatchdogTick([text, buffer], { onFatal: vi.fn() });

    expect(text.calls.disconnect + buffer.calls.disconnect).toBe(0);
    expect(__watchdogTestHooks.getStalledRounds()).toBe(0);
  });

  it('resets the stall counter once a client recovers', async () => {
    let mode: PingBehaviour = 'reject';
    const flaky = makeClient('command', () => mode);
    const onFatal = vi.fn();

    await runWatchdogTick([flaky], { onFatal });
    expect(__watchdogTestHooks.getStalledRounds()).toBe(1);

    mode = 'ok';
    await runWatchdogTick([flaky], { onFatal });
    expect(__watchdogTestHooks.getStalledRounds()).toBe(0);
    expect(onFatal).not.toHaveBeenCalled();
  });

  it('escalates to fatal exit after the configured consecutive stalls', async () => {
    const dead = makeClient('command', () => 'reject');
    const onFatal = vi.fn();

    await runWatchdogTick([dead], { maxStalledRounds: 2, onFatal });
    expect(onFatal).not.toHaveBeenCalled();
    expect(dead.calls.connect).toBe(1); // first stall attempts a reconnect

    await runWatchdogTick([dead], { maxStalledRounds: 2, onFatal });
    expect(onFatal).toHaveBeenCalledTimes(1);
    expect(fatal).toHaveBeenCalledTimes(1);
    expect(dead.calls.connect).toBe(1); // second stall exits instead of reconnecting
  });

  it('a list that only contains PONG is another command\'s reply', async () => {
    const shifted = makeClient('command', () => ({ reply: ['PONG'] }));
    await runWatchdogTick([shifted], { pingTimeoutMs: 8000, maxStalledRounds: 5, onFatal: vi.fn() });
    expect(shifted.calls.disconnect).toBe(1);
  });

  describe('subscriptions', () => {
    // The limits of production: a second stalled round would end the process.
    const onFatal = vi.fn();
    const options = { pingTimeoutMs: 8000, maxStalledRounds: 2, onFatal };
    function subscriber() {
      const sub = makeClient('sub', () => ({ reply: 'pong' }));
      const heard = new Set<unknown>();
      const subscribe = vi.fn(async (channels: string | string[]) => { for (const channel of [channels].flat()) heard.add(channel); });
      const unsubscribe = vi.fn(async (channels: string | string[]) => { for (const channel of [channels].flat()) heard.delete(channel); });
      Object.assign(sub.client, { subscribe, unsubscribe });
      return { sub, heard, subscribe, unsubscribe, adapter: __watchdogTestHooks.keepLostSubscriptions(sub.client) };
    }
    afterEach(() => { expect(onFatal).not.toHaveBeenCalled(); });

    it('that failed come back although PING is answered, and the process goes on', async () => {
      const { sub, heard, subscribe, adapter } = subscriber();
      subscribe.mockRejectedValueOnce(new Error('dropped'));
      await adapter.subscribe('room', () => undefined);
      subscribe.mockRejectedValueOnce(new Error('and again'));
      await runWatchdogTick([sub], options);
      expect(heard.size).toBe(0);
      await runWatchdogTick([sub], options);
      expect([...heard]).toEqual(['room']);
      const asked = subscribe.mock.calls.length;
      await runWatchdogTick([sub], options);
      expect(subscribe).toHaveBeenCalledTimes(asked);
      expect(sub.calls.connect).toBe(0);
    });

    it('the adapter could not make are made by the watchdog, with no unhandled rejection', async () => {
      const { sub, heard, subscribe, adapter } = subscriber();
      subscribe.mockRejectedValueOnce(new Error('dropped'));
      await expect(adapter.subscribe('room', () => undefined)).resolves.toBeUndefined();
      await runWatchdogTick([sub], options);
      expect([...heard]).toEqual(['room']);
    });

    it('given up before or while they are asked for again stay given up', async () => {
      const { sub, heard, subscribe, adapter } = subscriber();
      const listener = () => undefined;
      subscribe.mockRejectedValueOnce(new Error('dropped'));
      await adapter.subscribe(['a', 'b', 'c', 'd'], listener);
      await adapter.unsubscribe('d', listener);
      subscribe.mockImplementationOnce(async (channels) => { heard.add(channels); await adapter.unsubscribe('a', listener); heard.add(channels); });
      await runWatchdogTick([sub], options);
      expect([...heard].sort()).toEqual(['b', 'c']);
    });

    it('given up before the first answer stay given up when that answer is a failure', async () => {
      const { sub, heard, subscribe, adapter } = subscriber();
      const listener = () => undefined;
      let fail = (_: Error): void => undefined;
      subscribe.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
      const asked = adapter.subscribe(['a', 'b'], listener);
      await adapter.unsubscribe('a', listener);
      fail(new Error('dropped'));
      await asked;
      await runWatchdogTick([sub], options);
      expect([...heard]).toEqual(['b']);
    });

    it('given up in one mode still come back in the other', async () => {
      const { sub, subscribe, adapter } = subscriber();
      const listener = () => undefined;
      subscribe.mockRejectedValueOnce(new Error('dropped')).mockRejectedValueOnce(new Error('dropped'));
      await adapter.subscribe('room', listener, true);
      await adapter.subscribe('room', listener);
      await adapter.unsubscribe('room', listener, false);
      subscribe.mockClear();
      await runWatchdogTick([sub], options);
      expect(subscribe.mock.calls).toEqual([['room', listener, true]]);
    });

    it('that keep failing leave the healthy ones alone and do not hold back the others', async () => {
      const { sub, heard, subscribe, unsubscribe, adapter } = subscriber();
      const refuse = (refused: string[]) => subscribe.mockImplementation(async (channels) => {
        if ([channels].flat().some((channel) => refused.includes(channel))) throw new Error('refused');
        for (const channel of [channels].flat()) heard.add(channel);
      });
      await adapter.subscribe('healthy', () => undefined);
      refuse(['bad', 'later']);
      await adapter.subscribe('bad', () => undefined);
      await adapter.subscribe('later', () => undefined);
      refuse(['bad']);
      for (let tick = 0; tick < 3; tick += 1) await runWatchdogTick([sub], options);
      expect([...heard].sort()).toEqual(['healthy', 'later']);
      expect(unsubscribe).not.toHaveBeenCalled();
      expect(subscribe.mock.calls.filter(([channel]) => channel === 'healthy')).toHaveLength(1);
      expect(sub.calls.disconnect).toBe(0);
    });

    it('that hang do not stop the watchdog', async () => {
      const { sub, heard, subscribe, adapter } = subscriber();
      subscribe.mockRejectedValueOnce(new Error('dropped'));
      await adapter.subscribe('room', () => undefined);
      subscribe.mockImplementationOnce(() => new Promise(() => undefined));
      const tick = runWatchdogTick([sub], options);
      await vi.advanceTimersByTimeAsync(8_000);
      await tick;
      await runWatchdogTick([sub], options);
      expect([...heard]).toEqual(['room']);
    });
  });

  it('opens no connection once the server has begun to close', async () => {
    const dead = makeClient('command', () => 'reject');
    let release = () => {};
    dead.client.disconnect = vi.fn(() => new Promise<void>((resolve) => { release = () => { dead.client.isOpen = false; resolve(); }; }));
    const tick = runWatchdogTick([dead], { pingTimeoutMs: 8000, maxStalledRounds: 5, onFatal: vi.fn() });
    await vi.waitFor(() => expect(dead.client.disconnect).toHaveBeenCalled());
    await closeRedisClients();
    release();
    await tick;
    expect(dead.calls.connect).toBe(0);
  });
});
