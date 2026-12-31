import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

const hashes = new Map<string, Map<string, string>>();
const hash = (key: string) => hashes.get(key) ?? hashes.set(key, new Map()).get(key)!;
const fakeRedis = {
  isOpen: true,
  hGet: vi.fn(async (key: string, field: string) => hash(key).get(field) ?? null),
  hmGet: vi.fn(async (key: string, fields: string[]) => fields.map((f) => hash(key).get(f) ?? null)),
  hGetAll: vi.fn(async (key: string) => Object.fromEntries(hash(key))),
  hExists: vi.fn(async (key: string, field: string) => hash(key).has(field)),
  hSet: vi.fn(async (key: string, field: string, value: string) => { hash(key).set(field, value); return 1; }),
  hSetNX: vi.fn(async (key: string, field: string, value: string) => { if (hash(key).has(field)) return 0; hash(key).set(field, value); return 1; }),
  multi: () => {
    const ops: Array<() => void> = [];
    const chain = { hSet: (k: string, f: string, v: string) => { ops.push(() => { hash(k).set(f, v); }); return chain; }, expire: () => chain, exec: async () => { ops.forEach((op) => op()); return []; } };
    return chain;
  },
};
vi.mock('../../src/realtime/redis.js', () => ({ getRedisClient: () => fakeRedis }));

type Seat = { user_id: string; is_ai: boolean; ai_kind: string | null; ago_ms: number };
let seats: Seat[];
let met = 1;
vi.mock('../../src/db/index.js', () => ({ sql: vi.fn(async (parts: TemplateStringsArray) => (parts.join('').includes('count(*)') ? [{ met }] : seats)) }));

const startRematch = vi.fn(async (): Promise<string | null> => 'next-match');
vi.mock('../../src/realtime/services/zone-match-matchmaking.service.js', () => ({ zoneMatchMatchmakingService: { startRematch } }));
vi.mock('../../src/modules/room/room.config.js', async (original) => ({ ...(await original<object>()), isKickOffQueueOpen: () => true }));

const { zoneMatchRematchService: rematch, drawPlan, REMATCH_WAIT_MS } = await import('../../src/realtime/services/zone-match-rematch.service.js');

const MATCH = '11111111-1111-4111-8111-111111111111';
const human = (id: string): Seat => ({ user_id: id, is_ai: false, ai_kind: null, ago_ms: 5_000 });
type Payload = { matchId: string; state: string; nextMatchId?: string };
let online: Record<string, string[]>;
let heard: Record<string, Payload[]>;
const io = {
  to: (room: string) => ({ emit: (_e: string, payload: Payload) => { (heard[room.slice(5)] ??= []).push(payload); } }),
  in: (room: string) => ({ fetchSockets: async () => (online[room.slice(5)] ?? []).map((id) => ({ id })) }),
} as never;
function tab(userId: string, id = `s-${userId}`, games = ['zone_match', 'zone_match@2', 'zone_match@6']) {
  (online[userId] ??= []).push(id);
  return { id, data: { user: { id: userId, is_guest: false }, games }, emit: (_e: string, payload: Payload) => { (heard[userId] ??= []).push(payload); } } as never;
}
const last = (userId: string) => heard[userId]?.at(-1);

