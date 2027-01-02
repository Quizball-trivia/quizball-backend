import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

/** An in-memory Redis: the strings, hashes and sorted set the queue uses, and its one script (same rules as the Lua). */
const strings = new Map<string, string>();
const hashes = new Map<string, Map<string, string>>();
const zset = new Map<string, number>();
const hash = (key: string) => hashes.get(key) ?? hashes.set(key, new Map()).get(key)!;
const fakeRedis = {
  isOpen: true,
  get: vi.fn(async (key: string) => strings.get(key) ?? null),
  exists: vi.fn(async (key: string) => (strings.has(key) ? 1 : 0)),
  hGet: vi.fn(async (key: string, field: string) => hash(key).get(field) ?? null),
  hExists: vi.fn(async (key: string, field: string) => hash(key).has(field)),
  hDel: vi.fn(async (key: string, field: string) => (hash(key).delete(field) ? 1 : 0)),
  zRem: vi.fn(async (_key: string, ids: string | string[]) => { for (const id of [ids].flat()) zset.delete(id); return 1; }),
  set: vi.fn(async (key: string, value: string) => { strings.set(key, value); return 'OK'; }),
  zRange: vi.fn(async () => [...zset.entries()].sort((a, b) => a[1] - b[1]).map(([id]) => id)),
  multi: () => {
    const ops: Array<() => void> = [];
    const chain = {
      zRem: (_k: string, id: string | string[]) => { ops.push(() => { for (const x of [id].flat()) zset.delete(x); }); return chain; },
      hDel: (k: string, field: string) => { ops.push(() => { hash(k).delete(field); }); return chain; },
      hSet: (k: string, field: string, value: string) => { ops.push(() => { hash(k).set(field, value); }); return chain; },
      expire: () => chain,
      set: (key: string, value: string) => { ops.push(() => { strings.set(key, value); }); return chain; },
      del: (key: string) => { ops.push(() => { strings.delete(key); }); return chain; },
      exec: async () => { ops.forEach((op) => op()); return []; },
    };
    return chain;
  },
  eval: vi.fn(async (_script: string, { keys, arguments: argv }: { keys: string[]; arguments: string[] }) => {
    const [searchKey, userMapKey, , fenceKey, fenceAllKey] = keys;
    const [json, , userId, searchId, queuedAt, mode, attemptId, receivedAt] = argv;
    if (mode === 'rewrite' && (!strings.has(searchKey) || hash(userMapKey).get(userId) !== searchId)) return 0;
    if (attemptId && hash(fenceKey).has(attemptId)) return -1;
    const all = strings.get(fenceAllKey);
    if (receivedAt && all && Number(all) >= Number(receivedAt)) return -1;
    strings.set(searchKey, json);
    hash(userMapKey).set(userId, searchId);
    zset.set(searchId, Number(queuedAt));
    return 1;
  }),
};
vi.mock('../../src/realtime/redis.js', () => ({ getRedisClient: () => fakeRedis }));
vi.mock('../../src/realtime/realtime-timer-scheduler.js', () => ({ cancelRealtimeTimer: vi.fn(async () => {}), scheduleRealtimeTimer: vi.fn(async () => {}) }));
vi.mock('../../src/realtime/locks.js', () => ({
  acquireLock: vi.fn(async () => ({ acquired: true, token: 't' })), releaseLock: vi.fn(async () => true), startLockHeartbeat: () => ({ stop: () => {} }), extendLock: vi.fn(async () => true),
}));
vi.mock('../../src/modules/room/games/zone-match/zone-match.bot.js', () => ({ createZoneBotUser: vi.fn(async () => 'bot-1'), deleteZoneBotUser: vi.fn(), startZoneMatchBot: vi.fn() }));
vi.mock('../../src/modules/room/games/zone-match/zone-match.seat-cards.js', () => ({ loadSeatCards: vi.fn(async () => new Map()) }));
vi.mock('../../src/modules/lobbies/lobbies.repo.js', () => ({
  lobbiesRepo: {
    createLobby: vi.fn(async () => ({ id: 'lobby-1' })), createLobbyWithMembers: vi.fn(async () => ({ id: 'lobby-1' })),
    addMember: vi.fn(async () => {}), deleteLobby: vi.fn(async () => {}),
  },
}));

