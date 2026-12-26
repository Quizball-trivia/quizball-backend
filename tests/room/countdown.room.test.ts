import { describe, expect, it } from 'vitest';
import { onlineGame } from '../../src/modules/online/online.registry.js';
import { coinsFor, RANKED_GAMES } from '../../src/modules/rank/rank.games.js';
import { COUNTDOWN_ONLINE_VERSION, countdownOnlineEngine as online } from '../../src/modules/room/games/countdown/countdown.bot.js';
import { answerNamed, INTRO_MS, LIST_MS, REVEAL_MS, type CountdownContent, type CountdownState, type CountdownView } from '../../src/modules/room/games/countdown/countdown.engine.js';
import { countdownRoomEngine as engine } from '../../src/modules/room/games/countdown/countdown.room.js';
import { LOBBY_ROOM_GAMES, roomGameSeats } from '../../src/modules/room/room.types.js';

// Invented names only (the repo is public).
const WORDS = ['Alarcon', 'Bertolini', 'Castevet', 'Dragomir', 'Estevanez', 'Fiorentz', 'Gandolfsen', 'Hartmuth', 'Iversholt', 'Jankowitz', 'Kovarnic', 'Lundqvarn'];
const question = (id: string, difficulty: string, size = 10) => ({
  item_id: id, difficulty,
  payload: {
    type: 'countdown_list', prompt: { en: `List ${id}`, ka: `სია ${id}` },
    answer_groups: WORDS.slice(0, size).map((w, i) => ({ id: `g${i}`, display: { en: `Van ${w}`, ka: `ვან ${w}` }, accepted_answers: [`Van ${w}`] })),
  },
});
const pool = [question('e', 'easy'), question('m-short', 'medium', 5), question('m', 'medium'), question('h', 'hard', 12)];
const deal = async (items = pool) => engine.deal(async () => items, null, 2);
const content = async (): Promise<CountdownContent> => engine.parseContent((await deal())!.content)!;
const T = 5_000_000;
const open = (c: CountdownContent) => engine.tick(engine.start(2, c, T), c, T + INTRO_MS);
const name = (s: CountdownState, c: CountdownContent, seat: number, text: string, at = T + INTRO_MS + 1_000) => engine.apply(s, c, seat, { type: 'name', list: s.list, n: 0, text }, at);

