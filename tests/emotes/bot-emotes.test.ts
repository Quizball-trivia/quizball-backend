import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ onSale: true, fail: false, hang: false, items: true, cash: true }));
vi.mock('../../src/db/index.js', () => ({ sql: async () => { if (db.hang) await new Promise(() => {}); if (db.fail) throw new Error('down'); return [{ on: db.onSale }]; } }));
vi.mock('../../src/modules/store/game-items.js', async (original) => ({ ...(await original<object>()), isSeason3ItemsEnabled: () => db.items }));
vi.mock('../../src/modules/store/stripe-mode.js', async (original) => ({ ...(await original<object>()), checkoutConfigured: () => db.cash }));
const owned = vi.hoisted(() => ({ asked: [] as string[][], wait: null as null | (() => Promise<void>) }));
vi.mock('../../src/modules/moments/moments.repo.js', () => ({ momentsRepo: { owned: async (ids: string[]) => { owned.asked.push(ids); await owned.wait?.(); return []; }, picks: async () => [] } }));
/** One Redis for all the servers, as far as the claims use it. */
const shared = vi.hoisted(() => ({ keys: new Map<string, number>(), sets: new Map<string, Set<string>>(), open: true }));
vi.mock('../../src/realtime/redis.js', async (original) => ({
  ...(await original<object>()),
  getRedisClient: () => ({
    get isOpen() { return shared.open; },
    set: async (key: string, _: string, o: { PX?: number; EX?: number; NX?: boolean }) => {
      if (o.NX && (shared.keys.get(key) ?? 0) > Date.now()) return null;
      shared.keys.set(key, Date.now() + (o.PX ?? (o.EX ?? 0) * 1_000));
      return 'OK';
    },
    /** The claim's script, by hand: the real one is run against Redis in bot-emotes.redis.integration.test.ts. */
    eval: async (_: string, { keys, arguments: args }: { keys: string[]; arguments: string[] }) => {
      const now = Date.now();
      const held = (key: string) => (shared.keys.get(key) ?? 0) > now;
      const [once, waitAllowed, apartMs, most, keep, ...words] = args;
      if (once === '1' && held(keys[2])) return null;
      if ((shared.keys.get(keys[0]) ?? 0) - now > Number(waitAllowed)) return null;
      const said = shared.sets.get(keys[1]) ?? new Set<string>();
      if (Number(most) > 0 && said.size >= Number(most)) return null;
      for (let i = 3; i < keys.length; i += 1) {
        const [kind, seconds] = [words[(i - 3) * 2], Number(words[(i - 3) * 2 + 1])];
        if ((Number(most) > 0 && said.has(kind)) || (seconds > 0 && held(keys[i]))) continue;
        if (Number(most) > 0) shared.sets.set(keys[1], said.add(kind));
        if (seconds > 0) shared.keys.set(keys[i], now + seconds * 1_000);
        shared.keys.set(keys[0], now + Number(apartMs));
        if (once === '1') shared.keys.set(keys[2], now + Number(keep) * 1_000);
        return kind;
      }
      return null;
    },
  }),
}));
const rank = vi.hoisted(() => ({ table: null as null | { game_key: string; seats: { userId: string; kind: string }[] }, live: true, overFor: null as number | null, asked: 0 }));
vi.mock('../../src/modules/rank/rank.repo.js', () => ({ rankRepo: { pinnedTable: async () => { rank.asked += 1; return rank.table; }, gridContest: async () => 'series-1', tableIsLive: async (_: string, __: string, afterSeconds = 60) => rank.live && (rank.overFor === null || rank.overFor < afterSeconds) } }));

const { config } = await import('../../src/core/config.js');
const { dealLoadouts } = await import('../../src/modules/room/games/zone-match/zone-match.loadouts.js');
const { claimBotMoment, claimBotWord, botEmoteFor, botEmoteInternals, botMoments, botToxicOf, toxicOnSale } = await import('../../src/modules/emotes/bot-emotes.js');
const { matchEmotesRealtimeService: service } = await import('../../src/realtime/services/match-emotes-realtime.service.js');
const { momentsService } = await import('../../src/modules/moments/moments.service.js');
const { emoteMoments } = await import('../../src/modules/room/games/zone-match/zone-match.bot.js');
const { gridBotEvent } = await import('../../src/realtime/services/football-grid-realtime.service.js');
const { AUCTION_MOMENTS, DARK_ART_GOALS } = await import('../../src/modules/moments/moments.constants.js');
const { EMOTES, EMOTE_FACES } = await import('../../src/modules/emotes/emotes.constants.js');

