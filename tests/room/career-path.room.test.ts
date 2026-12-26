import { describe, expect, it } from 'vitest';
import { onlineGame } from '../../src/modules/online/online.registry.js';
import { CAREER_PATH_ONLINE_VERSION, careerPathOnlineEngine as online, namedChance } from '../../src/modules/room/games/career-path/career-path.bot.js';
import { CAREER_MS, CP_CAREERS, INTRO_MS, type CareerPathContent, type CareerPathState, type CareerPathView } from '../../src/modules/room/games/career-path/career-path.engine.js';
import { careerPathRoomEngine as engine, CP_ORDER } from '../../src/modules/room/games/career-path/career-path.room.js';
import { LOBBY_ROOM_GAMES, roomGameSeats } from '../../src/modules/room/room.types.js';

// Invented footballers and clubs only (the repo is public).
const item = (i: number, difficulty: string, clubs = 4, name = `Invento Nombrado${String.fromCharCode(97 + i)}${String.fromCharCode(97 + i)}${String.fromCharCode(97 + i)}${String.fromCharCode(97 + i)}`) => ({
  item_id: `c${i}`, difficulty,
  payload: { type: 'career_path', clubs: Array.from({ length: clubs }, (_, n) => ({ en: `Club ${i}-${n}`, ka: `კლუბი ${i}-${n}` })), display_answer: { en: name, ka: `კა ${name}` }, accepted_answers: [name] },
});
const pool = [...CP_ORDER.map((d, i) => item(i, d)), item(20, 'easy', 1), item(21, 'medium', 14)];
const dealt = async (items = pool) => engine.deal(async () => items, null, 2);
const content = async (): Promise<CareerPathContent> => engine.parseContent((await dealt())!.content)!;
const T = 7_000_000;
const open = (c: CareerPathContent) => engine.tick(engine.start(2, c, T), c, T + INTRO_MS);
const guess = (s: CareerPathState, c: CareerPathContent, seat: number, text: string, n = s.tries[seat]) => engine.apply(s, c, seat, { type: 'guess', career: s.career, n, text }, s.deadline - 5_000);

