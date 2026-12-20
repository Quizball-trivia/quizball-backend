import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ calls: 0, rows: [] as unknown[], fail: false, gate: null as Promise<void> | null }));
vi.mock('../../src/db/index.js', () => ({
  // The main statement counts; its `before` fragment is only a piece of it.
  sql: async (strings: TemplateStringsArray) => {
    if (!strings.join('').includes('unnest')) return [];
    db.calls += 1;
    if (db.gate) await db.gate;
    if (db.fail) throw new Error('db down');
    return db.rows;
  },
}));
vi.mock('../../src/modules/leaderboards/leaderboard-clubs.js', () => ({
  leaderboardClubs: { resolve: async (name: string | null) => (name === 'Invented United' ? 'invented-united' : null) },
}));

const { BOT_CLUBS, botSeatCard, formResultOf, resetSeatCardCache, seatCards } = await import('../../src/modules/room/games/zone-match/zone-match.seat-cards.js');

const HUMAN = '00000000-0000-4000-8000-000000000001';
const BOT = '00000000-0000-4000-8000-0000000000b0';

describe('zone match seat cards', () => {
  beforeEach(() => {
    db.calls = 0;
    db.rows = [];
    db.fail = false;
    db.gate = null;
    resetSeatCardCache();
  });

  it('reads W/D/L from the seat places', () => {
    expect(formResultOf(1, 2)).toBe('W');
    expect(formResultOf(2, 1)).toBe('L');
    expect(formResultOf(1, 1)).toBe('D');
    // The other seat gone (its user deleted): a first place is still a win.
    expect(formResultOf(1, null)).toBe('W');
  });

  it('gives a bot the same believable card every time, never a draw, a real catalogue club', () => {
    const a = botSeatCard(BOT, 'match-1');
    expect(botSeatCard(BOT, 'match-1')).toEqual(a);
    expect(a.form.length).toBeGreaterThanOrEqual(1);
    expect(a.form.length).toBeLessThanOrEqual(3);
    expect(BOT_CLUBS).toContain(a.clubId);
    // The club is the bot's own; the form is per match.
    const forms = new Set<string>();
    for (let i = 0; i < 40; i += 1) {
      const card = botSeatCard(BOT, `match-${i}`);
      expect(card.clubId).toBe(a.clubId);
      expect(card.form.every((r) => r === 'W' || r === 'L')).toBe(true);
      forms.add(card.form.join(''));
    }
    expect(forms.size).toBeGreaterThan(3);
    const clubs = new Set(Array.from({ length: 60 }, (_, i) => botSeatCard(`bot-${i}`, 'm').clubId));
    expect(clubs.size).toBeGreaterThan(10);
  });

  it('reads a match once per replica, newest first, and bots never hit the database', async () => {
    db.rows = [
      { user_id: HUMAN, favorite_club: 'Invented United', is_guest: false, place: 1, other_place: 2 },
      { user_id: HUMAN, favorite_club: 'Invented United', is_guest: false, place: 2, other_place: 1 },
      { user_id: HUMAN, favorite_club: 'Invented United', is_guest: false, place: 1, other_place: 2 },
    ];
    const seats = [{ user_id: HUMAN, is_ai: false }, { user_id: BOT, is_ai: true }];
    const first = await seatCards('m1', seats);
    expect(first.get(HUMAN)).toEqual({ form: ['W', 'L', 'W'], clubId: 'invented-united', country: null });
    expect(first.get(BOT)).toEqual(botSeatCard(BOT, 'm1'));
    await seatCards('m1', seats);
    await seatCards('m1', seats);
    expect(db.calls).toBe(1);
  });

  it('shows a guest no club, and a player with no history an empty form', async () => {
    db.rows = [{ user_id: HUMAN, favorite_club: 'Invented United', is_guest: true, place: null, other_place: null }];
    expect((await seatCards('m2', [{ user_id: HUMAN }])).get(HUMAN)).toEqual({ form: [], clubId: null, country: null });
  });

  it('a failed read shows nothing and is tried again', async () => {
    db.fail = true;
    expect((await seatCards('m3', [{ user_id: HUMAN }])).get(HUMAN)).toEqual({ form: [], clubId: null, country: null });
    db.fail = false;
    db.rows = [{ user_id: HUMAN, favorite_club: null, is_guest: false, place: 2, other_place: 1 }];
    expect((await seatCards('m3', [{ user_id: HUMAN }])).get(HUMAN)).toEqual({ form: ['L'], clubId: null, country: null });
    expect(db.calls).toBe(2);
  });

  it('never holds a snapshot on a slow read: the human seat is left out until its card is in, a bot is always there', async () => {
    let open!: () => void;
    db.gate = new Promise<void>((resolve) => { open = resolve; });
    db.rows = [{ user_id: HUMAN, favorite_club: null, is_guest: false, place: 1, other_place: 2 }];
    const seats = [{ user_id: HUMAN, is_ai: false }, { user_id: BOT, is_ai: true }];
    const early = await seatCards('m4', seats, 20);
    expect(early.has(HUMAN)).toBe(false);
    expect(early.get(BOT)).toEqual(botSeatCard(BOT, 'm4'));
    open();
    const later = await seatCards('m4', seats, 20);
    expect(later.get(HUMAN)).toEqual({ form: ['W'], clubId: null, country: null });
    expect(db.calls).toBe(1);
  });
});