beforeEach(() => {
  vi.useFakeTimers();
  hashes.clear(); online = {}; heard = {}; met = 1; seats = [human('a'), human('b')];
  startRematch.mockClear(); startRematch.mockResolvedValue('next-match');
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('kickoff rematch between two people', () => {
  it('starts when both have asked, and points both at the new match', async () => {
    const a = tab('a'); const b = tab('b');
    await rematch.handle(io, a, MATCH, 'look');
    await rematch.handle(io, b, MATCH, 'look');
    expect(last('a')).toEqual({ matchId: MATCH, state: 'open' });
    await rematch.handle(io, a, MATCH, 'ask');
    expect(last('a')?.state).toBe('waiting');
    expect(last('b')?.state).toBe('asked');
    expect(startRematch).not.toHaveBeenCalled();
    await rematch.handle(io, b, MATCH, 'ask');
    expect(startRematch).toHaveBeenCalledTimes(1);
    expect(startRematch).toHaveBeenCalledWith(io, [expect.objectContaining({ userId: 'b', socketId: 's-b' }), expect.objectContaining({ userId: 'a', socketId: 's-a' })], null);
    for (const id of ['a', 'b']) expect(last(id)).toEqual({ matchId: MATCH, state: 'matched', nextMatchId: 'next-match' });
    // The old timeout changes nothing any more, and a screen that reconnects is pointed at the match.
    await vi.advanceTimersByTimeAsync(REMATCH_WAIT_MS + 100);
    expect(last('a')?.state).toBe('matched');
    await rematch.handle(io, a, MATCH, 'look');
    expect(last('a')).toEqual({ matchId: MATCH, state: 'matched', nextMatchId: 'next-match' });
  });

  it('closes for both when one leaves, and never starts afterwards', async () => {
    const a = tab('a'); const b = tab('b');
    await rematch.handle(io, a, MATCH, 'ask');
    await rematch.handle(io, b, MATCH, 'look');
    await rematch.handle(io, a, MATCH, 'leave');
    expect(last('b')?.state).toBe('closed');
    await rematch.handle(io, b, MATCH, 'ask');
    expect(last('b')?.state).toBe('closed');
    expect(startRematch).not.toHaveBeenCalled();
  });

  it('ends for the one waiting when the other goes without ever having looked', async () => {
    const b = tab('b');
    await rematch.handle(io, tab('a'), MATCH, 'ask');
    expect(last('b')?.state).toBe('asked');
    await rematch.handle(io, b, MATCH, 'leave');
    expect(last('a')?.state).toBe('closed');
    await rematch.handle(io, b, MATCH, 'ask');
    expect(startRematch).not.toHaveBeenCalled();
  });

  it('takes no new ask once the offer has run out, but lets one made in time be answered', async () => {
    const a = tab('a'); const b = tab('b');
    await rematch.handle(io, a, MATCH, 'look');
    await rematch.handle(io, b, MATCH, 'look');
    await vi.advanceTimersByTimeAsync(170_000);
    await rematch.handle(io, a, MATCH, 'ask');
    await vi.advanceTimersByTimeAsync(10_000);
    await rematch.handle(io, b, MATCH, 'ask');
    expect(startRematch).toHaveBeenCalledTimes(1);
    hashes.clear(); startRematch.mockClear();
    await rematch.handle(io, a, MATCH, 'look');
    await rematch.handle(io, b, MATCH, 'look');
    await vi.advanceTimersByTimeAsync(176_000);
    await rematch.handle(io, a, MATCH, 'ask');
    await rematch.handle(io, b, MATCH, 'ask');
    expect(startRematch).not.toHaveBeenCalled();
    for (const id of ['a', 'b']) expect(last(id)?.state).toBe('closed');
  });

  it('gives up on an ask nobody answers; sooner when the other player is gone', async () => {
    tab('b');
    await rematch.handle(io, tab('a'), MATCH, 'ask');
    await vi.advanceTimersByTimeAsync(REMATCH_WAIT_MS - 100);
    expect(last('a')?.state).toBe('waiting');
    await vi.advanceTimersByTimeAsync(200);
    expect(last('a')?.state).toBe('closed');
    hashes.clear(); online = {};
    await rematch.handle(io, tab('a'), MATCH, 'ask');
    await vi.advanceTimersByTimeAsync(6_100);
    expect(last('a')?.state).toBe('closed');
  });

  it('does not pull in a player whose full-time tab is gone', async () => {
    const a = tab('a'); const b = tab('b');
    await rematch.handle(io, a, MATCH, 'ask');
    online.a = ['s-other-tab'];
    await rematch.handle(io, b, MATCH, 'ask');
    expect(startRematch).not.toHaveBeenCalled();
    expect(last('b')?.state).toBe('closed');
  });

  it('tells both when the new match could not start', async () => {
    startRematch.mockResolvedValue(null);
    await rematch.handle(io, tab('a'), MATCH, 'ask');
    await rematch.handle(io, tab('b'), MATCH, 'ask');
    expect(last('a')?.state).toBe('closed');
    expect(last('b')?.state).toBe('closed');
  });

  it('offers none after three in a row, to an outsider, or for a match that does not qualify', async () => {
    met = 3;
    await rematch.handle(io, tab('a'), MATCH, 'look');
    expect(last('a')?.state).toBe('closed');
    met = 1;
    await rematch.handle(io, tab('x'), MATCH, 'look');
    expect(last('x')?.state).toBe('closed');
    seats = [];
    await rematch.handle(io, tab('b'), MATCH, 'ask');
    expect(last('b')?.state).toBe('closed');
  });
});

describe('kickoff rematch with a computer rival', () => {
  const roll = (value: number) => vi.spyOn(Math, 'random').mockReturnValue(value);
  beforeEach(() => { seats = [human('a'), { user_id: 'r', is_ai: true, ai_kind: 'persistent', ago_ms: 5_000 }]; });

  it('some accept after a moment, the same rival and no other', async () => {
    roll(0.4);
    await rematch.handle(io, tab('a'), MATCH, 'ask');
    expect(last('a')).toEqual({ matchId: MATCH, state: 'waiting' });
    expect(startRematch).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(6_100);
    expect(startRematch).toHaveBeenCalledWith(io, [expect.objectContaining({ userId: 'a' })], 'r');
    expect(last('a')?.state).toBe('matched');
  });

  it('some ask first', async () => {
    roll(0.1);
    const a = tab('a');
    await rematch.handle(io, a, MATCH, 'look');
    await vi.advanceTimersByTimeAsync(9_100);
    expect(last('a')).toEqual({ matchId: MATCH, state: 'asked' });
    await rematch.handle(io, a, MATCH, 'ask');
    expect(last('a')?.state).toBe('matched');
  });

  it('does not ask once the offer has run out', async () => {
    roll(0.1);
    seats = seats.map((seat) => ({ ...seat, ago_ms: 179_000 }));
    await rematch.handle(io, tab('a'), MATCH, 'look');
    await vi.advanceTimersByTimeAsync(9_100);
    expect(last('a')?.state).toBe('open');
    await vi.advanceTimersByTimeAsync(25_000);
    expect(last('a')?.state).toBe('closed');
  });

  it('the others leave, asked or not', async () => {
    roll(0.9);
    await rematch.handle(io, tab('a'), MATCH, 'look');
    await vi.advanceTimersByTimeAsync(28_100);
    expect(last('a')?.state).toBe('closed');
    hashes.clear();
    await rematch.handle(io, tab('a'), MATCH, 'ask');
    await vi.advanceTimersByTimeAsync(9_100);
    expect(last('a')?.state).toBe('closed');
    expect(startRematch).not.toHaveBeenCalled();
  });

  it('a rival made up for one match never comes back', () => {
    expect(drawPlan('other', 0)).toMatchObject({ asksAt: null, accepts: false });
  });
});
