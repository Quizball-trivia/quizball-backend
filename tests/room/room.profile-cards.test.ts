import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ calls: 0, rows: [] as unknown[], fail: false, gate: null as Promise<void> | null }));
vi.mock('../../src/db/index.js', () => ({
  sql: async () => {
    db.calls += 1;
    if (db.gate) await db.gate;
    if (db.fail) throw new Error('db down');
    return db.rows;
  },
}));
vi.mock('../../src/modules/leaderboards/leaderboard-clubs.js', () => ({
  leaderboardClubs: { resolve: async (name: string | null) => (name === 'Invented United' ? 'invented-united' : null) },
}));

const { profileCards, resetProfileCardCache } = await import('../../src/modules/room/room.profile-cards.js');
const { botClub } = await import('../../src/modules/room/games/zone-match/zone-match.seat-cards.js');

const HUMAN = '00000000-0000-4000-8000-000000000001';
const GUEST = '00000000-0000-4000-8000-000000000002';
const BOT = '00000000-0000-4000-8000-0000000000b0';

describe('room showdown profile cards', () => {
  beforeEach(() => {
    db.calls = 0;
    db.rows = [];
    db.fail = false;
    db.gate = null;
    resetProfileCardCache();
  });

  it('gives a person their flag and club, a guest neither, a bot without a club a made-up one; no form', async () => {
    db.rows = [
      { id: HUMAN, favorite_club: 'Invented United', country: 'ge', is_guest: false },
      { id: GUEST, favorite_club: 'Invented United', country: 'ge', is_guest: true },
      { id: BOT, favorite_club: null, country: 'es', is_guest: false },
    ];
    const cards = await profileCards('m1', [{ user_id: HUMAN }, { user_id: GUEST }, { user_id: BOT, is_ai: true }]);
    expect(cards.get(HUMAN)).toEqual({ form: [], clubId: 'invented-united', country: 'GE' });
    expect(cards.get(GUEST)).toEqual({ form: [], clubId: null, country: null });
    expect(cards.get(BOT)).toEqual({ form: [], clubId: botClub(BOT), country: 'ES' });
  });

  it('reads once per match; a slow read leaves the snapshot without cards; a failed read is tried again', async () => {
    let open!: () => void;
    db.gate = new Promise((resolve) => { open = resolve; });
    db.rows = [{ id: HUMAN, favorite_club: null, country: 'ge', is_guest: false }];
    expect((await profileCards('m2', [{ user_id: HUMAN }], 5)).size).toBe(0);
    open();
    expect((await profileCards('m2', [{ user_id: HUMAN }])).get(HUMAN)?.country).toBe('GE');
    expect(db.calls).toBe(1);

    db.gate = null;
    db.fail = true;
    expect((await profileCards('m3', [{ user_id: HUMAN }])).size).toBe(0);
    db.fail = false;
    expect((await profileCards('m3', [{ user_id: HUMAN }])).get(HUMAN)?.country).toBe('GE');
    expect(db.calls).toBe(3);
  });
});
