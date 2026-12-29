import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ rows: [] as unknown[], fail: false }));
vi.mock('../../src/db/index.js', () => ({ sql: async () => { if (db.fail) throw new Error('down'); return db.rows; } }));
const rank = vi.hoisted(() => ({ table: null as null | { game_key: string; seats: { userId: string; kind?: string }[] }, live: true, unreadable: false }));
vi.mock('../../src/modules/rank/rank.repo.js', () => ({ rankRepo: { pinnedTable: async () => rank.table, gridContest: async (id: string) => `series-of-${id}`, tableIsLive: async () => { if (rank.unreadable) throw new Error('down'); return rank.live; } } }));

const { matchEmotesRealtimeService: service } = await import('../../src/realtime/services/match-emotes-realtime.service.js');
const { boughtEmotes, boughtEmotesOrNone, firstTimeSaid } = await import('../../src/modules/emotes/emotes.service.js');
const { ownedAuctionEmotes, emotesOf } = await import('../../src/modules/auction/v2/auction2.emotes.js');

const bought = (userId: string, emotes: unknown, auction: unknown = null) => ({ user_id: userId, emotes, auction_emotes: auction });
let match = 0;
function setup(userId = 'me') {
  const sent: Array<{ to: string; event: string; payload: any }> = [];
  const io = { to: (to: string) => ({ emit: (event: string, payload: unknown) => sent.push({ to, event, payload }) }) } as any;
  const socket = { data: { user: { id: userId } }, emit: (event: string, payload: unknown) => sent.push({ to: 'self', event, payload }) } as any;
  return { io, socket, sent, asked: { source: 'room' as const, matchId: `match-${match}` } };
}

beforeEach(() => {
  match += 1;
  service.forget();
  db.fail = false;
  db.rows = [bought('me', ['yawn', 'robbed', 'not-a-thing'])];
  rank.live = true;
  rank.unreadable = false;
  rank.table = { game_key: 'zone_match', seats: [{ userId: 'me' }, { userId: 'rival' }] };
  vi.useFakeTimers();
  vi.setSystemTime(1_800_000_000_000 + match * 60_000);
});

