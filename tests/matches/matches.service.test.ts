import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import '../setup.js';

const listMembersWithUserMock = vi.fn();
const createMatchMock = vi.fn();
const insertMatchPlayersMock = vi.fn();
const getUserByIdMock = vi.fn();
const ensureProfileMock = vi.fn();
const buildAiMatchContextMock = vi.fn();
const markMatchCompletedMock = vi.fn();
const listMatchPlayersMock = vi.fn();
const recordUserModeStatsMock = vi.fn();
const setPlacementsInTxMock = vi.fn();
const getRandomQuestionCandidatesForMatchMock = vi.fn();
const insertMatchQuestionsMock = vi.fn();

// Entity-repo mocks for the new cross-entity service orchestrators
// (recordPartyQuizAnswerIfMissing).
const insertMatchAnswerIfMissingInTxMock = vi.fn();
const updatePlayerTotalsInTxMock = vi.fn();
const getAnswerForUserInTxMock = vi.fn();
const sqlQueryMock = vi.fn();

// sql.begin's callback often does an inline `tx.unsafe(...)` read
// (recordPartyQuizAnswerIfMissing reads the existing match_players row on
// ON CONFLICT). The sentinel tx returned by sqlBeginMock needs `.unsafe`
// so those reads don't throw.
const txUnsafeMock = vi.fn();

/**
 * Stand-in for `sql.begin(cb)`. Just invokes the callback with a sentinel
 * `tx` value and resolves with whatever it returns — the repo mocks below
 * don't actually need a postgres transaction handle.
 */
const sqlBeginMock = vi.fn(async (cb: (tx: unknown) => Promise<unknown>) => {
  const tx = { unsafe: (...args: unknown[]) => txUnsafeMock(...args) };
  return cb(tx);
});

vi.mock('../../src/db/index.js', () => ({
  sql: Object.assign((...args: unknown[]) => sqlQueryMock(...args), {
    begin: (cb: (tx: unknown) => Promise<unknown>) => sqlBeginMock(cb),
    json: (v: unknown) => v,
  }),
}));

