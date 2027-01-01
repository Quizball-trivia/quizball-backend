import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

const seats = vi.hoisted(() => vi.fn());
vi.mock('../../src/modules/room/room.repo.js', () => ({ roomRepo: { seats } }));
vi.mock('../../src/core/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const { roomSignalsService } = await import('../../src/realtime/services/room-signals.service.js');
const { MAX_TRAVEL_MS, measureTravel, travelMs } = await import('../../src/realtime/socket-travel.js');

const MATCH = '00000000-0000-4000-8000-000000000001';
const sent: Array<[string, string, unknown]> = [];
const io = { to: (room: string) => ({ emit: (event: string, payload: unknown) => { sent.push([room, event, payload]); } }) } as never;
const socketOf = (userId: string, roomMatchId?: string) => ({ data: { user: { id: userId }, roomMatchId } }) as never;
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('what the rival is doing right now', () => {
  beforeEach(() => {
    sent.length = 0;
    roomSignalsService.forget();
    seats.mockReset().mockResolvedValue([{ user_id: 'a' }, { user_id: 'b' }]);
  });

  it('goes to the other seat only, without a read once the seats are known', async () => {
    roomSignalsService.remember(MATCH, ['a', 'b']);
    const signal = { kind: 'touch', key: 2, categoryId: 'cat1' };
    roomSignalsService.handle(io, socketOf('a', MATCH), { matchId: MATCH, signal });
    await settle();
    expect(sent).toEqual([['user:b', 'room:signal', { matchId: MATCH, signal }]]);
    expect(seats).not.toHaveBeenCalled();
  });

  it('is refused from a screen that is not in that match, and from anybody without a seat', async () => {
    const payload = { matchId: MATCH, signal: { kind: 'typing', key: 1 } };
    roomSignalsService.handle(io, socketOf('a'), payload);
    roomSignalsService.handle(io, socketOf('a', '00000000-0000-4000-8000-000000000002'), payload);
    roomSignalsService.handle(io, socketOf('stranger', MATCH), payload);
    await settle();
    expect(sent).toEqual([]);
  });

  it('a player cannot say "answered" or add what they answered', async () => {
    for (const signal of [{ kind: 'answered', key: 1 }, { kind: 'typing', key: 1, value: 42 }, { kind: 'touch', key: 1 }, null]) {
      roomSignalsService.handle(io, socketOf('a', MATCH), { matchId: MATCH, signal });
    }
    await settle();
    expect(sent).toEqual([]);
  });

  it('an answer that was taken is told as right or wrong, never which one', async () => {
    roomSignalsService.taken(io, MATCH, 'b', { type: 'answer', key: 7, index: 2 }, { right: false, ms: 2300 });
    roomSignalsService.taken(io, MATCH, 'b', { type: 'answer', key: 8, index: 2 }, null);
    roomSignalsService.taken(io, MATCH, 'b', { type: 'guess', key: 3, value: 120 });
    roomSignalsService.taken(io, MATCH, 'b', { type: 'ban', categoryId: 'cat1' });
    await settle();
    expect(sent).toEqual([
      ['user:a', 'room:signal', { matchId: MATCH, signal: { kind: 'answered', key: 7, right: false, ms: 2300 } }],
      ['user:a', 'room:signal', { matchId: MATCH, signal: { kind: 'answered', key: 8 } }],
      ['user:a', 'room:signal', { matchId: MATCH, signal: { kind: 'guessed', key: 3 } }],
    ]);
  });

  it('drops a flood from one screen, and says nothing in a match of more than two', async () => {
    const socket = socketOf('a', MATCH);
    for (let i = 0; i < 20; i += 1) roomSignalsService.handle(io, socket, { matchId: MATCH, signal: { kind: 'touch', key: 1, categoryId: `cat${i}` } });
    await settle();
    expect(sent).toHaveLength(1);
    const party = '00000000-0000-4000-8000-000000000003';
    seats.mockResolvedValue([{ user_id: 'a' }, { user_id: 'b' }, { user_id: 'c' }]);
    roomSignalsService.taken(io, party, 'a', { type: 'answer', key: 1, index: 0 });
    await settle();
    expect(sent).toHaveLength(1);
  });

  it('a failed read never reaches the match', async () => {
    seats.mockRejectedValue(new Error('db down'));
    expect(() => roomSignalsService.taken(io, MATCH, 'a', { type: 'answer', key: 1, index: 0 })).not.toThrow();
    await settle();
    expect(sent).toEqual([]);
  });
});

describe('how long a message needs to get here', () => {
  const beat = (conn: EventEmitter, clock: { now: number }, roundTripMs: number) => {
    conn.emit('packetCreate', { type: 'ping' });
    clock.now += roundTripMs;
    conn.emit('packet', { type: 'pong' });
    clock.now += 1_000;
  };

  it("is half the quickest of the last heartbeats, never over the cap", () => {
    const clock = { now: 0 };
    const spy = vi.spyOn(performance, 'now').mockImplementation(() => clock.now);
    const conn = new EventEmitter();
    const socket = { conn } as never;
    expect(travelMs(socket)).toBe(0);
    measureTravel(socket);
    beat(conn, clock, 900);
    expect(travelMs(socket)).toBe(MAX_TRAVEL_MS);
    beat(conn, clock, 120);
    beat(conn, clock, 640);
    expect(travelMs(socket)).toBe(60);
    // A pong nobody asked for measures nothing.
    conn.emit('packet', { type: 'pong' });
    expect(travelMs(socket)).toBe(60);
    spy.mockRestore();
  });
});
