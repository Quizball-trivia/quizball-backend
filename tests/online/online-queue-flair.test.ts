import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The found moment of the ranked queue carries both seats' Season 3 flair (frame + stamp, title, pin 1), read once for
 * the match's member seats (the set its first snapshot reads), and nothing when the reader is off or answers nothing.
 */
const h = vi.hoisted(() => ({
  opponent: null as null | { userId: string; username: string; avatarUrl: null; avatarCustomization: null; country: null; isGuest: boolean },
  flair: null as Map<string, unknown> | null,
  flairCalls: [] as Array<{ matchId: string; userIds: readonly string[] }>,
}));

vi.mock('../../src/modules/online/online-queue.repo.js', () => ({
  lockBucket: vi.fn(),
  onlineQueueRepo: {
    openSearch: vi.fn(async () => null),
    liveSeated: vi.fn(async (userId: string) => ({ id: 'search-1', user_id: userId, game: 'tenable', is_guest: false, status: 'seated', match_id: 'match-1', reason: null, created_at: new Date() })),
    dbNow: vi.fn(async () => new Date()),
    touch: vi.fn(),
    opponentOf: vi.fn(async () => h.opponent),
  },
}));
vi.mock('../../src/modules/rank/rank.db.js', async (importOriginal) => ({ ...(await importOriginal<object>()), rankLayerKnown: () => true }));
vi.mock('../../src/modules/badges/badges.flair.js', () => ({
  flairForMatch: vi.fn(async (matchId: string, userIds: readonly string[]) => {
    h.flairCalls.push({ matchId, userIds });
    return h.flair;
  }),
}));

const { onlineQueueService } = await import('../../src/realtime/services/online-queue.service.js');

const PIN = { ref: 'legacy:debut_match', badge: 'debut_match', family: 'classics', grade: 0, params: {} };
const FRAMED = { frame: { item: 'frame_chalk', kind: 'store', stamp: null }, title: { id: 'hat_trick_hero', seal: 'bronze', params: {}, validUntil: null }, pins: [PIN] };
const BARE = { frame: { item: 'frame_world', kind: 'store', stamp: null }, title: null, pins: [] };

async function sync(userId = 'me') {
  const sent: Array<Record<string, unknown>> = [];
  const socket = { data: { user: { id: userId } }, emit: (_event: string, payload: Record<string, unknown>) => sent.push(payload) };
  await onlineQueueService.handleSync({} as never, socket as never);
  return sent[0]!;
}

describe('ranked queue found moment: flair', () => {
  beforeEach(() => {
    h.flairCalls.length = 0;
    h.opponent = { userId: 'rival', username: 'Rival', avatarUrl: null, avatarCustomization: null, country: null, isGuest: false };
  });

  it('carries the opponent\'s flair and the searcher\'s own (frame + title, no pins), from one read of both member seats', async () => {
    h.flair = new Map([['me', FRAMED], ['rival', BARE]]);
    const payload = await sync();
    expect(payload).toMatchObject({ state: 'found', matchId: 'match-1', opponent: { userId: 'rival', flair: BARE }, selfFlair: { ...FRAMED, pins: [] } });
    expect(h.flairCalls).toEqual([{ matchId: 'match-1', userIds: ['me', 'rival'] }]);
  });

  it('a guest opponent is not read; the payload never says what kind of player the opponent is', async () => {
    h.opponent = { ...h.opponent!, isGuest: true };
    h.flair = new Map([['me', FRAMED]]);
    const payload = await sync();
    expect(h.flairCalls[0]!.userIds).toEqual(['me']);
    expect(payload.opponent).not.toHaveProperty('flair');
    expect(JSON.stringify(payload)).not.toMatch(/bot|is_ai|skill/i);
  });

  it('switched off or not read in time: no flair fields at all', async () => {
    h.flair = null;
    const payload = await sync();
    expect(payload.opponent).toEqual(h.opponent);
    expect(payload).not.toHaveProperty('selfFlair');
  });
});