const { config } = await import('../../src/core/config.js');
const { roomService } = await import('../../src/modules/room/room.service.js');
const { roomRealtimeService } = await import('../../src/realtime/services/room-realtime.service.js');
const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
const { zoneMatchMatchmakingService: mm, zoneQueueInternals } = await import('../../src/realtime/services/zone-match-matchmaking.service.js');

const DRAFT_TAB = ['zone_match', 'zone_match@2', 'zone_match@6'];
const OLD_TAB = ['zone_match', 'zone_match@2'];
const flags = config as unknown as { ROOM_GAMES_DISABLED: string[]; ZONE_MATCH_QUEUE_ENABLED: boolean; ZONE_MATCH_BOT_ENABLED: boolean };
const original = { disabled: [...(flags.ROOM_GAMES_DISABLED ?? [])], queue: flags.ZONE_MATCH_QUEUE_ENABLED, bot: flags.ZONE_MATCH_BOT_ENABLED };

type Sent = { to: string; except: string[]; event: string; payload: Record<string, unknown> };
let sent: Sent[];
let tabs: Record<string, Array<{ id: string; data: { games: string[] } }>>;
let lookupFails = false;
const io = {
  to: (room: string) => {
    const except: string[] = [];
    const target = { except: (r: string) => { except.push(r); return target; }, emit: (event: string, payload: Record<string, unknown>) => { sent.push({ to: room, except, event, payload }); } };
    return target;
  },
  in: (room: string) => ({ fetchSockets: async () => { if (lookupFails) throw new Error('adapter timeout'); return tabs[room.slice('user:'.length)] ?? []; } }),
} as never;
function socketOf(userId: string, id: string, games = DRAFT_TAB) {
  const emitted: Array<{ event: string; payload: Record<string, unknown> }> = [];
  const socket = { id, data: { user: { id: userId, is_guest: false }, games }, emit: (event: string, payload: Record<string, unknown>) => { emitted.push({ event, payload }); } };
  tabs[userId] = [...(tabs[userId] ?? []), { id, data: { games } }];
  return { socket: socket as never, emitted };
}
const states = (emitted: Array<{ event: string; payload: Record<string, unknown> }>) => emitted.filter((e) => e.event === 'zone:search_state').map((e) => e.payload);
const queuedFor = (userId: string) => hash('zone_match:mm:user').get(userId) ?? null;

let create: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  strings.clear(); hashes.clear(); zset.clear(); sent = []; tabs = {}; lookupFails = false;
  flags.ROOM_GAMES_DISABLED = []; flags.ZONE_MATCH_QUEUE_ENABLED = true; flags.ZONE_MATCH_BOT_ENABLED = true;
  vi.spyOn(userSessionGuardService, 'withUserSessionLock').mockImplementation(async (_u, work) => work());
  vi.spyOn(userSessionGuardService, 'withUserSessionLocks').mockImplementation(async (_u, work) => work());
  vi.spyOn(userSessionGuardService, 'prepareForQueueJoin').mockResolvedValue({ ok: true } as never);
  vi.spyOn(userSessionGuardService, 'emitState').mockResolvedValue(undefined as never);
  vi.spyOn(roomRealtimeService, 'announce').mockResolvedValue(undefined);
  vi.spyOn(roomRealtimeService, 'markChanged').mockImplementation(() => {});
  create = vi.spyOn(roomService, 'createFromLobby').mockResolvedValue({
    matchId: 'match-1', lobbyId: 'lobby-1', userIds: ['u1', 'u2'], status: 'ready', timer: null, finished: false, engineVersion: 6, startedAtMs: 0,
  } as never);
});
afterEach(() => { flags.ROOM_GAMES_DISABLED = [...original.disabled]; flags.ZONE_MATCH_QUEUE_ENABLED = original.queue; flags.ZONE_MATCH_BOT_ENABLED = original.bot; vi.restoreAllMocks(); });

