import { beforeEach, describe, expect, it, vi } from 'vitest';

const repo = vi.hoisted(() => ({ owned: vi.fn(), picks: vi.fn(), setPick: vi.fn() }));
vi.mock('../../src/modules/moments/moments.repo.js', () => ({ momentsRepo: repo }));
const testers = vi.hoisted(() => ({ ids: new Set<string>(), all: false }));
vi.mock('../../src/modules/moments/dark-arts-testers.js', () => ({
  get everyoneTests() { return testers.all; },
  isDarkArtsTester: (id: string) => testers.all || testers.ids.has(id),
}));

const { momentsService, momentPickBodySchema } = await import('../../src/modules/moments/moments.service.js');
const { MOMENTS, MOMENT_IDS, DARK_ART_GOALS, AUCTION_MOMENTS, GRID_MOMENTS, KICKOFF_MOMENTS } = await import('../../src/modules/moments/moments.constants.js');

const ME = '00000000-0000-4000-8000-000000000001';
const RIVAL = '00000000-0000-4000-8000-000000000002';
const noTable = Object.assign(new Error('relation does not exist'), { code: '42P01' });

beforeEach(() => {
  testers.ids.clear();
  testers.all = false;
  repo.owned.mockReset().mockResolvedValue([]);
  repo.picks.mockReset().mockResolvedValue([]);
  repo.setPick.mockReset().mockResolvedValue(undefined);
});

describe('celebrations per moment', () => {
  it('gives every moment to one game, and a goal celebration to a board won too', () => {
    expect([...KICKOFF_MOMENTS, ...AUCTION_MOMENTS, ...GRID_MOMENTS].sort()).toEqual([...MOMENT_IDS].sort());
    expect(MOMENTS.gridWon).toEqual(expect.arrayContaining([...DARK_ART_GOALS]));
  });

  it('plays everything owned for a moment until one is equipped, and only the moments of the game asked about', async () => {
    repo.owned.mockResolvedValue([{ user_id: ME, ids: ['moneyrain', 'hammertime', 'stamp', 'no-such-thing'] }]);
    expect(await momentsService.forSeats([{ userId: ME }, { userId: RIVAL }], AUCTION_MOMENTS)).toEqual(new Map([[ME, { auctionWon: ['moneyrain', 'hammertime'] }]]));
    repo.picks.mockResolvedValue([{ user_id: ME, moment: 'auctionWon', item_id: 'hammertime' }]);
    expect((await momentsService.forSeats([{ userId: ME }], AUCTION_MOMENTS)).get(ME)).toEqual({ auctionWon: ['hammertime'] });
  });

  it('forgets a pick that is no longer owned', async () => {
    repo.owned.mockResolvedValue([{ user_id: ME, ids: ['moneyrain'] }]);
    repo.picks.mockResolvedValue([{ user_id: ME, moment: 'auctionWon', item_id: 'hammertime' }]);
    expect((await momentsService.getSlots(ME)).find((s) => s.moment === 'auctionWon')).toEqual({ moment: 'auctionWon', owned: ['moneyrain'], pick: null });
  });

  it('gives guests and computer players none, and does not ask about them', async () => {
    expect(await momentsService.forSeats([{ userId: ME, guest: true }, { userId: RIVAL, bot: true }], GRID_MOMENTS)).toEqual(new Map());
    expect(repo.owned).not.toHaveBeenCalled();
  });

  it('never fails or holds up a match', async () => {
    repo.owned.mockRejectedValue(new Error('down'));
    expect(await momentsService.forSeats([{ userId: ME }], GRID_MOMENTS)).toEqual(new Map());
    vi.useFakeTimers();
    repo.owned.mockReturnValue(new Promise(() => {}));
    const answer = momentsService.forSeats([{ userId: ME }], GRID_MOMENTS);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await answer).toEqual(new Map());
    vi.useRealTimers();
  });

  it('equips only what is owned', async () => {
    repo.owned.mockResolvedValue([{ user_id: ME, ids: ['moneyrain'] }]);
    await expect(momentsService.setPick(ME, { moment: 'auctionWon', pick: 'hammertime' })).rejects.toMatchObject({ statusCode: 400 });
    expect(repo.setPick).not.toHaveBeenCalled();
    await momentsService.setPick(ME, { moment: 'auctionWon', pick: 'moneyrain' });
    expect(repo.setPick).toHaveBeenCalledWith(ME, 'auctionWon', 'moneyrain');
    expect(momentPickBodySchema.safeParse({ moment: 'halftime', pick: null }).success).toBe(false);
  });

  it('lets a tester try everything, also before the table exists', async () => {
    testers.ids.add(ME);
    expect((await momentsService.getSlots(ME)).every((slot) => slot.owned.length === MOMENTS[slot.moment].length)).toBe(true);
    repo.setPick.mockRejectedValue(noTable);
    const slots = await momentsService.setPick(ME, { moment: 'gridWon', pick: 'caught' });
    expect(slots.find((s) => s.moment === 'gridWon')!.pick).toBe('caught');
    // The rival is nobody's tester.
    expect((await momentsService.forSeats([{ userId: ME }, { userId: RIVAL }], GRID_MOMENTS)).has(RIVAL)).toBe(false);
    testers.ids.clear();
    await expect(momentsService.setPick(ME, { moment: 'gridWon', pick: null })).rejects.toBe(noTable);
  });

  it('on a developer machine includes guests and computer players', async () => {
    testers.all = true;
    const all = await momentsService.forSeats([{ userId: 'guest-1', guest: true }, { userId: 'bot-seat', bot: true }], KICKOFF_MOMENTS);
    expect(all.get('bot-seat')).toEqual({ kickoffSave: [...MOMENTS.kickoffSave], kickoffWon: [...MOMENTS.kickoffWon] });
    expect(repo.owned).not.toHaveBeenCalled();
  });
});