describe('Countdown duel', () => {
  it('is a two-seat friend room and an online game; one list of each difficulty, a raceable one first', async () => {
    expect(LOBBY_ROOM_GAMES).toContain('countdown');
    expect(roomGameSeats('countdown', 8)).toBe(2);
    expect(onlineGame('countdown')?.engine.version).toBe(COUNTDOWN_ONLINE_VERSION);
    expect((await deal())!.itemIds).toEqual(['e', 'm', 'h']);
    expect(await deal(pool.filter((p) => p.difficulty !== 'hard'))).toBeNull();
    expect(await deal([{ item_id: 'x', difficulty: 'easy', payload: { broken: true } }])).toBeNull();
  });

  it('whoever names an answer first takes it, in any language; a refusal says why and stores nothing', async () => {
    const c = await content();
    const s = open(c);
    const one = name(s, c, 0, 'alarcon').state;
    expect(engine.standings(one).map((r) => r.points)).toEqual([1, 0]);
    expect(name(one, c, 1, 'Van Alarcon').error).toBe('already_taken');
    expect(name(one, c, 0, 'Van Alarcon').error).toBe('already_yours');
    expect(name(one, c, 1, 'ვან Bertolini').error).toBeUndefined();
    const wrong = name(one, c, 1, 'Zzyzzyx');
    expect(wrong).toEqual({ state: one, error: 'not_on_list' });
    // A particle of a name is not a name, however few answers carry it.
    expect(answerNamed({ ...c.lists[0], answers: [c.lists[0].answers[0]] }, 'van')).toBeNull();
    expect(engine.apply(one, c, 0, { type: 'name', list: 1, n: 0, text: 'bertolini' }, T + INTRO_MS).error).toBe('stale_list');
    expect(name(one, c, 0, 'bertolini', T + INTRO_MS + LIST_MS).error).toBe('not_open');
  });

  it('a name that is on no list is kept for the refused answers; one already taken is not', async () => {
    const c = await content();
    const s = name(open(c), c, 0, 'alarcon').state;
    const said = (text: string) => engine.refusedGaps!(s, c, { type: 'name', list: 0, n: 0, text }, name(s, c, 1, text).error!);
    expect(said('Zzyzzyx')).toMatchObject([{ game: 'countdown', boardKey: c.lists[0].id, verdict: 'miss', text: 'Zzyzzyx' }]);
    expect(said('alarcon')).toEqual([]);
  });

  it('shows how many answers there are and who took which, never one nobody named until the list closes', async () => {
    const c = await content();
    const s = name(open(c), c, 1, 'castevet').state;
    const view = engine.view(s, c, 0, 'ka') as CountdownView;
    expect(view).toMatchObject({ phase: 'list', current: { prompt: 'სია e', answers: 10 }, claims: [{ seat: 1, name: 'ვან Castevet' }], missed: null });
    expect(JSON.stringify(view)).not.toMatch(/Alarcon|accepted/);
    const closed = engine.tick(s, c, s.deadline);
    expect((engine.view(closed, c, 0, 'en') as CountdownView).missed).toHaveLength(9);
  });

  it('a cleared list closes early; three lists decide it; equal scores share first', async () => {
    const c = await content();
    let s = open(c);
    for (const w of WORDS.slice(0, 10)) s = name(s, c, 0, w).state;
    expect((engine.view(s, c, 1, 'en') as { review?: unknown }).review).toBeUndefined();
    s = engine.tick(s, c, T + INTRO_MS + 2_000);
    expect(s.phase).toBe('reveal');
    while (!engine.terminal(s)) {
      s = engine.tick(s, c, s.deadline);
      if (s.phase === 'list' && s.list === 1) for (const w of WORDS.slice(0, 10)) s = engine.apply(s, c, 1, { type: 'name', list: 1, n: 0, text: w }, s.deadline - 1_000).state;
    }
    expect(engine.terminal(s)).toBe('completed');
    expect(engine.standings(s).map((r) => [r.points, r.place])).toEqual([[10, 1], [10, 1]]);
    const review = (engine.view(s, c, 0, 'en') as { review: Array<{ claims: Array<{ seat: number }>; missed: string[] }> }).review;
    expect(review).toHaveLength(3);
    expect(review[0].claims.filter((x) => x.seat === 0)).toHaveLength(10);
    expect(review[0].missed).toEqual([]);
    expect(review[2].claims).toEqual([]);
  });

  it('an outage reopens the list; a walk-out gives the match to the one who stayed, online at once even if away', async () => {
    const c = await content();
    const s = open(c);
    expect(engine.tick(s, c, s.deadline + 60_000)).toMatchObject({ phase: 'list', deadline: s.deadline + 60_000 + LIST_MS });
    expect(engine.seatsChanged(s, [{ seat: 0, change: 'leave' }], T).phase).toBe('over');
    const away = engine.seatsChanged(s, [{ seat: 1, change: 'away' }], T);
    expect(engine.seatsChanged(away, [{ seat: 0, change: 'leave' }], T).phase).toBe('list');
    const ctx = { locales: ['en', 'en'] as never, russianVersion: null, bots: [false, false] };
    const o = online.seatsChanged(online.tick(online.start(2, c, T, ctx), c, T + INTRO_MS), [{ seat: 1, change: 'away' }], T);
    expect(online.terminal(online.seatsChanged(o, [{ seat: 0, change: 'leave' }], T))).toBe('completed');
  });

  it('a walk-out during the second list leaves one list played: too short to pay', async () => {
    const c = await content();
    let s = online.tick(online.start(2, c, T, { locales: ['en', 'en'], russianVersion: null, bots: [false, false] }), c, T + INTRO_MS);
    s = online.apply(s, c, 1, { type: 'name', list: 0, n: 0, text: 'Alarcon' }, T + INTRO_MS + 1_000).state;
    while (s.game.list < 1) s = online.tick(s, c, s.deadline);
    s = online.seatsChanged(s, [{ seat: 0, change: 'leave' }], s.deadline - 40_000);
    expect(online.terminal(s)).toBe('completed');
    expect(online.unitsPlayed!(s)).toBe(1);
    expect(online.participation!(s)[1]).toEqual({ attempted: 1, total: 1, scored: true });
    expect((online.view(s, c, 1, 'en') as { results: number[][] }).results).toEqual([[0, 1]]);
  });

  it('computer seats play whole matches within the rules, the stronger one ahead, and no view shows a plan', async () => {
    const c = await content();
    const played: number[] = [];
    let strong = 0;
    for (let seed = 0; seed < 120; seed += 1) {
      let s = online.start(2, c, T + seed * 977, { locales: ['en', 'en'], russianVersion: null, bots: [true, true], botSkill: [0.8, 0.3] });
      for (let step = 0; step < 400 && !online.terminal(s); step += 1) s = online.tick(s, c, s.deadline);
      expect(online.terminal(s)).toBe('completed');
      expect(online.unitsPlayed!(s)).toBe(3);
      expect(JSON.stringify(online.view(s, c, 0, 'en'))).not.toMatch(/"bots"|"plans"|"order"|"skill"/);
      const [a, b] = online.standings(s);
      played.push(a.points + b.points);
      strong += Number(a.points > b.points);
    }
    expect(strong).toBeGreaterThan(75);
    expect(Math.min(...played)).toBeGreaterThan(3);
  });

  it('a person cannot send a computer seat\'s move, and a walk-out pays from the second list on', () => {
    expect(engine.commandSchema.safeParse({ type: 'name', list: 0, n: 0, text: 'a', order: [1] }).success).toBe(false);
    const side = { admittedAs: 'user', result: 'win' as const, forfeit: false, points: 4, turns: { attempted: 2, total: 2 }, scored: true };
    expect(coinsFor(RANKED_GAMES.countdown, side, { byForfeit: true, playedMs: 90_000, units: 1, repeatFactor: 1 }).rule).not.toBe('paid');
    expect(coinsFor(RANKED_GAMES.countdown, side, { byForfeit: true, playedMs: 90_000, units: 2, repeatFactor: 1 }).rule).toBe('paid');
    expect(REVEAL_MS).toBeGreaterThan(0);
  });
});
