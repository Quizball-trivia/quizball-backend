import { afterEach, describe, expect, it } from 'vitest';
import { installFootballerNames } from '../../src/modules/footballers/footballers.names.js';
import { roomEngineFor } from '../../src/modules/room/room.registry.js';
import { onlyBotsPlaying, TREBLE_ONLINE_VERSION, trebleBotPolicy, trebleOnlineEngine } from '../../src/modules/room/games/football-treble/football-treble.bot.js';
import { AWAY_DECIDE_MS, drawnCard, tableLang, toCard, TREBLE_QUESTIONS, TREBLE_SCOUTING, trebleRoomEngine, type TrebleContent, type TrebleOptions } from '../../src/modules/room/games/football-treble/football-treble.room.js';
import { botMove, rightChance } from '../../src/modules/room/games/football-treble/engine/board.bots.js';
import { act, canAct, indexPack, leave, type Action, type BoardPack, type Challenge } from '../../src/modules/room/games/football-treble/engine/board.rules.js';
import { NAMES } from '../footballers/names-fixture.js';

// Invented universe only: the repository is public.
const LEAGUES = ['ENG', 'ESP', 'ITA', 'GER', 'FRA', 'BRA', 'ARG', 'SAU', 'LEG'];
const card = (id: string, answer: number): Challenge => ({
  id, kind: 'choice', prompt: { en: `Invented question ${id}?` }, options: [0, 1, 2, 3].map((i) => ({ en: `Option ${id}-${i}` })), answer,
});
function pack(): BoardPack {
  return {
    leagues: LEAGUES.map((id) => ({ id, name: { en: `League ${id}` }, short: id })),
    players: LEAGUES.flatMap((league) => Array.from({ length: 6 }, (_, i) => ({ id: `${league}-${i}`, name: `Player ${league} ${i}`, club: `Club ${league}${i % 3}`, league, points: 3 + i * 2 }))),
    challenges: Array.from({ length: 60 }, (_, i) => card(`q${i}`, i % 4)),
    scouting: Array.from({ length: 24 }, (_, i) => card(`s${i}`, (i + 1) % 4)),
  };
}
/** How often people get each card right (invented rates): the computer seats' only view of how hard a card is. */
const oddsFor = (p: BoardPack) => Object.fromEntries([...p.challenges, ...p.scouting].map((c, i) => [c.id, [0.7, 0.54, 0.42][i % 3]]));
const content = (options: TrebleOptions = { length: 'normal', extras: false }, seed = 7): TrebleContent => {
  const p = pack();
  return { pack: p, lang: 'en', seed, options, odds: oddsFor(p) };
};

type Online = ReturnType<typeof trebleOnlineEngine.start>;

/** A whole online table: seat 0 is a person playing like a bot, the rest are computer seats. */
function playOnline(seats: number, seed: number, watch?: (state: Online, c: TrebleContent) => void) {
  const c = content({ length: 'quick', extras: false }, seed);
  const idx = indexPack(c.pack);
  let now = 1_000_000 + seed;
  let state = trebleOnlineEngine.start(seats, c, now, { locales: [], russianVersion: null, bots: Array.from({ length: seats }, (_, i) => i > 0), botSkill: Array.from({ length: seats }, (_, i) => (i > 0 ? 0.6 : null)) });
  let r = seed;
  const rand = () => { r = (r * 1664525 + 1013904223) >>> 0; return r / 4294967296; };
  for (let step = 0; step < 20_000 && !trebleOnlineEngine.terminal(state); step += 1) {
    watch?.(state, c);
    const g = state.game.game;
    if (canAct(g, 0)) {
      const move = botMove(g, idx, 0, 0.6, rand, 'smart');
      if (move) {
        now = Math.max(now, g.opensAt);
        const applied = trebleOnlineEngine.apply(state, c, 0, { ...move, window: g.window } as never, now);
        if (!applied.error) { state = applied.state; continue; }
      }
    }
    now = Math.max(now, state.deadline);
    const next = trebleOnlineEngine.tick(state, c, now);
    if (next === state) throw new Error(`stuck in ${g.phase.k}`);
    state = next;
  }
  return state;
}

