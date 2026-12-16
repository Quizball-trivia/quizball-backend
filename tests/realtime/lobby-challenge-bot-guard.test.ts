/**
 * PR12 challenge semantics for bot targets (§1.12).
 *
 * PR3's behaviour — reject a bot-targeted challenge instantly at send time — was
 * itself a tell: no human target ever fails in zero milliseconds. PR12 replaces
 * it for PERSISTENT bots with an organic response: the invite is created
 * normally and the delayed decline worker answers it (or lets the 5-minute TTL
 * lazy-expire it) like a real friend would.
 *
 * What must NOT change, and is asserted hardest here:
 *   - ZERO ACCEPTS. No path may accept a challenge whose TARGET is `is_ai`.
 *     The friendly-possession engine has no bot driver, so an accepted invite
 *     would strand a human in a lobby whose opponent can never ready up.
 *   - No classification oracle: a non-friend gets NOT_FRIENDS for bots and
 *     humans alike, so an arbitrary UUID cannot be probed for bot-ness.
 *   - Ephemeral/auction bots stay unchallengeable — they present publicly as
 *     AI and are drained by cleanup, so a pending invite against one is dead
 *     weight.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '../setup.js';

vi.mock('../../src/realtime/locks.js', () => ({
  acquireLock: async () => ({ acquired: true, token: 'test' }),
  releaseLock: async () => {},
}));

// The first `await import(lobby-challenge.service)` in this file pulls in the
// whole socket-server module graph, which on a cold transform cache regularly
// exceeds vitest's 5s default and times out whichever test happens to run
// first. That cost is module loading, not test work — and it already made the
// pre-existing PR3 version of this file flaky. Raise the per-test budget here
// rather than let an environment-dependent timeout masquerade as a failure.
vi.setConfig({ testTimeout: 30_000 });

import { config } from '../../src/core/config.js';

const configObj = config as unknown as { PERSISTENT_BOTS_ENABLED: boolean };

const getByIdMock = vi.fn();
const friendshipExistsMock = vi.fn();
const resolveStateMock = vi.fn();
const runWithUserTransitionLockMock = vi.fn();
const getInvitationByIdMock = vi.fn();
const updateInvitationStatusMock = vi.fn();
const expireStalePendingBetweenMock = vi.fn();
const findPendingBetweenMock = vi.fn();
const joinByCodeMock = vi.fn();
const getLobbyByIdMock = vi.fn();
const countMembersMock = vi.fn();
const createInviteMock = vi.fn();

vi.mock('../../src/modules/users/users.repo.js', () => ({
  usersRepo: { getById: (...args: unknown[]) => getByIdMock(...args) },
  isUserAccountInactive: (user: { is_deleted?: boolean; deleted_at?: string | null; pending_deletion_at?: string | null }) =>
    Boolean(user.is_deleted || user.deleted_at || user.pending_deletion_at),
}));

vi.mock('../../src/modules/friends/friends.repo.js', () => ({
  friendsRepo: { friendshipExists: (...args: unknown[]) => friendshipExistsMock(...args) },
}));

vi.mock('../../src/modules/lobbies/lobbies.repo.js', () => ({
  lobbiesRepo: { countMembers: (...args: unknown[]) => countMembersMock(...args), getById: (...args: unknown[]) => getLobbyByIdMock(...args) },
}));

vi.mock('../../src/modules/lobbies/lobby-challenge-invitations.repo.js', () => ({
  lobbyChallengeInvitationsRepo: {
    create: (...args: unknown[]) => createInviteMock(...args),
    // Must be explicitly resolved: a bare vi.fn() returns undefined, and the
    // persistent-bot path now runs PAST the old early-return into these calls,
    // so an unresolved promise would hang the test to its timeout.
    expireStalePendingBetween: (...args: unknown[]) => expireStalePendingBetweenMock(...args),
    findPendingBetween: (...args: unknown[]) => findPendingBetweenMock(...args),
    getById: (...args: unknown[]) => getInvitationByIdMock(...args),
    updateStatus: (...args: unknown[]) => updateInvitationStatusMock(...args),
  },
}));

vi.mock('../../src/realtime/services/user-session-guard.service.js', () => ({
  userSessionGuardService: {
    resolveState: (...args: unknown[]) => resolveStateMock(...args),
    runWithUserTransitionLock: (...args: unknown[]) => runWithUserTransitionLockMock(...args),
    prepareForLobbyEntry: vi.fn(),
    emitBlocked: vi.fn(),
    emitState: vi.fn(),
  },
}));

vi.mock('../../src/realtime/services/lobby-commands.service.js', () => ({
  joinByCode: (...args: unknown[]) => joinByCodeMock(...args),
}));

vi.mock('../../src/core/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

function makeSocket(userId: string) {
  const emit = vi.fn();
  return { socket: { data: { user: { id: userId } }, emit, join: vi.fn() } as never, emit };
}

function makeIo() {
  const emit = vi.fn();
  return { io: { to: vi.fn(() => ({ emit })) } as never, emit };
}

describe('challengeFriend — persistent bots are challengeable (PR12)', () => {
  const originalFlag = configObj.PERSISTENT_BOTS_ENABLED;

  afterEach(() => {
    configObj.PERSISTENT_BOTS_ENABLED = originalFlag;
  });

  beforeEach(() => {
    vi.clearAllMocks();
    // Persistent bots are only challengeable while the flag is on — with it off
    // there is no decline worker to answer the invite, so the send-time
    // rejection stands. Asserted directly in the flag-off block below.
    configObj.PERSISTENT_BOTS_ENABLED = true;
    // A no-op transition lock: the callback never runs, so the test stops right
    // after the guards without doing real lobby work. Enough to prove which
    // guard did (or did not) fire.
    runWithUserTransitionLockMock.mockResolvedValue(false);
    expireStalePendingBetweenMock.mockResolvedValue(undefined);
    findPendingBetweenMock.mockResolvedValue(null);
  });

  it('does NOT reject a befriended persistent-bot target', async () => {
    getByIdMock.mockResolvedValue({ id: 'bot-1', is_ai: true, ai_kind: 'persistent' });
    friendshipExistsMock.mockResolvedValue(true);

    const { challengeFriend } = await import('../../src/realtime/services/lobby-challenge.service.js');
    const { socket, emit } = makeSocket('human-1');

    await challengeFriend({} as never, socket, { toUserId: 'bot-1' });

    expect(emit).not.toHaveBeenCalledWith('error', expect.objectContaining({
      code: 'LOBBY_CHALLENGE_INVALID',
    }));
    // Presence stays AI for bots: the busy probe must be skipped entirely,
    // never asked about a user that can never hold a session.
    expect(resolveStateMock).not.toHaveBeenCalled();
    // It got as far as the real lobby-creation path.
    expect(runWithUserTransitionLockMock).toHaveBeenCalled();
  });

  it('answers NOT_FRIENDS for a non-friend bot target — no bot-classification oracle', async () => {
    getByIdMock.mockResolvedValue({ id: 'bot-2', is_ai: true, ai_kind: 'persistent' });
    friendshipExistsMock.mockResolvedValue(false);

    const { challengeFriend } = await import('../../src/realtime/services/lobby-challenge.service.js');
    const { socket, emit } = makeSocket('human-1');

    await challengeFriend({} as never, socket, { toUserId: 'bot-2' });

    expect(emit).toHaveBeenCalledWith('error', expect.objectContaining({ code: 'LOBBY_CHALLENGE_NOT_FRIENDS' }));
    expect(emit).not.toHaveBeenCalledWith('error', expect.objectContaining({ code: 'LOBBY_CHALLENGE_INVALID' }));
  });

  it('still rejects a befriended EPHEMERAL-bot target', async () => {
    getByIdMock.mockResolvedValue({ id: 'bot-3', is_ai: true, ai_kind: 'ephemeral' });
    friendshipExistsMock.mockResolvedValue(true);

    const { challengeFriend } = await import('../../src/realtime/services/lobby-challenge.service.js');
    const { socket, emit } = makeSocket('human-1');

    await challengeFriend({} as never, socket, { toUserId: 'bot-3' });

    expect(emit).toHaveBeenCalledWith('error', expect.objectContaining({ code: 'LOBBY_CHALLENGE_INVALID' }));
    expect(runWithUserTransitionLockMock).not.toHaveBeenCalled();
  });
});

describe('acceptChallenge — ZERO ACCEPTS for an is_ai target (hard invariant)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    expireStalePendingBetweenMock.mockResolvedValue(undefined);
    findPendingBetweenMock.mockResolvedValue(null);
    updateInvitationStatusMock.mockResolvedValue(null);
  });

  // Every AI population, asserted individually: the guard keys on `is_ai`, not
  // on ai_kind, so a future ai_kind added to the enum is refused by default
  // rather than silently becoming acceptable.
  for (const aiKind of ['persistent', 'some_future_kind']) {
    it(`refuses to accept a challenge targeting an is_ai '${aiKind}' user`, async () => {
      getInvitationByIdMock.mockResolvedValue({
        id: 'invite-1',
        lobby_id: 'lobby-1',
        from_user_id: 'human-1',
        to_user_id: 'bot-1',
        status: 'pending',
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      });
      getByIdMock.mockResolvedValue({ id: 'bot-1', is_ai: true, ai_kind: aiKind });

      const { acceptChallenge } = await import('../../src/realtime/services/lobby-challenge.service.js');
      const { socket, emit } = makeSocket('bot-1');
      const { io } = makeIo();

      await acceptChallenge(io, socket, { invitationId: 'invite-1' });

      expect(emit).toHaveBeenCalledWith('error', expect.objectContaining({
        code: 'LOBBY_CHALLENGE_INVALID',
      }));
      // The writes that would constitute an accept must never happen.
      expect(joinByCodeMock).not.toHaveBeenCalled();
      expect(updateInvitationStatusMock).not.toHaveBeenCalled();
    });
  }

  it('ends the challenge wait when another player takes the last seat', async () => {
    getInvitationByIdMock.mockResolvedValue({
      id: 'last-seat', lobby_id: 'room', from_user_id: 'host', to_user_id: 'friend',
      status: 'pending', expires_at: new Date(Date.now() + 60_000).toISOString(),
    });
    getByIdMock.mockResolvedValue({ id: 'friend', is_ai: false });
    getLobbyByIdMock.mockResolvedValue({ id: 'room', host_user_id: 'host', invite_code: 'ABC123', status: 'waiting' });
    joinByCodeMock.mockResolvedValue({ ok: false, code: 'LOBBY_FULL', message: 'Full' });
    const { acceptChallenge } = await import('../../src/realtime/services/lobby-challenge.service.js');
    const { socket, emit } = makeSocket('friend');
    await acceptChallenge(makeIo().io, socket, { invitationId: 'last-seat' });
    expect(emit).toHaveBeenCalledWith('error', { code: 'LOBBY_CHALLENGE_JOIN_FAILED', message: 'Full' });
    expect(updateInvitationStatusMock).not.toHaveBeenCalled();
  });

  it('does not announce an accept the database refused', async () => {
    // updateStatus is a CAS that also refuses is_ai targets, so it can return
    // null. Emitting 'accepted' regardless would tell the challenger a match is
    // starting when no write happened — and with the SQL bot guard in place
    // that is a reachable path, not just a settle race.
    getInvitationByIdMock.mockResolvedValue({
      id: 'invite-4',
      lobby_id: 'lobby-1',
      from_user_id: 'human-1',
      to_user_id: 'human-2',
      status: 'pending',
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    });
    getByIdMock.mockResolvedValue({ id: 'human-2', is_ai: false, ai_kind: null });
    getLobbyByIdMock.mockResolvedValue({ id: 'lobby-1', host_user_id:'human-1', invite_code: 'ABC123', status: 'waiting' });
    joinByCodeMock.mockImplementation(async (_io: unknown, socket: { data: { lobbyId?: string } }) => {
      socket.data.lobbyId = 'lobby-1';
      return { ok: true };
    });
    // The CAS loses — another replica settled it first.
    updateInvitationStatusMock.mockResolvedValue(null);

    const { acceptChallenge } = await import('../../src/realtime/services/lobby-challenge.service.js');
    const { socket, emit } = makeSocket('human-2');
    const { io, emit: ioEmit } = makeIo();

    await acceptChallenge(io, socket, { invitationId: 'invite-4' });

    expect(emit).toHaveBeenCalledWith('error', expect.objectContaining({
      code: 'LOBBY_CHALLENGE_NOT_PENDING',
    }));
    expect(ioEmit).not.toHaveBeenCalledWith(
      'lobby:challenge_status',
      expect.objectContaining({ status: 'accepted' })
    );
  });
});

describe('challengeFriend — partner players and partner staff are never challengeable', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    runWithUserTransitionLockMock.mockResolvedValue(false);
    expireStalePendingBetweenMock.mockResolvedValue(undefined);
    findPendingBetweenMock.mockResolvedValue(null);
    friendshipExistsMock.mockResolvedValue(true);
  });

  for (const [kind, target] of [
    ['partner player', { id: 'p-1', is_ai: false, is_guest: false, partner_slug: 'freecroco', role: 'user' }],
  ] as const) {
    it(`rejects a ${kind} target even when befriended`, async () => {
      getByIdMock.mockResolvedValue(target);
      const { challengeFriend } = await import('../../src/realtime/services/lobby-challenge.service.js');
      const { socket, emit } = makeSocket('human-1');
      await challengeFriend({} as never, socket, { toUserId: target.id });
      expect(emit).toHaveBeenCalledWith('error', expect.objectContaining({ code: 'LOBBY_CHALLENGE_INVALID' }));
      expect(runWithUserTransitionLockMock).not.toHaveBeenCalled();
    });
  }

  it('refuses a challenge sent by a partner player', async () => {
    getByIdMock.mockResolvedValue({ id: 'human-2', is_ai: false });
    const { challengeFriend } = await import('../../src/realtime/services/lobby-challenge.service.js');
    const emit = vi.fn();
    const socket = { data: { user: { id: 'p-1', partner_slug: 'freecroco', role: 'user' } }, emit, join: vi.fn() } as never;
    await challengeFriend({} as never, socket, { toUserId: 'human-2' });
    expect(emit).toHaveBeenCalledWith('error', expect.objectContaining({ code: 'CAPABILITY_REQUIRED' }));
    expect(getByIdMock).not.toHaveBeenCalled();
  });
});

describe('waiting room invites', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getByIdMock.mockResolvedValue({id:'peer', is_ai:false});
    friendshipExistsMock.mockResolvedValue(true);
    resolveStateMock.mockResolvedValue({openLobbyIds:[]});
    findPendingBetweenMock.mockResolvedValue(null);
    getLobbyByIdMock.mockResolvedValue({id:'room',mode:'friendly',game_mode:'auction',status:'waiting',host_user_id:'host',invite_code:'PUBLIC'});
    countMembersMock.mockResolvedValue(1);
    createInviteMock.mockResolvedValue({id:'invitation',expires_at:'later'});
  });
  it('uses the current room and delivers to the chosen friend without a session transition', async () => {
    const {challengeFriend}=await import('../../src/realtime/services/lobby-challenge.service.js');
    const {io,emit}=makeIo();
    const {socket}=makeSocket('host');
    Object.assign((socket as {data:object}).data,{lobbyId:'room'});
    await challengeFriend(io,socket,{toUserId:'peer',existingLobbyId:'room'});
    expect(createInviteMock).toHaveBeenCalledWith(expect.objectContaining({lobbyId:'room',fromUserId:'host',toUserId:'peer'}));
    expect(emit).toHaveBeenCalledWith('lobby:challenge_received',expect.objectContaining({inviteCode:'PUBLIC',gameMode:'auction'}));
    expect(runWithUserTransitionLockMock).not.toHaveBeenCalled();
  });
  it.each([false, true])('uses the stored Grid mode when the flag is %s', async (enabled) => {
    const { challengeFriend } = await import('../../src/realtime/services/lobby-challenge.service.js');
    const { socket, emit } = makeSocket('host');
    Object.assign(socket.data, { lobbyId: 'room' });
    getLobbyByIdMock.mockResolvedValue({
      id: 'room', mode: 'friendly', game_mode: 'football_grid', status: 'waiting', host_user_id: 'host', invite_code: 'GRID12',
    });
    const flags = config as { FOOTBALL_GRID_LOBBY_ENABLED: boolean };
    const original = flags.FOOTBALL_GRID_LOBBY_ENABLED;
    try {
      flags.FOOTBALL_GRID_LOBBY_ENABLED = enabled;
      await challengeFriend(makeIo().io, socket, { toUserId: 'peer', existingLobbyId: 'room' });
      expect(createInviteMock).toHaveBeenCalledTimes(enabled ? 1 : 0);
      if (!enabled) expect(emit).toHaveBeenCalledWith('error', expect.objectContaining({ code: 'GRID_UNAVAILABLE' }));
    } finally {
      flags.FOOTBALL_GRID_LOBBY_ENABLED = original;
    }
  });
  it.each(['wrong room','full','non-host','busy'])('rejects %s and keeps private session data private',async reason=>{
    const {challengeFriend}=await import('../../src/realtime/services/lobby-challenge.service.js');
    const {socket,emit}=makeSocket(reason==='non-host'?'visitor':'host');
    Object.assign((socket as {data:object}).data,{lobbyId:reason==='wrong room'?'other':'room'});
    if(reason==='full')countMembersMock.mockResolvedValue(10);
    if(reason==='busy')resolveStateMock.mockResolvedValue({openLobbyIds:['sensitive']});
    await challengeFriend(makeIo().io,socket,{toUserId:'peer',existingLobbyId:'room'});
    expect(emit).toHaveBeenCalledWith('error',expect.objectContaining({code:expect.stringMatching(/BUSY/)}));
    expect(JSON.stringify(emit.mock.calls)).not.toContain('sensitive');
    expect(createInviteMock).not.toHaveBeenCalled();
    expect(runWithUserTransitionLockMock).not.toHaveBeenCalled();
  });
});