describe('zone queue: a friend room the player waits in', () => {
  it('a reloaded page searching again keeps the room; a press leaves it', async () => {
    const prepare = vi.mocked(userSessionGuardService.prepareForQueueJoin);
    const { socket } = socketOf('u1', 's-a');
    await mm.handleSearchStart(io, socket, { attemptId: 'att-1', receivedAt: Date.now(), resume: true });
    expect(prepare).toHaveBeenLastCalledWith(io, 'u1', 'zone', { explicitJoin: false, preserveWaitingLobbies: true });
    await mm.handleSearchStart(io, socket, { attemptId: 'att-2', receivedAt: Date.now() });
    expect(prepare).toHaveBeenLastCalledWith(io, 'u1', 'zone', { explicitJoin: true, preserveWaitingLobbies: false });
  });
});

describe('zone queue: a cancelled start never queues', () => {
  it('a start whose attempt was cancelled while it waited answers idle and queues nothing', async () => {
    const { socket, emitted } = socketOf('u1', 's-a');
    await mm.handleSearchCancel(io, socket, '*', 'att-1');
    await mm.handleSearchStart(io, socket, { attemptId: 'att-1', receivedAt: Date.now() - 50 });
    expect(queuedFor('u1')).toBeNull();
    expect(states(emitted).at(-1)).toEqual({ state: 'idle', searchId: null, attemptId: 'att-1' });
    // A new attempt of the same screen queues as usual.
    await mm.handleSearchStart(io, socket, { attemptId: 'att-2', receivedAt: Date.now() });
    expect(queuedFor('u1')).not.toBeNull();
    expect(states(emitted).at(-1)).toMatchObject({ state: 'searching', attemptId: 'att-2', searchId: queuedFor('u1') });
  });

  it("an older screen's '*' cancel voids the starts received before it, not the ones after", async () => {
    const { socket } = socketOf('u1', 's-a');
    const at = Date.now();
    await mm.fenceEveryEarlierStart('u1', at);
    await mm.handleSearchStart(io, socket, { receivedAt: at - 1 });
    expect(queuedFor('u1')).toBeNull();
    await mm.handleSearchStart(io, socket, { receivedAt: at + 1 });
    expect(queuedFor('u1')).not.toBeNull();
  });

  it('a cancel naming its attempt removes only that attempt’s search (another tab’s stays)', async () => {
    const a = socketOf('u1', 's-a');
    const b = socketOf('u1', 's-b');
    await mm.handleSearchStart(io, a.socket, { attemptId: 'att-a', receivedAt: Date.now() });
    const queued = queuedFor('u1');
    // Tab B follows the same search, then leaves before its own answer: '*' + its attempt.
    await mm.handleSearchCancel(io, b.socket, '*', 'att-b');
    expect(queuedFor('u1')).toBe(queued);
    await mm.handleSearchCancel(io, a.socket, queued!, 'att-a');
    expect(queuedFor('u1')).toBeNull();
    expect(states(a.emitted).at(-1)).toEqual({ state: 'idle', searchId: queued, attemptId: 'att-a' });
  });

  it('a pushed-out fallback never rewrites a search removed meanwhile', async () => {
    const { socket } = socketOf('u1', 's-a');
    await mm.handleSearchStart(io, socket, { attemptId: 'att-1', receivedAt: Date.now() });
    const searchId = queuedFor('u1')!;
    const record = JSON.parse(strings.get(`zone_match:mm:search:${searchId}`)!);
    await mm.handleSearchCancel(io, socket, searchId, 'att-1');
    expect(await zoneQueueInternals.writeSearch({ ...record, fallbackAt: Date.now() + 10_000 }, 'rewrite')).toBe('gone');
    expect(strings.has(`zone_match:mm:search:${searchId}`)).toBe(false);
    expect(queuedFor('u1')).toBeNull();
  });
});