describe('Football Treble room engine', () => {
  it('is registered: friend rooms version 1, the online table version 2', () => {
    expect(roomEngineFor('football_treble', 1)).toBe(trebleRoomEngine);
    expect(roomEngineFor('football_treble', TREBLE_ONLINE_VERSION)).toBe(trebleOnlineEngine);
  });

  it('reads its options and content strictly', () => {
    expect(trebleRoomEngine.parseOptions(null)).toEqual({ length: 'normal', extras: false });
    expect(trebleRoomEngine.parseOptions({ length: 'long', extras: true })).toEqual({ length: 'long', extras: true });
    expect(trebleRoomEngine.parseOptions({ length: 'forever', extras: true })).toBeUndefined();
    expect(trebleRoomEngine.parseContent(content())).not.toBeNull();
    const broken = content();
    broken.pack.players = broken.pack.players.filter((p) => p.league !== 'ARG');
    expect(trebleRoomEngine.parseContent(broken)).toBeNull();
  });

  it.each([2, 3, 4, 5, 6])('plays a whole %i-seat online table to a result with shared places only on ties', (seats) => {
    const state = playOnline(seats, 100 + seats);
    expect(trebleOnlineEngine.terminal(state)).toBe('completed');
    const standings = trebleOnlineEngine.standings(state);
    const g = state.game.game;
    // A real game: several rounds, footballers signed, trophies won.
    expect(g.round).toBeGreaterThan(3);
    expect(g.seats.some((s) => s.trophies > 0)).toBe(true);
    expect(g.seats.reduce((n, s) => n + s.owned.length, 0)).toBeGreaterThan(seats);
    expect(standings).toHaveLength(seats);
    expect(standings[0].place).toBe(1);
    // Every next seat is level with the one above it (same place) or below it (its own position).
    const level = (a: number, b: number) => (['left', 'trophies', 'points', 'money'] as const).every((k) => g.seats[a][k] === g.seats[b][k]);
    standings.slice(1).forEach((row, i) => expect(row.place).toBe(level(standings[i].seat, row.seat) ? standings[i].place : i + 2));
  });

  it('seats level on trophies, points and money share a place, and the next one is counted after them', () => {
    const state = playOnline(4, 104);
    const seats = state.game.game.seats;
    seats.forEach((s, i) => Object.assign(s, { left: false, trophies: 1, points: [20, 30, 20, 10][i], money: 50 }));
    expect(trebleOnlineEngine.standings(state).map((r) => [r.seat, r.place])).toEqual([[1, 1], [0, 2], [2, 2], [3, 4]]);
  });

  it('the same table plays the same way again', () => {
    expect(playOnline(4, 9)).toEqual(playOnline(4, 9));
  });

  it('no view shows an open question\'s answer, the decks, the RNG or anything about computer seats', () => {
    let checked = 0;
    playOnline(4, 21, (state, c) => {
      const g = state.game.game;
      const open = g.phase.k === 'challenge' || g.phase.k === 'scout' ? g.phase.card : null;
      for (let seat = 0; seat < 4; seat += 1) {
        const view = trebleOnlineEngine.view(state, c, seat, 'en') as { cards: Record<string, { solution?: unknown }> };
        const text = JSON.stringify(view);
        expect(text).not.toMatch(/"bots"|"plans"|"rng"|"skill"|"isBot"|"deck"|"scoutDeck"|"answers"|"accepted"|"odds"|"seed"|"persona"/);
        if (open) { expect(view.cards[open]?.solution).toBeUndefined(); checked += 1; }
      }
    });
    expect(checked).toBeGreaterThan(20);
  });

  it('knows which cards were drawn, and which question of the deal each one was', () => {
    const c = content({ length: 'quick', extras: false }, 33);
    const seen = new Set<string>();
    const g = playOnline(3, 33, (s) => { const p = s.game.game.phase; if (p.k === 'challenge' || p.k === 'scout') seen.add(p.card); }).game.game;
    expect(seen.size).toBeGreaterThan(3);
    const items = ['roster', ...c.pack.challenges.map((x) => x.id), ...c.pack.scouting.map((x) => x.id)];
    for (const id of seen) expect(items[drawnCard(g, c, id)!]).toBe(id);
    expect(drawnCard(g, c, g.deck[0]!)).toBeNull();
    expect(drawnCard(g, c, 'c-made-up')).toBeNull();
    expect(drawnCard(trebleRoomEngine.start(2, c, 1_000).game, c, g.deck[0]!)).toBeNull();
    expect(drawnCard(null, c, 'q1')).toBeNull();
    expect(drawnCard(g, null, 'q1')).toBeNull();
  });

  it('never deals a question that is typed', () => {
    const c = content();
    expect(trebleRoomEngine.parseContent({ ...c, pack: { ...c.pack, challenges: [{ id: 'l1', kind: 'list', prompt: { en: 'Invented list' }, need: 2, accepted: [['Someone']] }] } })).toBeNull();
  });

  it('refuses a move from an old window and a move from a computer seat', () => {
    const c = content();
    const state = trebleOnlineEngine.start(2, c, 1_000, { locales: [], russianVersion: null, bots: [false, true] });
    const g = state.game.game;
    const human = g.turn === 0 ? 0 : 1;
    if (human === 0) expect(trebleOnlineEngine.apply(state, c, 0, { k: 'roll', window: g.window - 1 }, 1_500).error).toBe('stale_action');
    expect(trebleOnlineEngine.apply(state, c, 1, { k: 'roll', window: g.window }, 1_500).error).toBe('bot_seat');
  });

  it('a seat that is away decides by the board\'s default after a short clock; back, it has the whole window', () => {
    const c = content();
    let state = trebleRoomEngine.start(2, c, 10_000);
    const turn = state.game.turn;
    const full = state.game.deadline;
    state = trebleRoomEngine.seatsChanged(state, [{ seat: turn, change: 'away' }], 10_500);
    expect(state.deadline).toBe(Math.max(10_500, state.game.opensAt) + AWAY_DECIDE_MS);
    const back = trebleRoomEngine.seatsChanged(state, [{ seat: turn, change: 'back' }], 11_000);
    expect(back.deadline).toBe(full);
    const ticked = trebleRoomEngine.tick(state, c, state.deadline);
    expect(ticked.game.window).toBeGreaterThan(state.game.window);
    expect(ticked.game.seats[turn].idle).toBe(1);
  });

  it('a seat dropping mid-window gets the short clock from then, kept for the rest of the window', () => {
    const c = content();
    let state = trebleRoomEngine.start(2, c, 10_000);
    const turn = state.game.turn;
    const late = state.game.opensAt + AWAY_DECIDE_MS + 3_000;
    state = trebleRoomEngine.seatsChanged(state, [{ seat: turn, change: 'away' }], late);
    expect(state.deadline).toBe(Math.min(state.game.deadline, late + AWAY_DECIDE_MS));
    expect(trebleRoomEngine.tick(state, c, late + 1).game.window).toBe(state.game.window);
    const later = trebleRoomEngine.seatsChanged(state, [{ seat: 1 - turn, change: 'away' }], late + 2_000);
    expect(later.deadline).toBe(state.deadline);
  });

  it('a seat leaving passes its turn; the last person leaving a table of computer seats cancels it', () => {
    const c = content();
    let state = trebleOnlineEngine.start(3, c, 1_000, { locales: [], russianVersion: null, bots: [false, true, true] });
    expect(trebleOnlineEngine.terminal(state)).toBeNull();
    state = trebleOnlineEngine.seatsChanged(state, [{ seat: 0, change: 'leave' }], 2_000);
    expect(onlyBotsPlaying(state.game.game, state.game.status, state.bots.isBot)).toBe(true);
    expect(trebleOnlineEngine.terminal(state)).toBe('cancelled');
  });

  it('a friend room keeps playing when one of three leaves, and ends when one is left', () => {
    const c = content();
    let state = trebleRoomEngine.start(3, c, 1_000);
    state = trebleRoomEngine.seatsChanged(state, [{ seat: 1, change: 'leave' }], 2_000);
    expect(trebleRoomEngine.terminal(state)).toBeNull();
    state = trebleRoomEngine.seatsChanged(state, [{ seat: 2, change: 'leave' }], 3_000);
    expect(trebleRoomEngine.terminal(state)).toBe('completed');
    expect(trebleRoomEngine.standings(state)[0].seat).toBe(0);
  });

  it('after an outage the open window starts again from now', () => {
    const c = content();
    const state = trebleRoomEngine.start(2, c, 1_000);
    const length = state.game.deadline - state.game.opensAt;
    const after = trebleRoomEngine.afterOutage(state, c, 500_000);
    expect(after.game.opensAt).toBe(500_000);
    expect(after.game.deadline).toBe(500_000 + length);
  });

  it('turns a bank question into a card in one language, or nothing', () => {
    const item = (payload: unknown) => ({ item_id: 'x1', difficulty: 'easy', payload });
    const options = (texts: string[], right: number) => texts.map((t, i) => ({ text: { en: t, es: `${t} es` }, is_correct: i === right }));
    const ok = toCard(item({ prompt: { en: 'Invented?', es: 'Inventada?' }, options: options(['A', 'B', 'C', 'D'], 2) }), 'es', () => 0);
    expect(ok?.kind === 'choice' && ok.prompt.en).toBe('Inventada?');
    expect(ok?.kind === 'choice' && ok.options[ok.answer].en).toBe('C es');
    expect(toCard(item({ prompt: { en: 'Invented?' }, options: options(['A', 'B', 'C', 'D'], 1) }), 'ka')).toBeNull();
    expect(toCard(item({ prompt: { en: 'Invented?' }, options: options(['A', 'A', 'C', 'D'], 1) }), 'en')).toBeNull();
    expect(toCard(item({ prompt: { en: 'Invented?' }, image: 'x.png', options: options(['A', 'B', 'C', 'D'], 1) }), 'en')).toBeNull();
  });

  it('a table\'s language fills every card it can before English fills the rest', async () => {
    const p = pack();
    const roster = { item_id: 'r1', difficulty: 'easy', payload: { leagues: p.leagues, players: p.players } };
    const row = (id: string, difficulty: string, es: boolean) => ({
      item_id: id, difficulty,
      payload: { prompt: { en: `Invented ${id}?`, ...(es ? { es: `Inventada ${id}?` } : {}) }, options: [0, 1, 2, 3].map((i) => ({ text: { en: `O${id}${i}`, ...(es ? { es: `E${id}${i}` } : {}) }, is_correct: i === 0 })) },
    });
    const need: Record<string, number> = { easy: TREBLE_QUESTIONS.easy + TREBLE_SCOUTING.easy, medium: TREBLE_QUESTIONS.medium, hard: TREBLE_QUESTIONS.hard };
    // English-only rows first in the draw, then exactly enough Spanish ones: every card is Spanish.
    const rows = Object.entries(need).flatMap(([d, n]) => [...Array.from({ length: 5 }, (_, i) => row(`${d}en${i}`, d, false)), ...Array.from({ length: n }, (_, i) => row(`${d}es${i}`, d, true))]);
    const pick = async (_mix: unknown, tag?: string) => (tag ? [roster] : rows) as never;
    const dealt = await trebleRoomEngine.deal(pick as never, { length: 'normal', extras: false }, 4, { locales: ['es', 'es'], unknownLocale: false } as never);
    const cards = [...dealt!.content.pack.challenges, ...dealt!.content.pack.scouting];
    expect(cards.every((c) => c.prompt.en.startsWith('Inventada'))).toBe(true);
    // One Spanish row short: English fills that one place only.
    const short = rows.filter((r) => r.item_id !== 'hardes0');
    const mixed = await trebleRoomEngine.deal((async (_m: unknown, tag?: string) => (tag ? [roster] : short)) as never, { length: 'normal', extras: false }, 4, { locales: ['es'], unknownLocale: false } as never);
    expect([...mixed!.content.pack.challenges, ...mixed!.content.pack.scouting].filter((c) => !c.prompt.en.startsWith('Inventada'))).toHaveLength(1);
  });

  it('a computer seat decides again when a departure changes its pick or its offers, and only then', () => {
    const state = trebleOnlineEngine.start(4, content(), 1_000_000, { locales: [], russianVersion: null, bots: [false, true, true, true], botSkill: [null, 0.6, 0.6, 0.6] });
    const key = (game: typeof state.game.game) => trebleBotPolicy.decisionKey({ ...state.game, game }, 1);
    const rolling = { ...state.game.game, turn: 1 };
    expect(key(rolling)).not.toBeNull();
    expect(key(leave(rolling, 2, 1_000_000))).toBe(key(rolling));
    const picking = { ...rolling, phase: { k: 'pick' as const, why: 'duel' as const } };
    expect(key(leave(picking, 2, 1_000_000))).not.toBe(key(picking));
    const p = pack();
    const buying = { ...rolling, phase: { k: 'buy' as const, square: 1, offers: [{ playerId: p.players[0].id, price: 100, from: 2 }, { playerId: p.players[1].id, price: 50 }], note: 'market' as const } };
    buying.seats = buying.seats.map((x, i) => (i === 2 ? { ...x, owned: [p.players[0].id] } : x));
    expect(key(leave(buying, 2, 1_000_000))).not.toBe(key(buying));
    expect(key(leave(buying, 3, 1_000_000))).toBe(key(buying));
  });

  it('a queue table knows how hard each card is (the bank\'s rate, else its difficulty\'s) by its own ids only; a friend room does not', async () => {
    const p = pack();
    const roster = { item_id: 'r1', difficulty: 'easy', payload: { leagues: p.leagues, players: p.players } };
    const row = (id: string, difficulty: string) => ({
      item_id: id, difficulty,
      payload: { prompt: { en: `Invented ${id}?` }, options: [0, 1, 2, 3].map((i) => ({ text: { en: `O${id}${i}` }, is_correct: i === 0 })) },
    });
    const need: Record<string, number> = { easy: TREBLE_QUESTIONS.easy + TREBLE_SCOUTING.easy, medium: TREBLE_QUESTIONS.medium, hard: TREBLE_QUESTIONS.hard };
    const rows = Object.entries(need).flatMap(([d, n]) => Array.from({ length: n }, (_, i) => row(`${d}${i}`, d)));
    const pick = (async (_mix: unknown, tag?: string) => (tag ? [roster] : rows)) as never;
    const asked: string[][] = [];
    const dealt = await trebleRoomEngine.deal(pick, { length: 'normal', extras: false }, 4, {
      locales: ['en'], unknownLocale: false, accuracy: async (ids) => { asked.push([...ids]); return { medium3: 0.91 }; },
    });
    const c = dealt!.content as TrebleContent;
    const cards = [...c.pack.challenges, ...c.pack.scouting];
    expect(Object.keys(c.odds!).sort()).toEqual(cards.map((x) => x.id).sort());
    expect(asked).toEqual([dealt!.itemIds.slice(1)]);
    const bankOf = (id: string) => dealt!.itemIds[1 + cards.findIndex((x) => x.id === id)];
    for (const x of cards) {
      const bank = bankOf(x.id);
      expect(c.odds![x.id]).toBe(bank === 'medium3' ? 0.91 : { easy: 0.742, medium: 0.569, hard: 0.389 }[bank.replace(/[0-9]+$/, '') as 'easy']);
    }
    expect(trebleRoomEngine.parseContent(c)?.odds).toEqual(c.odds);
    const friends = await trebleRoomEngine.deal(pick, { length: 'normal', extras: false }, 4, { locales: ['en'], unknownLocale: false });
    expect((friends!.content as TrebleContent).odds).toBeUndefined();
  });

  it('a computer seat plays its own persona: the seed pinned at the start, the card\'s odds, the same plan again', () => {
    const c = content();
    const plain = trebleOnlineEngine.start(4, c, 1_000_000, { locales: [], russianVersion: null, bots: [false, true, true, true], botSkill: [null, 0.6, 0.6, 0.6] });
    expect(plain.bots).not.toHaveProperty('seed');
    const state = trebleOnlineEngine.start(4, c, 1_000_000, { locales: [], russianVersion: null, bots: [false, true, true, true], botSkill: [null, 0.6, 0.6, 0.6], botSeed: [null, 11, 22, 33] });
    expect(state.bots.seed).toEqual([null, 11, 22, 33]);

    const g = state.game.game;
    const lcg = (n: number) => { let a = n; return () => { a = (a * 1664525 + 1013904223) >>> 0; return a / 4294967296; }; };
    const on = (card: string) => ({ ...state.game, game: { ...g, turn: 1, opensAt: 1_000_000, deadline: 1_020_000, phase: { k: 'challenge' as const, card, reason: 'square' as const, rival: null, all: false, answers: [null, null, null, null] } } });
    const easy = Object.keys(c.odds!).find((id) => c.odds![id] === 0.7)!;
    const hard = Object.keys(c.odds!).find((id) => c.odds![id] === 0.42)!;
    const rate = (card: string) => {
      const rand = lcg(5);
      let right = 0;
      for (let i = 0; i < 3000; i += 1) {
        const plan = trebleBotPolicy.decide(on(card), c, 1, rand, 0.6, 11)!;
        const answer = (plan.command as { answer: { value: number } }).answer.value;
        if (answer === (c.pack.challenges.find((x) => x.id === card) ?? c.pack.scouting.find((x) => x.id === card))!.answer) right += 1;
      }
      return right / 3000;
    };
    expect(rate(easy)).toBeCloseTo(rightChance(0.6, 0.7), 1);
    expect(rate(hard)).toBeCloseTo(rightChance(0.6, 0.42), 1);
    const once = () => trebleBotPolicy.decide(on(easy), c, 1, lcg(9), 0.55, 22);
    expect(once()).toEqual(once());
    // Rival choice differs by persona: across seeds, not every bot picks the leader.
    const picking = { ...state.game, game: { ...g, turn: 1, phase: { k: 'pick' as const, why: 'duel' as const }, seats: g.seats.map((x, i) => ({ ...x, points: [30, 5, 10, 20][i] })) } };
    const targets = new Set(Array.from({ length: 60 }, (_, n) => (trebleBotPolicy.decide(picking, c, 1, lcg(Math.imul(n + 1, 2654435761) >>> 0), 0.6, n * 977)!.command as { seat: number }).seat));
    expect(targets.size).toBeGreaterThan(1);
    expect(new Set(Array.from({ length: 30 }, (_, n) => (trebleBotPolicy.decide(picking, c, 1, lcg(n), 0.6, null)!.command as { seat: number }).seat))).toEqual(new Set([0]));
  });

  it('a table shares one language only when every seat does', () => {
    expect(tableLang(['es', 'es'], false)).toBe('es');
    expect(tableLang(['es', 'ka'], false)).toBe('en');
    expect(tableLang(['es'], true)).toBe('en');
  });
});

