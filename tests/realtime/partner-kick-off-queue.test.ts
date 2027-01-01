import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

/** Freecroco's own Kick Off queue: the strings, hashes and sorted sets it uses, in memory. */
const strings = new Map<string, string>();
const hashes = new Map<string, Map<string, string>>();
const zsets = new Map<string, Map<string, number>>();
const hash = (key: string) => hashes.get(key) ?? hashes.set(key, new Map()).get(key)!;
const zset = (key: string) => zsets.get(key) ?? zsets.set(key, new Map()).get(key)!;
const redis = {
  isOpen: true,
  get: async (key: string) => strings.get(key) ?? null,
  exists: async (key: string) => (strings.has(key) ? 1 : 0),
  hGet: async (key: string, field: string) => hash(key).get(field) ?? null,
  hExists: async (key: string, field: string) => hash(key).has(field),
  hDel: async (key: string, field: string) => Number(hash(key).delete(field)),
  zRem: async (key: string, ids: string | string[]) => { for (const id of [ids].flat()) zset(key).delete(id); },
  set: async (key: string, value: string) => { strings.set(key, value); },
  zRange: async (key: string) => [...zset(key)].sort((a, b) => a[1] - b[1]).map(([id]) => id),
  multi: () => {
    const ops: Array<() => void> = [];
    const chain = {
      zRem: (k: string, id: string) => { ops.push(() => zset(k).delete(id)); return chain; },
      hDel: (k: string, f: string) => { ops.push(() => hash(k).delete(f)); return chain; },
      hSet: (k: string, f: string, v: string) => { ops.push(() => hash(k).set(f, v)); return chain; },
      expire: () => chain,
      del: (k: string) => { ops.push(() => strings.delete(k)); return chain; },
      exec: async () => { ops.forEach((op) => op()); },
    };
    return chain;
  },
  eval: async (script: string, { keys, arguments: argv }: { keys: string[]; arguments: string[] }) => {
    if (script.includes('HDEL')) { if (hash(keys[0]!).get(argv[0]!) === argv[1]) hash(keys[0]!).delete(argv[0]!); return 1; }
    const [searchKey, mapKey, queueKey, fenceKey] = keys as [string, string, string, string];
    const [json, , userId, searchId, queuedAt, , attemptId] = argv as string[];
    if (attemptId && hash(fenceKey).has(attemptId)) return -1;
    strings.set(searchKey, json!); hash(mapKey).set(userId!, searchId!); zset(queueKey).set(searchId!, Number(queuedAt));
    return 1;
  },
};
vi.mock('../../src/realtime/redis.js', () => ({ getRedisClient: () => redis }));
const timers = vi.hoisted(() => ({ schedule: vi.fn(async (..._a: unknown[]) => {}), cancel: vi.fn(async () => {}) }));
vi.mock('../../src/realtime/realtime-timer-scheduler.js', () => ({ cancelRealtimeTimer: timers.cancel, scheduleRealtimeTimer: timers.schedule }));
vi.mock('../../src/realtime/locks.js', () => ({
  acquireLock: async () => ({ acquired: true, token: 't' }), releaseLock: async () => true, startLockHeartbeat: () => ({ stop: () => {} }), extendLock: async () => true,
}));
vi.mock('../../src/modules/room/games/zone-match/zone-match.bot.js', () => ({ createZoneBotUser: vi.fn(async () => 'bot-1'), deleteZoneBotUser: vi.fn(), startZoneMatchBot: vi.fn() }));
vi.mock('../../src/modules/room/games/zone-match/zone-match.seat-cards.js', () => ({ loadSeatCards: async () => new Map() }));
vi.mock('../../src/modules/room/games/zone-match/zone-match.roster.js', () => ({
  reserveZoneBot: vi.fn(), releaseZoneBot: vi.fn(), bindZoneBotTx: vi.fn(async () => {}),
  reservePartnerZoneBot: vi.fn(async () => ({ userId: 'ge-bot', elo: 1000, strength: 1300 })),
}));
vi.mock('../../src/modules/room/games/zone-match/zone-match.rank.js', () => ({ admitZoneMatchTx: vi.fn(async () => true), zoneRankedOn: () => true, ZONE_RANK_KEY: 'zone_match' }));
vi.mock('../../src/modules/matchmaking/opponent-pick.js', async (real) => ({ ...(await real<object>()), nextPair: async (w: unknown[]) => (w.length >= 2 ? [w[0], w[1]] : null) }));
vi.mock('../../src/modules/lobbies/lobbies.repo.js', () => ({
  lobbiesRepo: { createLobby: async () => ({ id: 'lobby-1' }), createLobbyWithMembers: async () => ({ id: 'lobby-1' }), addMember: async () => {}, deleteLobby: async () => {} },
}));
const plays = vi.hoisted(() => ({ engine: 'kick_off', met: 0, admitted: true, reserve: vi.fn(), release: vi.fn(async (..._a: unknown[]) => true), attach: vi.fn(async (..._a: unknown[]) => {}) }));
vi.mock('../../src/modules/partners/games/ranked/ranked-entries.js', () => ({
  partnerRankedEngine: async () => plays.engine,
  countPartnerMatchesBetweenToday: async () => plays.met,
  checkPartnerRankedAdmission: async (ids: string[]) => (plays.admitted ? { ok: true } : { ok: false, userId: ids[0], reason: 'blocked' }),
  reservePartnerRankedPlay: plays.reserve, releasePartnerRankedSearch: plays.release, attachPartnerRankedEntriesInTx: plays.attach,
}));
vi.mock('../../src/modules/partners/games/ranked/ranked-pool.js', () => ({
  rankedPoolForUser: (u: { partner_slug?: string }) => (u.partner_slug ? 'freecroco-test' : 'public'), isPartnerRankedPool: (p: string) => p !== 'public',
}));