const ids = Array.from({ length: 2_000 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
const packBot = ids.find((id) => botToxicOf(id, true).celebration && botToxicOf(id, true).chatty > 0.9)!;
const plainBot = ids.find((id) => botToxicOf(id, true).emotes.length === 0)!;

beforeEach(() => {
  botEmoteInternals.forget();
  service.forget();
  db.onSale = true;
  db.fail = false;
  db.hang = false;
  db.items = true;
  db.cash = true;
  config.REAL_MONEY_ENABLED = true;
  owned.asked = [];
  owned.wait = null;
  rank.live = true;
  rank.overFor = null;
  rank.asked = 0;
  shared.keys.clear();
  shared.sets.clear();
  shared.open = true;
  vi.useFakeTimers();
  vi.setSystemTime(1_800_000_000_000);
});

describe('which computer players have the Toxic Cards', () => {
  it('gives a third of them the pack, a quarter some emotes and the rest nothing, each always the same', () => {
    const all = ids.map((id) => botToxicOf(id, true));
    const pack = all.filter((bot) => bot.celebration).length / ids.length;
    const some = all.filter((bot) => !bot.celebration && bot.emotes.length > 0).length / ids.length;
    expect(pack).toBeGreaterThan(0.28);
    expect(pack).toBeLessThan(0.38);
    expect(some).toBeGreaterThan(0.2);
    expect(some).toBeLessThan(0.3);
    expect(new Set(all.map((bot) => bot.celebration)).size).toBe(DARK_ART_GOALS.length + 1);
    expect(botToxicOf(packBot, true)).toEqual(botToxicOf(packBot, true));
  });

  it('gives nobody anything the Store does not sell', async () => {
    expect(ids.some((id) => botToxicOf(id, false).emotes.length > 0 || botToxicOf(id, false).celebration)).toBe(false);
    db.onSale = false;
    expect(await toxicOnSale()).toBe(false);
    expect((await momentsService.forSeats([{ userId: packBot, bot: true }], ['gridWon'])).size).toBe(0);
  });

  it('takes a failed read as not on sale, and asks again soon', async () => {
    db.fail = true;
    expect(await toxicOnSale()).toBe(false);
    db.fail = false;
    vi.setSystemTime(Date.now() + 16_000);
    // (Nobody waits for that read: it counts from the next question on.)
    await toxicOnSale();
    await vi.advanceTimersByTimeAsync(1);
    expect(await toxicOnSale()).toBe(true);
  });

  it('does not keep an old yes when the Store cannot be read, nor wait for it', async () => {
    expect(await toxicOnSale()).toBe(true);
    db.hang = true;
    vi.setSystemTime(Date.now() + 61_000);
    expect(await toxicOnSale()).toBe(true);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(await toxicOnSale()).toBe(false);
    vi.setSystemTime(Date.now() + 16_000);
    expect(await toxicOnSale()).toBe(false);
  });

  it('is not on sale while the Store takes no money', async () => {
    db.cash = false;
    expect(await toxicOnSale()).toBe(false);
    db.cash = true;
    config.REAL_MONEY_ENABLED = false;
    expect(await toxicOnSale()).toBe(false);
  });

  it('looks nobody up for a made-up computer player, and gives it none of it', async () => {
    const dealt = await dealLoadouts({ maxVersion: 9, players: [{ userId: 'guest', isGuest: true, isBot: false }, { userId: packBot, isGuest: false, isBot: true }] } as never, 1);
    expect(owned.asked).toEqual([]);
    expect(dealt![1].moments).toBeUndefined();
    expect(DARK_ART_GOALS as readonly string[]).not.toContain(dealt![1].celebration);
  });

  it('leaves the pack out when it goes off sale while the other seat is read', async () => {
    expect(await toxicOnSale()).toBe(true);
    vi.setSystemTime(Date.now() + 61_000);
    db.fail = true;
    owned.wait = async () => { await new Promise((resolve) => { setTimeout(resolve, 50); }); };
    const seats = momentsService.forSeats([{ userId: ids[0]! }, { userId: packBot, bot: true }], ['gridWon']);
    await vi.advanceTimersByTimeAsync(60);
    expect((await seats).size).toBe(0);
  });

  it('takes an answer from long ago for no answer', async () => {
    expect(await toxicOnSale()).toBe(true);
    db.hang = true;
    vi.setSystemTime(Date.now() + 61 * 60_000);
    expect(await toxicOnSale()).toBe(false);
  });

  it('is not on sale with the items switched off, and never holds up a match', async () => {
    db.items = false;
    expect(await toxicOnSale()).toBe(false);
    db.items = true;
    db.hang = true;
    const seats = momentsService.forSeats([{ userId: packBot, bot: true }], ['gridWon']);
    await vi.advanceTimersByTimeAsync(1_100);
    expect((await seats).size).toBe(0);
  });

  it('plays the pack at every moment that has one', async () => {
    const seats = await momentsService.forSeats([{ userId: packBot, bot: true }, { userId: plainBot, bot: true }], ['gridSquare', 'gridMiss', 'gridWon']);
    expect(seats.get(packBot)).toEqual({ gridSquare: ['stamp', 'undernose'], gridWon: [...DARK_ART_GOALS] });
    expect(seats.has(plainBot)).toBe(false);
    expect(botMoments(botToxicOf(packBot, true), AUCTION_MOMENTS)).toEqual({ auctionWon: ['stamp', 'undernose'], auctionGoal: [...DARK_ART_GOALS], auctionTitle: [...DARK_ART_GOALS] });
    expect(botMoments(botToxicOf(packBot, true), ['gridMiss'])).toBeNull();
  });
});

describe('what a computer player says', () => {
  const say = (botUserId: string, event: Parameters<typeof botEmoteFor>[0]['event'], random = () => 0) =>
    botEmoteFor({ event, game: 'zone_match', toxic: botToxicOf(botUserId, true), random })?.kinds ?? null;

  it('chooses only from what it has: the free words without the pack', () => {
    expect(say(packBot, 'scored')?.[0]).toBe('fetch_ball');
    expect(say(plainBot, 'scored')).toBeNull();
    expect(say(plainBot, 'penaltySaved')).toEqual(['great_save']);
    // Tic Tac Toe's word is not said in Quiz Match.
    expect(say(plainBot, 'squareTaken')).toBeNull();
  });

  it('speaks up about nearly every goal of its own, and seldom while it waits', () => {
    const times = (event: 'scored' | 'rivalThinking') => Array.from({ length: 1_000 }, (_, i) => say(packBot, event, () => (i * 0.618) % 1)).filter(Boolean).length;
    expect(times('scored')).toBeGreaterThan(800);
    expect(times('rivalThinking')).toBeGreaterThan(80);
    expect(times('rivalThinking')).toBeLessThan(150);
  });

  it('waits until the ball has landed before a word about it', () => {
    const delay = (event: 'squareTaken' | 'start') => botEmoteFor({ event, game: 'football_grid', toxic: botToxicOf(packBot, true), random: () => 0 })!.delayMs;
    expect(delay('squareTaken')).toBeGreaterThan(2_300);
    expect(delay('start')).toBeLessThan(1_000);
  });
});

describe('what it is let say, on whichever server', () => {
  it('leaves time between two, says nothing twice and stops after eight in a match', async () => {
    const kinds = ['clown', 'yawn', 'violin', 'popcorn', 'fake_tears', 'google', 'lucky', 'too_easy', 'guessing', 'fetch_ball'];
    const both = await Promise.all([claimBotWord('m', 'bot', kinds), claimBotWord('m', 'bot', kinds)]);
    expect(both.filter(Boolean)).toEqual(['clown']);
    const said: string[] = [];
    for (let i = 0; i < 11; i += 1) {
      vi.setSystemTime(Date.now() + 15_000);
      const word = await claimBotWord('m', 'bot', kinds);
      if (word) said.push(word);
    }
    expect(said).toEqual(kinds.slice(1, 8));
  });

  it('says something about the result once, however lately it has spoken and however often the result arrives', async () => {
    expect(await claimBotWord('m', 'bot', ['clown'], { once: 'start' })).toBe('clown');
    vi.setSystemTime(Date.now() + 15_000);
    expect(await claimBotWord('m', 'bot', ['yawn'], { once: 'start' })).toBeNull();
    expect(await claimBotWord('m', 'bot', ['yawn'])).toBe('yawn');
    // (Not on top of the last word, though: a person cannot either.)
    expect(await claimBotWord('n', 'bot', ['clown'])).toBe('clown');
    expect(await claimBotWord('n', 'bot', ['free_points'], { once: 'result' })).toBeNull();
    // (Turned away, it is not used up: delivered again, it is said.)
    vi.setSystemTime(Date.now() + 2_500);
    expect(await claimBotWord('n', 'bot', ['free_points'], { once: 'result' })).toBe('free_points');
    vi.setSystemTime(Date.now() + 2_500);
    expect(await claimBotWord('m', 'bot', ['free_points'], { once: 'result' })).toBe('free_points');
    expect(await claimBotWord('m', 'bot', ['one_handed'], { once: 'result' })).toBeNull();
  });

  it('never goes past eight, not even with two claims at the same moment', async () => {
    for (const word of ['clown', 'yawn', 'violin', 'popcorn', 'lucky', 'too_easy', 'guessing']) {
      expect(await claimBotWord('m', 'bot', [word])).toBe(word);
      vi.setSystemTime(Date.now() + 15_000);
    }
    const both = await Promise.all([claimBotWord('m', 'bot', ['google']), claimBotWord('m', 'bot', ['fake_tears'])]);
    expect(both.filter(Boolean)).toHaveLength(1);
    // The result still has its word.
    vi.setSystemTime(Date.now() + 15_000);
    expect(await claimBotWord('m', 'bot', ['basketball'])).toBeNull();
    vi.setSystemTime(Date.now() + 15_000);
    expect(await claimBotWord('m', 'bot', ['free_points'], { once: 'result' })).toBe('free_points');
    expect(await claimBotWord('n', 'bot', ['clown'])).toBe('clown');
  });

  it('does not repeat at one table what another of them has just said, and says something else that fits', async () => {
    expect(await claimBotWord('t', 'one', ['basketball'], { table: true })).toBe('basketball');
    const [two, three] = await Promise.all(['two', 'three'].map((bot) => claimBotWord('t', bot, ['basketball', 'yawn', 'violin'], { table: true })));
    expect([two, three].sort()).toEqual(['violin', 'yawn']);
    expect(await claimBotWord('t', 'four', ['basketball'], { table: true })).toBeNull();
    // A face may come back; a line may not, however long the match.
    vi.setSystemTime(Date.now() + 7 * 60_000);
    expect(await claimBotWord('t', 'five', ['basketball', 'yawn'], { table: true })).toBe('yawn');
  });

  it('uses up nothing when it is turned away', async () => {
    const most = 1;
    expect(await claimBotWord('t', 'one', ['clown'], { table: true, most })).toBe('clown');
    vi.setSystemTime(Date.now() + 15_000);
    expect(await claimBotWord('t', 'one', ['no_defence'], { table: true, most })).toBeNull();
    expect(await claimBotWord('t', 'two', ['no_defence'], { table: true, most })).toBe('no_defence');
    // Nor is the time between two spent by a word that was taken.
    expect(await claimBotWord('t', 'three', ['no_defence'], { table: true })).toBeNull();
    expect(await claimBotWord('t', 'three', ['pub_team'], { table: true })).toBe('pub_team');
  });

  it('lets one of them call a free word at a sale, and not on top of what it has just said', async () => {
    const free = { free: 'lot-1', table: true };
    const both = await Promise.all(['one', 'two'].map((bot) => claimBotWord('t', bot, ['overpaid'], free)));
    expect(both.filter(Boolean)).toHaveLength(1);
    expect(await claimBotWord('t', 'three', ['clown'], { table: true })).toBe('clown');
    vi.setSystemTime(Date.now() + 1_000);
    expect(await claimBotWord('t', 'three', ['laugh'], { free: 'lot-1' })).toBeNull();
    // The next dear one is called again, however soon.
    vi.setSystemTime(Date.now() + 10_000);
    expect(await claimBotWord('t', 'three', ['overpaid'], free)).toBeNull();
    expect(await claimBotWord('t', 'three', ['overpaid'], { ...free, free: 'lot-2' })).toBe('overpaid');
  });

  it('gives a moment several servers wait for to one of them', async () => {
    expect((await Promise.all([claimBotMoment('t', 'league-1'), claimBotMoment('t', 'league-1')])).filter(Boolean)).toHaveLength(1);
    expect(await claimBotMoment('t', 'league-2')).toBe(true);
  });

  it('says nothing without Redis', async () => {
    shared.open = false;
    expect(await claimBotWord('m', 'bot', ['clown'])).toBeNull();
  });
});

describe('a computer player in a ranked match', () => {
  const setup = () => {
    const sent: Array<{ to: string; payload: any }> = [];
    return { sent, io: { to: (to: string) => ({ emit: (_: string, payload: unknown) => sent.push({ to, payload }) }) } as any };
  };

  it('shows it to the person a moment later, and to nobody outside a ranked match', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const { io, sent } = setup();
    rank.table = { game_key: 'zone_match', seats: [{ userId: 'me', kind: 'user' }, { userId: packBot, kind: 'bot' }] };
    await service.botSays(io, { source: 'room', matchId: 'm1' }, packBot, 'scored');
    expect(sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sent).toEqual([{ to: 'user:me', payload: expect.objectContaining({ userId: packBot, kind: 'fetch_ball', matchId: 'm1' }) }]);
    rank.table = null;
    await service.botSays(io, { source: 'room', matchId: 'm2' }, packBot, 'scored');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sent).toHaveLength(1);
    // (And it does not ask about that match again.)
    const asked = rank.asked;
    await service.botSays(io, { source: 'room', matchId: 'm2' }, packBot, 'scored');
    expect(rank.asked).toBe(asked);
    vi.restoreAllMocks();
  });

  it('does not show a word that is no longer true, and survives a screen that cannot be reached', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const { io, sent } = setup();
    rank.table = { game_key: 'zone_match', seats: [{ userId: 'me', kind: 'user' }, { userId: packBot, kind: 'bot' }] };
    await service.botSays(io, { source: 'room', matchId: 'm4' }, packBot, 'rivalThinking', async () => false);
    await service.botSays({ to: () => { throw new Error('gone'); } } as any, { source: 'room', matchId: 'm5' }, packBot, 'scored');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sent).toHaveLength(0);
    vi.restoreAllMocks();
  });

  it('has no word left about a match that is over by the time it would be shown, and one for the right board after', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const { io, sent } = setup();
    rank.table = { game_key: 'football_grid', seats: [{ userId: 'me', kind: 'user' }, { userId: packBot, kind: 'bot' }] };
    rank.live = false;
    await service.botSays(io, { source: 'grid', matchId: 'board-1' }, packBot, 'won');
    await vi.advanceTimersByTimeAsync(15_000);
    expect(sent).toHaveLength(0);
    rank.live = true;
    await service.botSays(io, { source: 'grid', matchId: 'board-2' }, packBot, 'won');
    await vi.advanceTimersByTimeAsync(15_000);
    expect(sent).toHaveLength(1);
    vi.restoreAllMocks();
  });

  it('does not remark on a square once the board is won, and still has its word about the result', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const { io, sent } = setup();
    rank.table = { game_key: 'football_grid', seats: [{ userId: 'me', kind: 'user' }, { userId: packBot, kind: 'bot' }] };
    rank.overFor = 2;
    await service.botSays(io, { source: 'grid', matchId: 'board-3' }, packBot, 'squareTaken');
    await vi.advanceTimersByTimeAsync(6_000);
    expect(sent).toHaveLength(0);
    await service.botSays(io, { source: 'grid', matchId: 'board-3' }, packBot, 'won');
    await vi.advanceTimersByTimeAsync(15_000);
    expect(sent).toHaveLength(1);
    rank.overFor = null;
    vi.restoreAllMocks();
  });

  it('drops a bought word when the pack goes off sale before it is shown', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const { io, sent } = setup();
    rank.table = { game_key: 'zone_match', seats: [{ userId: 'me', kind: 'user' }, { userId: packBot, kind: 'bot' }] };
    vi.setSystemTime(Date.now() + 1_000);
    await toxicOnSale();
    vi.setSystemTime(Date.now() + 61_000);
    db.onSale = false;
    // (Nobody waits for the next read: what was last known counts until it is in.)
    await service.botSays(io, { source: 'room', matchId: 'm7' }, packBot, 'won');
    await vi.advanceTimersByTimeAsync(15_000);
    expect(sent).toHaveLength(0);
    vi.restoreAllMocks();
  });

  it('answers a person in the match being played, not in one long over', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const { io, sent } = setup();
    rank.table = { game_key: 'zone_match', seats: [{ userId: 'me', kind: 'user' }, { userId: packBot, kind: 'bot' }] };
    const socket = { data: { user: { id: 'me' } } } as any;
    rank.live = false;
    await service.handleSend(io, socket, { source: 'room', matchId: 'm6', kind: 'great_save' });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sent.filter(({ payload }) => payload.userId === packBot)).toHaveLength(0);
    rank.live = true;
    await service.handleSend(io, socket, { source: 'room', matchId: 'm6', kind: 'too_slow' });
    await vi.advanceTimersByTimeAsync(5_000);
    const theirs = sent.filter(({ payload }) => payload.userId === packBot);
    expect(theirs).toEqual([{ to: 'user:me', payload: expect.objectContaining({ kind: 'clown' }) }]);
    // Nothing in the message tells the two apart.
    expect(Object.keys(theirs[0].payload)).toEqual(Object.keys(sent[0].payload));
    vi.restoreAllMocks();
  });

  it('never speaks for a person', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const { io, sent } = setup();
    rank.table = { game_key: 'zone_match', seats: [{ userId: 'me', kind: 'user' }, { userId: packBot, kind: 'user' }] };
    await service.botSays(io, { source: 'room', matchId: 'm3' }, packBot, 'scored');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sent).toHaveLength(0);
    vi.restoreAllMocks();
  });
});