describe('Football Treble list cards: typed names are read like in every other game', () => {
  afterEach(() => installFootballerNames(null));

  const PEOPLE: Challenge = { id: 'l0', kind: 'list', prompt: { en: 'Name 3 invented footballers' }, need: 3,
    accepted: [['Tomas Varnik'], ['Lars Østergard', 'ლარს ოსტერგარდი'], ['Judo Kellerman'], ['Jobo Kellerman'], ['Ezio Galtero']] };
  const CLUBS: Challenge = { id: 'l1', kind: 'list', prompt: { en: 'Name 2 invented clubs' }, need: 2, accepted: [['Atlético Aurora', 'Aurora'], ['Real Brisa', 'Brisa'], ['Deportivo Nube']] };

  /** An online table with seat 0 (a person) or seat 1 (a computer player) on a list card. */
  function onList(card: Challenge, turn = 0) {
    const c = content();
    c.pack.challenges.push(card, card.id === CLUBS.id ? PEOPLE : CLUBS);
    const start = trebleOnlineEngine.start(3, c, 1_000_000, { locales: [], russianVersion: null, bots: [false, true, true], botSkill: [null, 1, 1] });
    const g = start.game.game;
    const lists = g.seats.map(() => ({ hits: [], tried: [], right: [] }));
    const game = { ...g, turn, opensAt: 1_000_000, deadline: 1_060_000, phase: { k: 'challenge' as const, card: card.id, reason: 'square' as const, rival: null, all: false, answers: [null, null, null], lists } };
    return { c, state: { ...start, game: { ...start.game, game, deadline: game.deadline }, bots: { ...start.bots, plans: [null, null, null], done: [null, null, null] } } as Online };
  }
  const guess = (state: Online, c: TrebleContent, text: string) => {
    const command = { k: 'guess' as const, text, window: state.game.game.window };
    const out = trebleOnlineEngine.apply(state, c, 0, command, 1_000_100);
    const gaps = out.error ? [] : trebleOnlineEngine.gaps!(state, out.state, c, 0, command);
    return { ...out, gaps };
  };
  const mine = (state: Online, seat = 0) => { const p = state.game.game.phase; return p.k === 'challenge' ? p.lists![seat] : null; };
  const result = (state: Online) => state.game.game.events.findLast((e) => e.k === 'challenge');

  it.each([['a slip', 'Tomas Varnk', 0], ['a surname', 'galtero', 4], ['another order', 'Varnik Tomas', 0], ['another script', 'ლარს ოსტერგარდი', 1], ['no accents', 'ostergard', 1]])('%s counts', (_what, text, index) => {
    installFootballerNames(NAMES);
    const { c, state } = onList(PEOPLE);
    const out = guess(state, c, text);
    expect(out.error).toBeUndefined();
    expect(mine(out.state)).toMatchObject({ hits: [index], right: [true] });
  });

  it('another footballer\'s name is a wrong guess, and it is kept for the content team', () => {
    installFootballerNames(NAMES);
    const { c, state } = onList(PEOPLE);
    const out = guess(state, c, 'Tamas Varnik');
    expect(mine(out.state)).toEqual({ hits: [], tried: ['tamas varnik'], right: [false] });
    expect(out.gaps).toEqual([{ game: 'football_treble', boardKey: expect.stringMatching(/^[0-9a-f]{12}$/), context: expect.any(String), verdict: 'miss', text: 'Tamas Varnik' }]);
    expect(guess(state, c, 'varnik').gaps).toMatchObject([{ verdict: 'accepted', text: 'varnik' }]);
  });

  it('a kept guess is filed under the same card in every match, whatever its id there', () => {
    const one = onList(PEOPLE);
    const two = onList({ ...PEOPLE, id: 'c9' });
    expect(guess(two.state, two.c, 'nobody').gaps[0].boardKey).toBe(guess(one.state, one.c, 'nobody').gaps[0].boardKey);
  });

  it('a surname two of them share costs nothing; an entry already found cannot be found or charged again', () => {
    installFootballerNames(NAMES);
    const { c, state } = onList(PEOPLE);
    expect(guess(state, c, 'Kellerman')).toMatchObject({ state, error: 'ambiguous_guess' });
    const found = guess(state, c, 'Tomas Varnik').state;
    for (const again of ['Varnik', 'Tomas Varnk', 'TOMAS VARNIK']) expect(guess(found, c, again), again).toMatchObject({ state: found, error: 'already_tried' });
  });

  it('a list of clubs is read too', () => {
    installFootballerNames(NAMES);
    let { state } = onList(CLUBS);
    const { c } = onList(CLUBS);
    expect(mine(guess(state, c, 'Real Aurora Norte').state)?.right).toEqual([false]);
    for (const text of ['atletico auroa', 'brisa']) state = guess(state, c, text).state;
    expect(result(state)).toMatchObject({ right: true });
  });

  it('a game goes on between an old and a new server: a forgiven slip still wins the card on a server that reads exact names', () => {
    installFootballerNames(NAMES);
    const { c, state } = onList(PEOPLE);
    const exact = indexPack(c.pack);
    const send = (text: string): Action => ({ k: 'guess', text });
    // New server first, an old one settles.
    let s = guess(guess(state, c, 'Tomas Varnk').state, c, 'galtero').state;
    const settledByOld = act(s.game.game, exact, 0, send('Judo Kellerman'), 1_000_200);
    expect(settledByOld.events.findLast((e) => e.k === 'challenge')).toMatchObject({ right: true });
    // An old one first, the new server settles.
    s = { ...state, game: { ...state.game, game: act(act(state.game.game, exact, 0, send('Tomas Varnik'), 1_000_100), exact, 0, send('Ezio Galtero'), 1_000_100) } };
    expect(result(guess(s, c, 'Jobo Kelerman').state)).toMatchObject({ right: true });
  });

  it('a computer player still finds the list, and its wrong guesses are wrong', () => {
    installFootballerNames(NAMES);
    for (const card of [PEOPLE, CLUBS]) {
      const { c, state } = onList(card, 1);
      let s = trebleOnlineEngine.tick(state, c, 1_000_000);
      for (let i = 0; i < 12 && !result(s); i += 1) s = trebleOnlineEngine.tick(s, c, s.deadline);
      expect(result(s), card.id).toMatchObject({ seat: 1, right: true });
      for (let n = 0; n < 20; n += 1) {
        const wrong = trebleBotPolicy.decide(state.game, c, 1, () => (n + 0.5) / 20, 0, null)!;
        const out = trebleRoomEngine.apply(state.game, c, 1, wrong.command, 1_000_100);
        expect(out.error).toBeUndefined();
        const p = out.state.game.phase;
        expect(p.k === 'challenge' && p.lists![1].right).toEqual([false]);
      }
    }
  });
});