vi.mock('../../src/core/index.js', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock('../../src/modules/lobbies/lobbies.repo.js', () => ({
  lobbiesRepo: {
    listMembersWithUser: (...args: unknown[]) => listMembersWithUserMock(...args),
  },
}));

vi.mock('../../src/modules/matches/matches.repo.js', () => ({
  matchesRepo: {
    createMatch: (...args: unknown[]) => createMatchMock(...args),
    markMatchCompleted: (...args: unknown[]) => markMatchCompletedMock(...args),
    recordUserModeStats: (...args: unknown[]) => recordUserModeStatsMock(...args),
  },
}));

vi.mock('../../src/modules/matches/match-events.repo.js', () => ({
  matchEventsRepo: {},
}));

vi.mock('../../src/modules/matches/match-players.repo.js', () => ({
  matchPlayersRepo: {
    setPlacementsInTx: (...args: unknown[]) => setPlacementsInTxMock(...args),
    insertMatchPlayers: (...args: unknown[]) => insertMatchPlayersMock(...args),
    listMatchPlayers: (...args: unknown[]) => listMatchPlayersMock(...args),
    updatePlayerTotalsInTx: (...args: unknown[]) =>
      updatePlayerTotalsInTxMock(...args),
  },
}));

vi.mock('../../src/modules/matches/match-answers.repo.js', () => ({
  matchAnswersRepo: {
    insertMatchAnswerIfMissingInTx: (...args: unknown[]) =>
      insertMatchAnswerIfMissingInTxMock(...args),
    getAnswerForUserInTx: (...args: unknown[]) =>
      getAnswerForUserInTxMock(...args),
  },
}));

vi.mock('../../src/modules/matches/match-questions.repo.js', () => ({
  matchQuestionsRepo: {
    getRandomQuestionCandidatesForMatch: (...args: unknown[]) =>
      getRandomQuestionCandidatesForMatchMock(...args),
    insertMatchQuestions: (...args: unknown[]) => insertMatchQuestionsMock(...args),
  },
}));

vi.mock('../../src/modules/users/users.repo.js', () => ({
  usersRepo: {
    getById: (...args: unknown[]) => getUserByIdMock(...args),
    getByIds: async (ids: string[]) => new Map(ids.map(id => [id, { id, is_guest: false }])),
  },
}));

vi.mock('../../src/modules/ranked/ranked.service.js', () => ({
  rankedService: {
    ensureProfile: (...args: unknown[]) => ensureProfileMock(...args),
    buildAiMatchContext: (...args: unknown[]) => buildAiMatchContextMock(...args),
  },
}));

describe('matches.service friendly-party-quiz variants', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listMembersWithUserMock.mockResolvedValue([]);
    createMatchMock.mockResolvedValue({ id: 'match-1' });
    insertMatchPlayersMock.mockResolvedValue(undefined);
    getUserByIdMock.mockResolvedValue({ id: 'user-1', is_ai: false });
    ensureProfileMock.mockResolvedValue({ placementStatus: 'placed' });
    buildAiMatchContextMock.mockReturnValue(null);
    getRandomQuestionCandidatesForMatchMock.mockResolvedValue([]);
    insertMatchQuestionsMock.mockResolvedValue([]);
  });

  it('rejects party question dispatch when the atomic target is missing', async () => {
    const { matchesService } = await import('../../src/modules/matches/matches.service.js');
    sqlQueryMock.mockResolvedValue([{ match_updated: false, question_updated: false }]);

    await expect(matchesService.persistPartyQuestionDispatch({
      matchId: 'missing-match',
      qIndex: 0,
      statePayload: { currentQuestion: { qIndex: 0, correctIndex: 1 } },
      shownAt: new Date('2026-07-20T21:00:00.000Z'),
      deadlineAt: new Date('2026-07-20T21:00:13.000Z'),
    })).rejects.toMatchObject({ statusCode: 409 });
  });

  it('resolves explicit and fallback match variants correctly', async () => {
    const { resolveMatchVariant } = await import('../../src/modules/matches/matches.service.js');

    expect(resolveMatchVariant({ variant: 'friendly_party_quiz' }, 'friendly')).toBe('friendly_party_quiz');
    expect(resolveMatchVariant({ variant: 'friendly_possession' }, 'friendly')).toBe('friendly_possession');
    expect(resolveMatchVariant(null, 'friendly')).toBe('friendly_possession');
    expect(resolveMatchVariant(null, 'ranked')).toBe('ranked_sim');
  });

  it('creates party quiz matches with host-first player ordering and sequential seats', async () => {
    listMembersWithUserMock.mockResolvedValue([
      { user_id: 'guest-a' },
      { user_id: 'host-user' },
      { user_id: 'guest-b' },
      { user_id: 'guest-c' },
    ]);

    const { matchesService } = await import('../../src/modules/matches/matches.service.js');

    const result = await matchesService.createMatchFromLobby({
      lobbyId: 'lobby-party',
      mode: 'friendly',
      variant: 'friendly_party_quiz',
      hostUserId: 'host-user',
      categoryAId: 'cat-party',
      categoryBId: null,
    });

    expect(createMatchMock).toHaveBeenCalledWith({
      lobbyId: 'lobby-party',
      mode: 'friendly',
      categoryAId: 'cat-party',
      categoryBId: null,
      totalQuestions: 10,
      statePayload: expect.objectContaining({
        variant: 'friendly_party_quiz',
        totalQuestions: 10,
      }),
      rankedContext: null,
      isDev: undefined,
    });
    expect(insertMatchPlayersMock).toHaveBeenCalledWith('match-1', [
      { userId: 'host-user', seat: 1 },
      { userId: 'guest-a', seat: 2 },
      { userId: 'guest-b', seat: 3 },
      { userId: 'guest-c', seat: 4 },
    ]);
    expect(result.playerIds).toEqual(['host-user', 'guest-a', 'guest-b', 'guest-c']);
    expect(result.variant).toBe('friendly_party_quiz');
  });

  it('pre-seeds a complete party question pack in one bulk insert', async () => {
    listMembersWithUserMock.mockResolvedValue([
      { user_id: 'host-user' },
      { user_id: 'guest-a' },
    ]);
    getRandomQuestionCandidatesForMatchMock.mockResolvedValue(
      Array.from({ length: 10 }, (_, index) => ({
        id: `question-${index}`,
        category_id: 'cat-party',
        payload: {
          type: 'mcq_single',
          options: [
            { id: 'a', text: { en: 'Correct' }, is_correct: true },
            { id: 'b', text: { en: 'Wrong B' }, is_correct: false },
            { id: 'c', text: { en: 'Wrong C' }, is_correct: false },
            { id: 'd', text: { en: 'Wrong D' }, is_correct: false },
          ],
        },
      })),
    );

    const { matchesService } = await import('../../src/modules/matches/matches.service.js');
    await matchesService.createMatchFromLobby({
      lobbyId: 'lobby-party-pack',
      mode: 'friendly',
      variant: 'friendly_party_quiz',
      hostUserId: 'host-user',
      categoryAId: 'cat-party',
      categoryBId: null,
    });

    expect(getRandomQuestionCandidatesForMatchMock).toHaveBeenCalledWith({
      matchId: 'match-1',
      categoryIds: ['cat-party'],
      difficulties: ['easy', 'medium', 'hard'],
      limit: 10,
    });
    expect(insertMatchQuestionsMock).toHaveBeenCalledTimes(1);
    const insertedPack = insertMatchQuestionsMock.mock.calls[0]?.[1] as Array<{ qIndex: number }>;
    expect(insertedPack).toHaveLength(10);
    expect(insertedPack.map((question) => question.qIndex)).toEqual(
      Array.from({ length: 10 }, (_, index) => index),
    );
    expect(insertMatchQuestionsMock).toHaveBeenCalledWith(
      'match-1',
      expect.arrayContaining([
        expect.objectContaining({ qIndex: 0, questionId: 'question-0', correctIndex: 0 }),
        expect.objectContaining({ qIndex: 9, questionId: 'question-9', correctIndex: 0 }),
      ]),
    );
  });

  it('rejects party quiz creation when the lobby has fewer than 2 members', async () => {
    listMembersWithUserMock.mockResolvedValue([
      { user_id: 'host-user' },
    ]);

    const { matchesService } = await import('../../src/modules/matches/matches.service.js');

    await expect(
      matchesService.createMatchFromLobby({
        lobbyId: 'lobby-too-small',
        mode: 'friendly',
        variant: 'friendly_party_quiz',
        hostUserId: 'host-user',
        categoryAId: 'cat-party',
        categoryBId: null,
      })
    ).rejects.toMatchObject({
      message: 'Party quiz requires between 2 and 6 members',
    });
    expect(createMatchMock).not.toHaveBeenCalled();
  });

  // ── completeMatch tests are in their own describe block below ──
});