describe('what a match gives it to talk about', () => {
  it('names a Tic Tac Toe turn from its side', () => {
    const turn = { phase: 'turn' } as const;
    expect(gridBotEvent(turn, 'bot', 'bot', 'correct')).toBe('squareTaken');
    expect(gridBotEvent(turn, 'bot', 'bot', 'wrong')).toBeNull();
    expect(gridBotEvent(turn, 'bot', 'me', 'timeout')).toBe('rivalMissed');
    // One board of a series is not the result.
    expect(gridBotEvent({ phase: 'terminal' }, 'bot', 'bot', 'correct')).toBeNull();
  });

  it('names a Quiz Match goal and a kick from its side', () => {
    const of = (match: object, opponentAnswered = false) => emoteMoments({ match, opponentAnswered } as Parameters<typeof emoteMoments>[0]);
    const base = { stage: 'play', battleStep: 'outcome', score: { player: 1, opponent: 0 }, mcq: null, shootout: null };
    expect(of({ ...base, outcome: { kind: 'goal', scorer: 'player' } })).toEqual([{ key: 'goal-1-0', event: 'scored' }]);
    const kicks = [{ shooter: 'opponent', result: 'saved' }, { shooter: 'player', result: 'goal' }];
    expect(of({ ...base, stage: 'shootout', outcome: null, shootout: { kicks } }).map((m) => m.event)).toEqual(['penaltiesStart', 'penaltyMissedByRival', 'scored']);
    expect(of({ ...base, stage: 'fulltime', outcome: null })).toEqual([{ key: 'end', event: 'won' }]);
    // The view hides that the rival has answered from `answers`: only opponentAnswered says so.
    const asked = { ...base, battleStep: 'mcq', outcome: null, mcq: { key: 4, answers: { player: 1, opponent: null } } };
    expect(of(asked)).toEqual([{ key: 'wait-4', event: 'rivalThinking' }]);
    expect(of(asked, true)).toEqual([]);
  });

});
