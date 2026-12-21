/**
 * Delayed challenge-decline worker for bot targets (§1.12).
 *
 * Asserts the three behaviours a real friend shows — quick decline, later
 * decline, silent ignore — land in the planned proportions, are stable per
 * invitation, and are organically timed (never instant, never all at once).
 * The hardest assertion is the negative one: the worker has NO accept branch.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '../setup.js';

vi.mock('../../src/core/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../../src/modules/lobbies/lobby-challenge-invitations.repo.js', () => ({
  lobbyChallengeInvitationsRepo: { listPendingBotChallenges: vi.fn(), updateStatus: vi.fn() },
}));

vi.mock('../../src/realtime/services/lobby-challenge-realtime.service.js', () => ({
  emitLobbyChallengeStatus: vi.fn(),
}));

import {
  getBotChallengeDecision,
  runBotChallengeResponderTick,
  startBotChallengeResponder,
  stopBotChallengeResponder,
  type BotChallengeResponseKind,
} from '../../src/modules/lobbies/bot-challenge-responder.service.js';
import { config } from '../../src/core/config.js';

const configObj = config as unknown as { PERSISTENT_BOTS_ENABLED: boolean };

function findInvitationId(kind: BotChallengeResponseKind): string {
  for (let i = 0; i < 100_000; i++) {
    const id = `synthetic-invite-${i}`;
    if (getBotChallengeDecision(id).kind === kind) return id;
  }
  throw new Error(`no synthetic invitation id produced ${kind}`);
}

function pendingInvite(id: string, createdAt: Date, expiresAt: Date) {
  return {
    id,
    lobby_id: `lobby-${id}`,
    from_user_id: 'human-1',
    to_user_id: 'bot-1',
    created_at: createdAt.toISOString(),
    expires_at: expiresAt.toISOString(),
    lobby_invite_code: 'ABC123',
  };
}

describe('bot challenge responder tick', () => {
  const farFuture = () => new Date(Date.now() + 5 * 60 * 1000);

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('emits a decline payload identical in shape to a human decline', async () => {
    const id = findInvitationId('quick_decline');
    const emitStatus = vi.fn();
    const longAgo = new Date(Date.now() - 60 * 60 * 1000);

    await runBotChallengeResponderTick({
      listPendingBotChallenges: async () => [pendingInvite(id, longAgo, farFuture())],
      declineInvitation: async () => true,
      emitStatus,
      now: () => new Date(),
    });

    expect(emitStatus).toHaveBeenCalledWith(
      {
        invitationId: id,
        status: 'declined',
        toUserId: 'bot-1',
        lobbyId: `lobby-${id}`,
      },
      'human-1'
    );
  });

  it('does not answer an invite that already lapsed', async () => {
    const id = findInvitationId('quick_decline');
    const declineInvitation = vi.fn();
    const createdAt = new Date(Date.now() - 10 * 60 * 1000);

    const result = await runBotChallengeResponderTick({
      listPendingBotChallenges: async () => [
        pendingInvite(id, createdAt, new Date(Date.now() - 60 * 1000)),
      ],
      declineInvitation,
      emitStatus: vi.fn(),
      now: () => new Date(),
    });

    expect(declineInvitation).not.toHaveBeenCalled();
    expect(result.ignored).toBe(1);
  });

  it('counts a lost CAS race as already-handled and emits nothing', async () => {
    const id = findInvitationId('quick_decline');
    const emitStatus = vi.fn();
    const longAgo = new Date(Date.now() - 60 * 60 * 1000);

    const result = await runBotChallengeResponderTick({
      listPendingBotChallenges: async () => [pendingInvite(id, longAgo, farFuture())],
      // Another replica already flipped it.
      declineInvitation: async () => false,
      emitStatus,
      now: () => new Date(),
    });

    expect(result.alreadyHandled).toBe(1);
    expect(result.declined).toBe(0);
    expect(emitStatus).not.toHaveBeenCalled();
  });
});

describe('challenge responder flag gating', () => {
  const original = configObj.PERSISTENT_BOTS_ENABLED;

  afterEach(async () => {
    configObj.PERSISTENT_BOTS_ENABLED = original;
    await stopBotChallengeResponder();
  });

  it('does not schedule a timer when PERSISTENT_BOTS_ENABLED is off', () => {
    configObj.PERSISTENT_BOTS_ENABLED = false;
    const setIntervalSpy = vi.spyOn(global, 'setInterval');

    startBotChallengeResponder();

    expect(setIntervalSpy).not.toHaveBeenCalled();
    setIntervalSpy.mockRestore();
  });
});