describe('matches.service completeMatch', () => {
  const matchId = 'match-99';
  const userA = 'user-a';
  const userB = 'user-b';

  beforeEach(() => {
    vi.clearAllMocks();
    sqlBeginMock.mockImplementation(async (cb) => cb('tx'));
    markMatchCompletedMock.mockResolvedValue({
      id: matchId,
      mode: 'friendly',
      ended_at: '2026-01-01T00:00:00.000Z',
      is_dev: false,
    });
    listMatchPlayersMock.mockResolvedValue([
      { user_id: userA, seat: 1 },
      { user_id: userB, seat: 2 },
    ]);
    recordUserModeStatsMock.mockResolvedValue(undefined);
  });

  it('increments wins/losses for the winning player and their opponent', async () => {
    const { matchesService } = await import('../../src/modules/matches/matches.service.js');

    await matchesService.completeMatch(matchId, userA);

    expect(markMatchCompletedMock).toHaveBeenCalledWith('tx', matchId, userA, undefined);
    expect(listMatchPlayersMock).toHaveBeenCalledWith(matchId, 'tx');
    expect(recordUserModeStatsMock).toHaveBeenCalledTimes(1);
    const [, statRows] = (recordUserModeStatsMock.mock.calls[0] as [unknown, Array<Record<string, unknown>>]);
    expect(statRows).toEqual([
      { userId: userA, mode: 'friendly', wins: 1, losses: 0, draws: 0, lastMatchAt: '2026-01-01T00:00:00.000Z' },
      { userId: userB, mode: 'friendly', wins: 0, losses: 1, draws: 0, lastMatchAt: '2026-01-01T00:00:00.000Z' },
    ]);
  });

  it('increments draws for both players when winnerId is null', async () => {
    const { matchesService } = await import('../../src/modules/matches/matches.service.js');

    await matchesService.completeMatch(matchId, null);

    expect(markMatchCompletedMock).toHaveBeenCalledWith('tx', matchId, null, undefined);
    const [, statRows] = (recordUserModeStatsMock.mock.calls[0] as [unknown, Array<Record<string, unknown>>]);
    expect(statRows).toEqual([
      { userId: userA, mode: 'friendly', wins: 0, losses: 0, draws: 1, lastMatchAt: '2026-01-01T00:00:00.000Z' },
      { userId: userB, mode: 'friendly', wins: 0, losses: 0, draws: 1, lastMatchAt: '2026-01-01T00:00:00.000Z' },
    ]);
  });

  it('a match everybody walked out of has no winner and no draw: everybody lost', async () => {
    const { matchesService } = await import('../../src/modules/matches/matches.service.js');

    await matchesService.completeMatch(matchId, null, undefined, { allLost: true });

    const [, statRows] = (recordUserModeStatsMock.mock.calls[0] as [unknown, Array<Record<string, unknown>>]);
    expect(statRows).toEqual([
      { userId: userA, mode: 'friendly', wins: 0, losses: 1, draws: 0, lastMatchAt: '2026-01-01T00:00:00.000Z' },
      { userId: userB, mode: 'friendly', wins: 0, losses: 1, draws: 0, lastMatchAt: '2026-01-01T00:00:00.000Z' },
    ]);
  });

  it('writes draw placements INSIDE the completion transaction (never after commit)', async () => {
    const { matchesService } = await import('../../src/modules/matches/matches.service.js');
    setPlacementsInTxMock.mockResolvedValue(undefined);

    await matchesService.completeMatch(matchId, null, undefined, {
      placements: [{ userId: userA, placement: 1 }, { userId: userB, placement: 1 }],
    });

    expect(setPlacementsInTxMock).toHaveBeenCalledWith('tx', matchId, [
      { userId: userA, placement: 1 },
      { userId: userB, placement: 1 },
    ]);
    // Same transaction handle as the completion + stats writes.
    expect(markMatchCompletedMock).toHaveBeenCalledWith('tx', matchId, null, undefined);
    expect(recordUserModeStatsMock).toHaveBeenCalledTimes(1);
  });

  it('skips the stats upsert entirely on dev matches', async () => {
    markMatchCompletedMock.mockResolvedValue({
      id: matchId,
      mode: 'friendly',
      ended_at: '2026-01-01T00:00:00.000Z',
      is_dev: true,
    });

    const { matchesService } = await import('../../src/modules/matches/matches.service.js');
    await matchesService.completeMatch(matchId, userA);

    expect(markMatchCompletedMock).toHaveBeenCalledOnce();
    // Crucially: no roster read, no stats write — dev matches don't pollute
    // aggregate stats.
    expect(listMatchPlayersMock).not.toHaveBeenCalled();
    expect(recordUserModeStatsMock).not.toHaveBeenCalled();
  });

  it('is idempotent on a double-call (markMatchCompleted returns null the second time)', async () => {
    markMatchCompletedMock
      .mockResolvedValueOnce({
        id: matchId,
        mode: 'friendly',
        ended_at: '2026-01-01T00:00:00.000Z',
        is_dev: false,
      })
      .mockResolvedValueOnce(null); // 2nd call hits the `WHERE status = 'active'` guard

    const { matchesService } = await import('../../src/modules/matches/matches.service.js');

    await matchesService.completeMatch(matchId, userA);
    await matchesService.completeMatch(matchId, userA);

    expect(markMatchCompletedMock).toHaveBeenCalledTimes(2);
    expect(recordUserModeStatsMock).toHaveBeenCalledTimes(1); // not twice
  });

  it('rolls the whole transaction back when the stats upsert throws', async () => {
    // Atomicity smoke: when the repo's stats upsert throws, completeMatch
    // should propagate the error (which causes sql.begin to roll back the
    // markMatchCompleted UPDATE in production — the match stays 'active'
    // and a retry will work).
    recordUserModeStatsMock.mockRejectedValueOnce(new Error('boom'));

    const { matchesService } = await import('../../src/modules/matches/matches.service.js');

    await expect(matchesService.completeMatch(matchId, userA)).rejects.toThrow('boom');
    expect(markMatchCompletedMock).toHaveBeenCalledOnce();
  });
});