describe('zone queue: the match start', () => {
  async function queueTwo(gamesOf: Record<string, string[]> = { u1: DRAFT_TAB, u2: DRAFT_TAB }) {
    const one = socketOf('u1', 's-1', gamesOf.u1);
    const two = socketOf('u2', 's-2', gamesOf.u2);
    await mm.handleSearchStart(io, one.socket, { attemptId: 'a-1', receivedAt: Date.now() });
    await mm.handleSearchStart(io, two.socket, { attemptId: 'a-2', receivedAt: Date.now() });
    return { one, two };
  }

  it('drafts only when both searchers’ tabs draw the draft; tells only tabs that can draw the match, with the search’s ids and no bot marker', async () => {
    await queueTwo();
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0]).toMatchObject({ maxVersion: 6, origin: 'queue' });
    const matched = sent.filter((s) => s.event === 'zone:search_state' && s.payload.state === 'matched');
    expect(matched.map((m) => m.to).sort()).toEqual(['user:u1', 'user:u2']);
    for (const m of matched) {
      expect(m.except).toContain('caps:no-zone_match@6');
      expect(m.payload).not.toHaveProperty('vsBot');
      expect(m.payload.attemptId).toBe(m.to === 'user:u1' ? 'a-1' : 'a-2');
    }
  });

  it('a searcher whose tab has no draft gets the random deal (version 2)', async () => {
    await queueTwo({ u1: DRAFT_TAB, u2: OLD_TAB });
    expect(create.mock.calls[0][0]).toMatchObject({ maxVersion: 2 });
  });

  it('a failed capability lookup starts nothing and keeps both searches queued', async () => {
    const one = socketOf('u1', 's-1');
    await mm.handleSearchStart(io, one.socket, { attemptId: 'a-1', receivedAt: Date.now() });
    lookupFails = true;
    const two = socketOf('u2', 's-2');
    await mm.handleSearchStart(io, two.socket, { attemptId: 'a-2', receivedAt: Date.now() });
    expect(create).not.toHaveBeenCalled();
    expect(queuedFor('u1')).not.toBeNull();
    expect(queuedFor('u2')).not.toBeNull();
  });

  it('a screen that reconnects is told where its search stands: matched, still searching, or idle (fenced)', async () => {
    const { one } = await queueTwo();
    const firstSearch = states(one.emitted).find((p) => p.state === 'searching')!.searchId as string;
    const back = socketOf('u1', 's-1b');
    await mm.handleSearchSync(io, back.socket, { searchId: firstSearch, attemptId: 'a-1' });
    expect(states(back.emitted).at(-1)).toMatchObject({ state: 'matched', matchId: 'match-1', searchId: firstSearch });

    const three = socketOf('u3', 's-3');
    await mm.handleSearchStart(io, three.socket, { attemptId: 'a-3', receivedAt: Date.now() });
    const third = queuedFor('u3');
    await mm.handleSearchSync(io, three.socket, { searchId: third, attemptId: 'a-3' });
    expect(states(three.emitted).at(-1)).toMatchObject({ state: 'searching', searchId: third });

    // Its search is gone (the last tab dropped): idle, and the attempt can no longer queue.
    await mm.handleSearchCancel(io, three.socket, third!);
    await mm.handleSearchSync(io, three.socket, { searchId: third, attemptId: 'a-3' });
    expect(states(three.emitted).at(-1)).toEqual({ state: 'idle', searchId: third, attemptId: 'a-3' });
    await mm.handleSearchStart(io, three.socket, { attemptId: 'a-3', receivedAt: Date.now() });
    expect(queuedFor('u3')).toBeNull();
  });

