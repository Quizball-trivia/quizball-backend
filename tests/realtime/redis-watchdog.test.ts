import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/core/config.js', () => ({
  config: { REDIS_URL: 'redis://localhost:6379' },
}));

const { fatal } = vi.hoisted(() => ({ fatal: vi.fn() }));
vi.mock('../../src/core/logger.js', () => ({
  logger: { info: vi.fn(), error: vi.fn(), fatal },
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

  it('re-subscribes the adapter channels after reconnecting the sub client', async () => {
    const client = {
      isOpen: true,
      disconnect: vi.fn(async () => {
        client.isOpen = false;
      }),
      connect: vi.fn(async () => {
        client.isOpen = true;
        return client;
      }),
      subscribe: vi.fn(async () => {}),
      unsubscribe: vi.fn(async () => {}),
      pSubscribe: vi.fn(async () => {}),
      pUnsubscribe: vi.fn(async () => {}),
    };
    const listener = vi.fn();
    const adapterClient = __watchdogTestHooks.trackSubClientSubscriptions(client as never);

    await adapterClient.subscribe(['socket.io-request#/#', 'socket.io-response#/#'], listener, true);
    await __watchdogTestHooks.forceReconnect({ name: 'sub', client: client as never });

    expect(client.subscribe).toHaveBeenNthCalledWith(
      2,
      ['socket.io-request#/#', 'socket.io-response#/#'],
      listener,
      true
    );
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

  it('subscribes again when a reconnect lost the subscriptions, although PING is answered', async () => {
    let answers = false;
    const sub = makeClient('sub', () => (answers ? { reply: 'pong' } : 'reject'));
    const subscribe = vi.fn(async () => undefined);
    Object.assign(sub.client, { unsubscribe: vi.fn(async () => undefined), subscribe });
    await __watchdogTestHooks.trackSubClientSubscriptions(sub.client).subscribe('room', () => undefined);
    const options = { pingTimeoutMs: 8000, maxStalledRounds: 5, onFatal: vi.fn() };

    subscribe.mockRejectedValueOnce(new Error('dropped again'));
    await runWatchdogTick([sub], options);
    expect(sub.calls.connect).toBe(1);

    answers = true;
    await runWatchdogTick([sub], options);
    expect(sub.calls.connect).toBe(2);
    await runWatchdogTick([sub], options);
    expect(sub.calls.connect).toBe(2);
    expect(__watchdogTestHooks.getStalledRounds()).toBe(0);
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