// ─── Cross-entity orchestrators added in the matches.repo split ──────────
// These tests are service-orchestration smoke. They prove the service calls
// the right repo methods in the right order with the right args, and
// short-circuits correctly on the idempotency path. They do NOT prove DB
// rollback — the mocked sql.begin in this file just invokes the callback
// synchronously, so a thrown step doesn't actually undo a previous step's
// write. Real rollback semantics rely on postgres + sql.begin in
// production and would need a DB-backed integration test to pin.

describe('matches.service recordPartyQuizAnswerIfMissing', () => {
  const matchId = 'match-party-1';
  const userId = 'user-party-1';
  const answerInput = {
    matchId,
    qIndex: 5,
    userId,
    selectedIndex: 2,
    isCorrect: true,
    timeMs: 1234,
    pointsEarned: 10,
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('still rejects a missing participant or answer after the conflict read', async () => {
    sqlQueryMock.mockResolvedValueOnce([{ inserted: false, answer: null, player: null, round_open: true }]).mockResolvedValueOnce([]);
    const { matchesService } = await import('../../src/modules/matches/matches.service.js');
    await expect(matchesService.recordPartyQuizAnswerIfMissing(answerInput)).rejects.toThrow(/incomplete state/);
  });

  it('review 2026-10-06 B1: a closed round with no answer of this player returns roundClosed (after the fresh read)', async () => {
    sqlQueryMock.mockResolvedValueOnce([{ inserted: false, answer: null, player: null, round_open: false }]).mockResolvedValueOnce([]);
    const { matchesService } = await import('../../src/modules/matches/matches.service.js');
    const result = await matchesService.recordPartyQuizAnswerIfMissing(answerInput);
    expect(result).toEqual({ inserted: false, answer: null, player: null, roundClosed: true });
    expect(sqlQueryMock).toHaveBeenCalledTimes(2);
    expect(sqlQueryMock.mock.calls[0][0].join('')).toMatch(/current_q_index = .*FOR SHARE/s);
  });

  it('review round 4 (#6): an answer already recorded is returned (acknowledged) even when the round has closed since', async () => {
    sqlQueryMock.mockResolvedValueOnce([{ inserted: false, answer: null, player: null, round_open: false }])
      .mockResolvedValueOnce([{ answer: { id: 'original', selected_index: 2 }, player: { total_points: 17 } }]);
    const { matchesService } = await import('../../src/modules/matches/matches.service.js');
    const result = await matchesService.recordPartyQuizAnswerIfMissing(answerInput);
    expect(result).toEqual({ inserted: false, answer: { id: 'original', selected_index: 2 }, player: { total_points: 17 } });
  });
});
