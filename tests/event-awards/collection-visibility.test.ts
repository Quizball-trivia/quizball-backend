import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

const listForUser = vi.fn();
const friendshipExists = vi.fn();
const getById = vi.fn();
const db = vi.hoisted(() => ({ settings: null as null | { collection_visibility: string; stats_visibility: string }, pins: null as null | string[] }));

vi.mock('../../src/modules/event-awards/event-awards.repo.js', () => ({
  eventAwardsRepo: { listForUser: (...a: unknown[]) => listForUser(...a), markSeen: vi.fn() },
}));
vi.mock('../../src/modules/users/users.service.js', () => ({
  usersService: { assertPublicUserVisible: vi.fn() },
}));
vi.mock('../../src/modules/users/users.repo.js', () => ({
  usersRepo: { getById: (...a: unknown[]) => getById(...a) },
}));
vi.mock('../../src/modules/friends/friends.repo.js', () => ({
  friendsRepo: { friendshipExists: (...a: unknown[]) => friendshipExists(...a) },
}));
vi.mock('../../src/db/index.js', () => ({
  sql: vi.fn(async (strings: TemplateStringsArray) => {
    const text = strings.join('?');
    if (text.includes('collection_visibility')) return db.settings ? [db.settings] : [];
    if (text.includes('pinned_badges')) return db.pins ? [{ pinned_badges: db.pins }] : [];
    throw new Error(`unexpected query: ${text}`);
  }),
}));

const { config } = await import('../../src/core/config.js');
const { eventAwardsController } = await import('../../src/modules/event-awards/event-awards.controller.js');

const OWNER = '11111111-1111-4111-8111-111111111111';
const FRIEND = '22222222-2222-4222-8222-222222222222';
const STRANGER = '33333333-3333-4333-8333-333333333333';
const PINNED = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const ROWS = [
  { id: PINNED, event_slug: 'weekend-league-2026-10-10', place: 1, awarded_at: '2026-10-11T00:00:00Z', seen_at: null },
  { id: OTHER, event_slug: 'weekend-league-2026-10-17', place: 2, awarded_at: '2026-10-18T00:00:00Z', seen_at: null },
];

async function call(viewerId: string): Promise<{ ids: string[]; headers: Record<string, string> }> {
  const json = vi.fn();
  const headers: Record<string, string> = {};
  await eventAwardsController.getUserAwards(
    { user: { id: viewerId }, query: {}, validated: { params: { userId: OWNER } } } as never,
    { json, setHeader: (k: string, v: string) => { headers[k] = v; } } as never,
  );
  return { ids: json.mock.calls[0][0].awards.map((a: { id: string }) => a.id), headers };
}
const awardsSeenBy = async (viewerId: string) => (await call(viewerId)).ids;

const visibility = (v: string) => { db.settings = { collection_visibility: v, stats_visibility: 'everyone' }; };

beforeEach(() => {
  vi.clearAllMocks();
  listForUser.mockResolvedValue(ROWS);
  getById.mockResolvedValue({ id: OWNER, is_banned: false });
  friendshipExists.mockImplementation(async (a: string, b: string) => [a, b].includes(FRIEND) && [a, b].includes(OWNER));
  db.settings = null;
  db.pins = [`event:${PINNED}`];
});
afterEach(() => { config.SEASON3_PROFILE_ENABLED = false; });

describe('GET /users/:id/event-awards with the Season 3 profile on', () => {
  beforeEach(() => { config.SEASON3_PROFILE_ENABLED = true; });

  it('shows everything when the Collection is open to everyone (and by default)', async () => {
    expect(await awardsSeenBy(STRANGER)).toEqual([PINNED, OTHER]);
    visibility('everyone');
    expect(await awardsSeenBy(STRANGER)).toEqual([PINNED, OTHER]);
  });

  it('friends only: a stranger sees just the pinned award, a friend sees all', async () => {
    visibility('friends');
    expect(await awardsSeenBy(STRANGER)).toEqual([PINNED]);
    expect(await awardsSeenBy(FRIEND)).toEqual([PINNED, OTHER]);
  });

  it('only me: friends and strangers see just the pinned award, the owner sees all', async () => {
    visibility('only_me');
    expect(await awardsSeenBy(FRIEND)).toEqual([PINNED]);
    expect(await awardsSeenBy(STRANGER)).toEqual([PINNED]);
    expect(await awardsSeenBy(OWNER)).toEqual([PINNED, OTHER]);
  });

  it('a banned target shows nothing to others, even with the Collection open to everyone; the owner still sees all', async () => {
    visibility('everyone');
    getById.mockResolvedValue({ id: OWNER, is_banned: true });
    expect(await awardsSeenBy(STRANGER)).toEqual([]);
    expect(await awardsSeenBy(FRIEND)).toEqual([]);
    expect(await awardsSeenBy(OWNER)).toEqual([PINNED, OTHER]);
  });

  it('the per-viewer answer is never cached publicly', async () => {
    expect((await call(STRANGER)).headers['Cache-Control']).toBe('private, no-store');
    getById.mockResolvedValue({ id: OWNER, is_banned: true });
    expect((await call(STRANGER)).headers['Cache-Control']).toBe('private, no-store');
  });

  it('hides everything when nothing is pinned', async () => {
    visibility('only_me');
    db.pins = [];
    expect(await awardsSeenBy(STRANGER)).toEqual([]);
  });
});

describe('GET /users/:id/event-awards with the Season 3 profile off', () => {
  it('is unchanged: every award, no privacy or ban lookup, no cache header', async () => {
    visibility('only_me');
    getById.mockResolvedValue({ id: OWNER, is_banned: true });
    const { ids, headers } = await call(STRANGER);
    expect(ids).toEqual([PINNED, OTHER]);
    expect(headers).toEqual({});
    expect(getById).not.toHaveBeenCalled();
    expect(friendshipExists).not.toHaveBeenCalled();
    const { sql } = await import('../../src/db/index.js');
    expect(sql).not.toHaveBeenCalled();
  });
});