describe('match emotes', () => {
  it('gives the two free words and what a player has bought, and nothing to a stranger or outside a ranked match', async () => {
    const { socket, sent, asked } = setup();
    await service.handleGet(socket, asked);
    expect(sent.at(-1)).toEqual({ to: 'self', event: 'match:emotes', payload: { ...asked, owned: ['great_save', 'too_slow', 'robbed', 'yawn'] } });
    const stranger = setup('stranger');
    db.rows = [bought('stranger', ['yawn'])];
    await service.handleGet(stranger.socket, asked);
    expect(stranger.sent.at(-1)!.payload.owned).toEqual([]);
    rank.table = null;
    service.forget();
    await service.handleGet(socket, asked);
    expect(sent.at(-1)!.payload.owned).toEqual([]);
  });

  it('goes to nobody once the match is long over', async () => {
    const { io, socket, sent, asked } = setup();
    rank.live = false;
    await service.handleSend(io, socket, { ...asked, kind: 'robbed' });
    expect(sent).toEqual([]);
    vi.setSystemTime(Date.now() + 2_000);
    rank.unreadable = true;
    await service.handleSend(io, socket, { ...asked, kind: 'yawn' });
    expect(sent).toEqual([]);
  });

  it('shows an emote to both players, one every two seconds, and a line only once in a match', async () => {
    const { io, socket, sent, asked } = setup();
    await service.handleSend(io, socket, { ...asked, kind: 'robbed' });
    expect(sent.map((entry) => entry.to)).toEqual(['user:me', 'user:rival']);
    expect(sent[1]).toMatchObject({ event: 'match:emote', payload: { ...asked, userId: 'me', kind: 'robbed' } });
    await service.handleSend(io, socket, { ...asked, kind: 'yawn' });
    expect(sent).toHaveLength(2);
    vi.setSystemTime(Date.now() + 2_000);
    await service.handleSend(io, socket, { ...asked, kind: 'robbed' });
    expect(sent).toHaveLength(2);
    for (let i = 0; i < 2; i += 1) {
      vi.setSystemTime(Date.now() + 2_000);
      await service.handleSend(io, socket, { ...asked, kind: 'yawn' });
    }
    expect(sent).toHaveLength(6);
  });

  it('has two free words in each game, for that game only, as often as he likes', async () => {
    db.rows = [];
    const { io, socket, sent, asked } = setup();
    for (let i = 0; i < 2; i += 1) {
      await service.handleSend(io, socket, { ...asked, kind: 'great_save' });
      vi.setSystemTime(Date.now() + 2_000);
    }
    expect(sent).toHaveLength(4);
    await service.handleSend(io, socket, { ...asked, kind: 'my_square' });
    expect(sent).toHaveLength(4);
    rank.table = { game_key: 'football_grid', seats: [{ userId: 'me' }, { userId: 'rival' }] };
    service.forget();
    await service.handleGet(socket, { ...asked, source: 'grid' });
    expect(sent.at(-1)!.payload.owned).toEqual(['my_square', 'so_close']);
  });

  it('tells a player opening a match about a pack bought a moment ago', async () => {
    db.rows = [];
    const { socket, sent, asked } = setup();
    await service.handleGet(socket, asked);
    db.rows = [bought('me', ['yawn'])];
    vi.setSystemTime(Date.now() + 6_000);
    await service.handleGet(socket, asked);
    expect(sent.at(-1)!.payload.owned).toContain('yawn');
  });

  it('counts a Tic Tac Toe series as one match', async () => {
    rank.table = { game_key: 'football_grid', seats: [{ userId: 'me' }, { userId: 'rival' }] };
    const { io, socket, sent, asked } = setup();
    expect(firstTimeSaid(`series-of-${asked.matchId}`, 'me', 'robbed')).toBe(true);
    await service.handleSend(io, socket, { ...asked, source: 'grid', kind: 'robbed' });
    expect(sent).toHaveLength(0);
  });

  it('drops one that was not bought, from someone not in the match, or in a game without emotes', async () => {
    const { io, socket, sent, asked } = setup();
    await service.handleSend(io, socket, { ...asked, kind: 'violin' });
    const stranger = setup('stranger');
    db.rows = [bought('stranger', ['yawn'])];
    await service.handleSend(stranger.io, stranger.socket, { ...asked, kind: 'yawn' });
    db.rows = [bought('me', ['yawn'])];
    rank.table = { game_key: 'draft', seats: [{ userId: 'me' }] };
    service.forget();
    await service.handleSend(io, socket, { ...asked, kind: 'yawn' });
    expect([...sent, ...stranger.sent]).toEqual([]);
  });

  it('never fails a match when the database does', async () => {
    const { io, socket, sent, asked } = setup();
    db.fail = true;
    await service.handleGet(socket, asked);
    await service.handleSend(io, socket, { ...asked, kind: 'yawn' });
    // The free words are his whatever happens.
    expect(sent.map((entry) => entry.payload.owned)).toEqual([['great_save', 'too_slow']]);
    await service.handleSend(io, socket, { ...asked, kind: 'too_slow' });
    expect(sent.at(-1)).toMatchObject({ event: 'match:emote', payload: { kind: 'too_slow' } });
    expect(await boughtEmotesOrNone(['me'])).toEqual(new Map());
    await expect(boughtEmotes(['me'])).rejects.toThrow('down');
  });
});

describe('the Auction', () => {
  it('has five for everybody and unlocks the rest from what was bought', async () => {
    db.rows = [bought('me', ['yawn']), bought('me', null, ['steal']), bought('you', 'broken')];
    const owned = await ownedAuctionEmotes(['me', 'you']);
    expect(emotesOf({ emotes: owned.get('me') })).toEqual(['applause', 'laugh', 'shock', 'overpaid', 'steal', 'yawn']);
    expect(emotesOf({ emotes: owned.get('you') })).toEqual(['applause', 'laugh', 'shock', 'overpaid', 'steal']);
  });
});