describe('zone queue: what the re-review found', () => {
  it('a search whose attempt was cancelled never pairs, even while its removal has not run', async () => {
    const one = socketOf('u1', 's-1');
    await mm.handleSearchStart(io, one.socket, { attemptId: 'a-1', receivedAt: Date.now() });
    hash('zone_match:mm:fence:u1').set('a-1', '1');
    const two = socketOf('u2', 's-2');
    await mm.handleSearchStart(io, two.socket, { attemptId: 'a-2', receivedAt: Date.now() });
    expect(create).not.toHaveBeenCalled();
    expect(queuedFor('u1')).toBeNull();
    expect(queuedFor('u2')).not.toBeNull();
  });

  it("a cancelled start doesn't even prepare the queue join (it would leave the lobby the player is in now)", async () => {
    const { socket } = socketOf('u1', 's-1');
    hash('zone_match:mm:fence:u1').set('a-1', '1');
    await mm.handleSearchStart(io, socket, { attemptId: 'a-1', receivedAt: Date.now() });
    expect(userSessionGuardService.prepareForQueueJoin).not.toHaveBeenCalled();
  });

  it("an older screen's '*' cancel never removes a search started after it", async () => {
    const { socket } = socketOf('u1', 's-1');
    const cancelAt = Date.now();
    await mm.handleSearchStart(io, socket, { receivedAt: cancelAt + 5 });
    await mm.handleSearchCancel(io, socket, '*', undefined, cancelAt);
    expect(queuedFor('u1')).not.toBeNull();
  });

  it('a fallback that finds its search expired clears the mapping and says idle', async () => {
    const { socket } = socketOf('u1', 's-1');
    await mm.handleSearchStart(io, socket, { attemptId: 'a-1', receivedAt: Date.now() });
    const searchId = queuedFor('u1')!;
    strings.delete(`zone_match:mm:search:${searchId}`);
    await mm.handleFallbackTimer(io, searchId, 'u1');
    expect(queuedFor('u1')).toBeNull();
    expect(sent).toContainEqual(expect.objectContaining({ to: 'user:u1', payload: { state: 'idle', searchId } }));
  });

  it("a late disconnect cleanup keeps the search of a tab that reconnected meanwhile", async () => {
    const old = socketOf('u1', 's-old');
    await mm.handleSearchStart(io, old.socket, { attemptId: 'a-1', receivedAt: Date.now() });
    tabs.u1 = [];
    let reconnected = false;
    vi.spyOn(userSessionGuardService, 'withUserSessionLock').mockImplementation(async (_u, work) => {
      if (!reconnected) { reconnected = true; tabs.u1 = [{ id: 's-new', data: { games: DRAFT_TAB } }]; }
      return work();
    });
    await mm.handleSocketDisconnect(io, old.socket);
    expect(queuedFor('u1')).not.toBeNull();
  });

  it('sync never points a tab at a match it cannot draw', async () => {
    strings.set('zone_match:mm:matched:u1', JSON.stringify({ searchId: 'q', attemptId: null, matchId: 'm4', lobbyId: null, engineVersion: 6 }));
    const oldTab = socketOf('u1', 's-old', OLD_TAB);
    await mm.handleSearchSync(io, oldTab.socket, { searchId: 'q', attemptId: 'b' });
    expect(states(oldTab.emitted).at(-1)).toMatchObject({ state: 'idle' });
    const newTab = socketOf('u1', 's-new', DRAFT_TAB);
    await mm.handleSearchSync(io, newTab.socket, { searchId: 'q', attemptId: 'c' });
    expect(states(newTab.emitted).at(-1)).toMatchObject({ state: 'matched', matchId: 'm4' });
  });
});
});