const { config } = await import('../../src/core/config.js');
const { PartnerError } = await import('../../src/modules/partners/partner-errors.js');
const { roomService } = await import('../../src/modules/room/room.service.js');
const { roomRealtimeService } = await import('../../src/realtime/services/room-realtime.service.js');
const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
const { admitZoneMatchTx } = await import('../../src/modules/room/games/zone-match/zone-match.rank.js');
const { zoneMatchMatchmakingService: mm } = await import('../../src/realtime/services/zone-match-matchmaking.service.js');

const flags = config as unknown as Record<string, unknown>;
const before = { ...flags };
const games = ['zone_match', 'zone_match@2', 'zone_match@6'];
let tabs: Record<string, unknown[]>;
const io = {
  to: () => { const t = { except: () => t, emit: () => {} }; return t; },
  in: (room: string) => ({ fetchSockets: async () => tabs[room.slice(5)] ?? [] }),
} as never;
function player(id: string, partner = true) {
  const emitted: Array<[string, Record<string, unknown>]> = [];
  const data = { user: { id, is_guest: false, partner_slug: partner ? 'freecroco' : null }, games, ...(partner ? { partner: { userId: id, slug: 'freecroco', environment: 'test' } } : {}) };
  tabs[id] = [{ id: `s-${id}`, data }];
  return { socket: { id: `s-${id}`, data, emit: (e: string, p: Record<string, unknown>) => { emitted.push([e, p]); } } as never, emitted };
}
const start = (socket: never, attemptId = 'a') => mm.handleSearchStart(io, socket, { attemptId, receivedAt: Date.now() });
const searchOf = (id: string) => hash('zone_match:mm:user').get(id) ?? null;
const PARTNER_QUEUE = 'zone_match:mm:queue:freecroco-test';
let create: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  strings.clear(); hashes.clear(); zsets.clear(); tabs = {};
  Object.assign(flags, { ROOM_GAMES_DISABLED: [], ZONE_MATCH_QUEUE_ENABLED: true, ZONE_MATCH_BOT_ENABLED: true });
  Object.assign(plays, { engine: 'kick_off', met: 0, admitted: true });
  vi.clearAllMocks();
  plays.reserve.mockImplementation(async (p: { userId: string }) => ({ entry: { playId: `play-${p.userId}`, state: 'searching' }, reused: false }));
  vi.spyOn(userSessionGuardService, 'withUserSessionLock').mockImplementation(async (_u, work) => work());
  vi.spyOn(userSessionGuardService, 'withUserSessionLocks').mockImplementation(async (_u, work) => work());
  vi.spyOn(userSessionGuardService, 'prepareForQueueJoin').mockResolvedValue({ ok: true } as never);
  vi.spyOn(userSessionGuardService, 'emitState').mockResolvedValue(undefined as never);
  vi.spyOn(roomRealtimeService, 'announce').mockResolvedValue(undefined);
  vi.spyOn(roomRealtimeService, 'markChanged').mockImplementation(() => {});
  create = vi.spyOn(roomService, 'createFromLobby').mockImplementation((async (input: { onCreatedTx?: (tx: unknown, id: string) => Promise<void> }) => {
    await input.onCreatedTx?.('tx', 'match-1');
    return { matchId: 'match-1', lobbyId: 'lobby-1', userIds: [], status: 'ready', timer: null, finished: false, engineVersion: 6 };
  }) as never);
});
afterEach(() => { Object.assign(flags, before); vi.restoreAllMocks(); });