describe('Career Path duel', () => {
  it('is a two-seat friend room and an online game; ten careers on the curve, each footballer once, none unreadable', async () => {
    expect(LOBBY_ROOM_GAMES).toContain('career_path');
    expect(roomGameSeats('career_path', 8)).toBe(2);
    expect(onlineGame('career_path')?.engine.version).toBe(CAREER_PATH_ONLINE_VERSION);
    const c = await content();
    expect(c.careers.map((x) => x.difficulty)).toEqual([...CP_ORDER]);
    expect(c.careers.every((x) => x.clubs.length === 4)).toBe(true);
    const twice = [...pool.slice(1), { ...item(0, 'easy'), payload: { ...item(1, 'easy').payload } }];
    expect(await dealt(twice)).toBeNull();
  });

  it('the first right name takes the career and shows him to both; three wrong names and a player is out', async () => {
    const c = await content();
    const s = open(c);
    const right = guess(s, c, 1, c.careers[0].answer.en).state;
    expect(right).toMatchObject({ phase: 'reveal', results: [{ career: 0, winner: 1 }] });
    expect((engine.view(right, c, 0, 'ka') as CareerPathView).reveal).toEqual({ career: 0, name: c.careers[0].answer.ka, winner: 1 });
    let t = s;
    for (let i = 0; i < 3; i += 1) t = guess(t, c, 0, `Wrongly ${i}`).state;
    expect(guess(t, c, 0, c.careers[0].answer.en, 2).error).toBe('out_of_tries');
    expect(engine.tick(t, c, T + INTRO_MS + 2_000).phase).toBe('career');
    const both = engine.apply(t, c, 1, { type: 'pass', career: 0 }, T + INTRO_MS + 2_000).state;
    expect(engine.tick(both, c, T + INTRO_MS + 2_000)).toMatchObject({ phase: 'reveal', results: [{ winner: null }] });
  });

  it('every judged guess is seen by the record of refused answers, a pass is not', async () => {
    const c = await content();
    const s = open(c);
    const seen = (text: string) => engine.gaps!(s, guess(s, c, 1, text).state, c, 1, { type: 'guess', career: 0, n: 0, text });
    expect(seen('Wrongly')).toMatchObject([{ game: 'career_path', boardKey: c.careers[0].id, verdict: 'miss', text: 'Wrongly' }]);
    expect(seen(c.careers[0].answer.en)).toMatchObject([{ verdict: 'accepted' }]);
    const passed = engine.apply(s, c, 1, { type: 'pass', career: 0 }, T + INTRO_MS + 2_000).state;
    expect(engine.gaps!(s, passed, c, 1, { type: 'pass', career: 0 })).toEqual([]);
  });

  it('the same guess arriving twice costs one try; nothing on screen names him before the reveal', async () => {
    const c = await content();
    const once = guess(open(c), c, 0, 'Wrongly').state;
    expect(guess(once, c, 0, 'Wrongly', 0)).toEqual({ state: once, error: 'stale_guess' });
    const view = engine.view(once, c, 1, 'ka') as CareerPathView;
    expect(view.current!.clubs[0]).toEqual({ label: 'კლუბი 0-0', matchName: 'Club 0-0' });
    expect(JSON.stringify(view)).not.toMatch(/Nombrado|Wrongly|accepted|difficulty/);
  });

  it('runs ten careers on the clock to a shared first place, and an outage reopens the career', async () => {
    const c = await content();
    let s = open(c);
    expect(engine.tick(s, c, s.deadline + 60_000).deadline).toBe(s.deadline + 60_000 + CAREER_MS);
    s = guess(s, c, 0, 'Wrongly Named').state;
    // Nothing of the review while the match runs.
    expect((engine.view(s, c, 0, 'en') as { review?: unknown }).review).toBeUndefined();
    while (!engine.terminal(s)) s = engine.tick(s, c, s.deadline);
    expect(s.results).toHaveLength(CP_CAREERS);
    const review = (engine.view(s, c, 1, 'en') as { review: Array<{ name: string; clubs: string[]; winner: number | null; guesses: string[][] }> }).review;
    expect(review).toHaveLength(CP_CAREERS);
    expect(review[0]).toMatchObject({ name: c.careers[0].answer.en, clubs: ['Club 0-0', 'Club 0-1', 'Club 0-2', 'Club 0-3'], winner: null, guesses: [['Wrongly Named'], []] });
    expect(engine.standings(s).map((r) => r.place)).toEqual([1, 1]);
  });

  it('computer seats play whole matches, the stronger one ahead, about as many named as people do', async () => {
    const c = await content();
    expect(namedChance(0.5, 'medium')).toBeCloseTo(0.46, 2);
    let strong = 0; let weak = 0; let alone = 0;
    for (let seed = 0; seed < 150; seed += 1) {
      const run = (bots: boolean[], skill: Array<number | null>) => {
        let s = online.start(2, c, T + seed * 911, { locales: ['en', 'en'], russianVersion: null, bots, botSkill: skill });
        for (let step = 0; step < 400 && !online.terminal(s); step += 1) s = online.tick(s, c, s.deadline);
        expect(online.terminal(s)).toBe('completed');
        expect(online.unitsPlayed!(s)).toBe(CP_CAREERS);
        return s;
      };
      const [a, b] = online.standings(run([true, true], [0.8, 0.3]));
      strong += Number(a.points > b.points); weak += Number(b.points > a.points);
      const solo = run([true, false], [0.5, null]);
      alone += online.standings(solo)[0].points;
      expect(online.participation!(solo)[1]).toEqual({ attempted: 0, total: CP_CAREERS, scored: false });
    }
    expect(strong).toBeGreaterThan(weak * 3);
    expect(alone / 150).toBeGreaterThan(4);
    expect(alone / 150).toBeLessThan(5.8);
  });
});