describe('zone queue: Season 3 compatibility', () => {
  const ITEMS_TAB = [...DRAFT_TAB, 'zone_match@7'];
  const items = config as unknown as { SEASON3_ITEMS_ENABLED: boolean };
  const was = items.SEASON3_ITEMS_ENABLED;
  beforeEach(() => { items.SEASON3_ITEMS_ENABLED = true; });
  afterEach(() => { items.SEASON3_ITEMS_ENABLED = was; });

  it('advertises version 7 only with the items switch on', () => {
    expect(mm.queueInfo().versions).toEqual([2, 6, 7]);
    items.SEASON3_ITEMS_ENABLED = false;
    expect(mm.queueInfo().versions).toEqual([2, 6]);
  });

  it('pairs two version-7 searchers as version 7; a mixed pair falls back to 6', async () => {
    const one = socketOf('u1', 's-1', ITEMS_TAB);
    const two = socketOf('u2', 's-2', ITEMS_TAB);
    await mm.handleSearchStart(io, one.socket, { attemptId: 'a1', receivedAt: Date.now() });
    await mm.handleSearchStart(io, two.socket, { attemptId: 'a2', receivedAt: Date.now() });
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0]).toMatchObject({ maxVersion: 7 });
    expect(create.mock.calls[0][0]).not.toHaveProperty('helplines');

    strings.clear(); hashes.clear(); zset.clear(); tabs = {}; create.mockClear();
    const three = socketOf('u3', 's-3', ITEMS_TAB);
    const old = socketOf('u4', 's-4', DRAFT_TAB);
    await mm.handleSearchStart(io, three.socket, { attemptId: 'a3', receivedAt: Date.now() });
    await mm.handleSearchStart(io, old.socket, { attemptId: 'a4', receivedAt: Date.now() });
    expect(create.mock.calls[0][0]).toMatchObject({ maxVersion: 6 });
    expect(create.mock.calls[0][0]).not.toHaveProperty('helplines');
  });

  it('gives a tab of the turn-by-turn draft (zone_match@4 and @5) a match dealt at random: it cannot draw the bans and the deal', async () => {
    const PICK_TAB = ['zone_match', 'zone_match@2', 'zone_match@4', 'zone_match@5'];
    const one = socketOf('u1', 's-1', ITEMS_TAB);
    const old = socketOf('u2', 's-2', PICK_TAB);
    await mm.handleSearchStart(io, one.socket, { attemptId: 'a1', receivedAt: Date.now() });
    await mm.handleSearchStart(io, old.socket, { attemptId: 'a2', receivedAt: Date.now() });
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0]).toMatchObject({ maxVersion: 2 });
    expect(create.mock.calls[0][0]).not.toHaveProperty('helplines');
  });

});

describe('zone queue: a rematch', () => {
  const player = (userId: string) => ({ userId, isGuest: false, socketId: `s-${userId}` });
  it('starts an ordinary queue match for the two, without either ever standing in the queue', async () => {
    socketOf('u1', 's-u1'); socketOf('u2', 's-u2');
    zset.set('someone-else', 1);
    expect(await mm.startRematch(io, [player('u1'), player('u2')], null)).toBe('match-1');
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0]).toMatchObject({ origin: 'queue', maxVersion: 6, players: [{ userId: 'u1' }, { userId: 'u2' }] });
    expect([...zset.keys()]).toEqual(['someone-else']);
    expect(queuedFor('u1')).toBeNull();
    expect(sent.filter((s) => s.payload.state === 'matched')).toHaveLength(2);
  });

  it('starts nothing while one of them is already searching again, and leaves that search alone', async () => {
    const one = socketOf('u1', 's-u1'); socketOf('u2', 's-u2');
    await mm.handleSearchStart(io, one.socket, { attemptId: 'a-1', receivedAt: Date.now() });
    const queued = queuedFor('u1');
    expect(await mm.startRematch(io, [player('u2'), player('u1')], null)).toBeNull();
    expect(create).not.toHaveBeenCalled();
    expect(queuedFor('u1')).toBe(queued);
    expect(queuedFor('u2')).toBeNull();
  });

  it('leaves nobody marked as searching when preparing the second one fails', async () => {
    socketOf('u1', 's-u1'); socketOf('u2', 's-u2');
    vi.mocked(userSessionGuardService.prepareForQueueJoin).mockResolvedValueOnce({ ok: true } as never).mockRejectedValueOnce(new Error('database away'));
    await expect(mm.startRematch(io, [player('u1'), player('u2')], null)).rejects.toThrow('database away');
    expect(create).not.toHaveBeenCalled();
    expect(queuedFor('u1')).toBeNull();
    expect(queuedFor('u2')).toBeNull();
  });

  it('never seats another computer player for the one asked for', async () => {
    socketOf('u1', 's-u1');
    expect(await mm.startRematch(io, [player('u1')], 'bot-9')).toBeNull();
    expect(create).not.toHaveBeenCalled();
    expect(queuedFor('u1')).toBeNull();
  });
});