describe("Freecroco's Kick Off queue", () => {
  it('reserves the play for the very search it queues, in a queue of its own', async () => {
    const a = player('u1');
    await start(a.socket);
    expect(plays.reserve).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u1' }), { engine: 'kick_off', searchId: searchOf('u1') });
    expect([...zset(PARTNER_QUEUE).keys()]).toEqual([searchOf('u1')]);
    expect(zset('zone_match:mm:queue').size).toBe(0);
    expect(timers.schedule).toHaveBeenCalledWith('partner_kick_off_fallback', searchOf('u1'), expect.any(Date), expect.objectContaining({ kind: 'partner_kick_off_fallback' }));
  });

  it('a computer player comes after about 10 seconds, as Freecroco was told', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.999);
    await start(player('u1').socket);
    const search = JSON.parse([...strings.values()][0]!) as { queuedAt: number; fallbackAt: number };
    expect(search.fallbackAt - search.queuedAt).toBeGreaterThanOrEqual(10_000);
    expect(search.fallbackAt - search.queuedAt).toBeLessThanOrEqual(12_000);
  });

  it('a Freecroco player and a Quizball player never meet, whoever searches first', async () => {
    await start(player('q1', false).socket);
    await start(player('u1').socket);
    expect(create).not.toHaveBeenCalled();
    await start(player('u2').socket);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]![0]).toMatchObject({ partnerPool: 'freecroco-test', players: [{ userId: 'u1' }, { userId: 'u2' }] });
    await start(player('q2', false).socket);
    expect(create.mock.calls[1]![0]).not.toHaveProperty('partnerPool');
    expect(create.mock.calls[1]![0]).toMatchObject({ players: [{ userId: 'q1' }, { userId: 'q2' }] });
  });

  it('a match takes the two plays by their searches, and no rated admission', async () => {
    await start(player('u1').socket);
    const first = searchOf('u1');
    await start(player('u2').socket);
    expect(plays.attach).toHaveBeenCalledWith('tx', { matchId: 'match-1', lobbyId: 'lobby-1', userIds: ['u1', 'u2'], searchIds: [first, expect.any(String)], engine: 'kick_off' });
    expect(admitZoneMatchTx).not.toHaveBeenCalled();
    expect(plays.release).not.toHaveBeenCalled();
  });

  it('is closed until the switch is on, and to a partner player without a partner session', async () => {
    plays.engine = 'quiz';
    const a = player('u1');
    await start(a.socket);
    plays.engine = 'kick_off';
    const b = player('u2');
    delete (b.socket as unknown as { data: { partner?: unknown } }).data.partner;
    await start(b.socket);
    expect([a, b].map((p) => p.emitted.at(-1))).toEqual([['error', expect.objectContaining({ code: 'ZONE_QUEUE_UNAVAILABLE' })], ['error', expect.objectContaining({ code: 'ZONE_QUEUE_UNAVAILABLE' })]]);
    expect(plays.reserve).not.toHaveBeenCalled();
  });

  it('with no plays left it says so and queues nothing', async () => {
    plays.reserve.mockRejectedValue(new PartnerError('quota_exhausted'));
    const a = player('u1');
    await start(a.socket);
    expect(a.emitted.map(([e, p]) => [e, p.code ?? p.state])).toEqual([['error', 'PARTNER_QUOTA_EXHAUSTED'], ['zone:search_state', 'idle']]);
    expect(searchOf('u1')).toBeNull();
  });

  it('a cancelled search returns its play; a start already cancelled returns the one it had reserved', async () => {
    const a = player('u1');
    await start(a.socket);
    const searchId = searchOf('u1');
    await mm.handleSearchCancel(io, a.socket, searchId!, 'a');
    expect(plays.release).toHaveBeenCalledWith('u1', 'cancelled', 'play-u1', { engine: 'kick_off', searchId });
    plays.release.mockClear();
    plays.reserve.mockImplementationOnce(async () => { hash('zone_match:mm:fence:u1').set('b', '1'); return { entry: { playId: 'play-2', state: 'searching' }, reused: false }; });
    await start(a.socket, 'b');
    expect(searchOf('u1')).toBeNull();
    expect(plays.release).toHaveBeenCalledWith('u1', 'cancelled', 'play-2', expect.objectContaining({ engine: 'kick_off' }));
  });

  it('a cancel that comes after the match was made goes to the match instead of home', async () => {
    const a = player('u1');
    await start(a.socket);
    const searchId = searchOf('u1')!;
    await start(player('u2').socket);
    await mm.handleSearchCancel(io, a.socket, searchId, 'a');
    expect(a.emitted.at(-1)).toEqual(['zone:search_state', { state: 'matched', searchId, attemptId: 'a', matchId: 'match-1', lobbyId: 'lobby-1' }]);
    expect(plays.release).not.toHaveBeenCalled();
  });

  it('two players who met too often today each get a Georgian computer player', async () => {
    plays.met = 2;
    await start(player('u1').socket);
    await start(player('u2').socket);
    expect(create).not.toHaveBeenCalled();
    await mm.handleFallbackTimer(io, searchOf('u1')!, 'u1', true);
    expect(create.mock.calls[0]![0]).toMatchObject({ partnerPool: 'freecroco-test', players: [{ userId: 'u1' }, { userId: 'ge-bot', isBot: true }] });
    // (Its strength is the same for everyone: none is pinned.)
    expect((create.mock.calls[0]![0] as { players: object[] }).players[1]).not.toHaveProperty('skill');
    expect(searchOf('u2')).not.toBeNull();
  });

  it('a search still waiting when the partner goes back to its old game ends, and its play goes back', async () => {
    await start(player('u1').socket);
    plays.engine = 'quiz';
    await mm.handleFallbackTimer(io, searchOf('u1')!, 'u1', true);
    expect(create).not.toHaveBeenCalled();
    expect(searchOf('u1')).toBeNull();
    expect(plays.release).toHaveBeenCalledWith('u1', 'search_ended', 'play-u1', expect.objectContaining({ engine: 'kick_off' }));
  });

  it('a player who may not play any more is taken out of the queue before a match is made', async () => {
    plays.admitted = false;
    await start(player('u1').socket);
    await mm.handleFallbackTimer(io, searchOf('u1')!, 'u1', true);
    expect(create).not.toHaveBeenCalled();
    expect(searchOf('u1')).toBeNull();
    expect(plays.release).toHaveBeenCalledWith('u1', 'search_ended', 'play-u1', expect.objectContaining({ engine: 'kick_off' }));
  });
});
