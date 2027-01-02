import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installTeamNames } from '../../src/modules/name-reader/name-teams.js';
import { judgeNow, type JudgeDeps, type NewJudgement, type StoredJudgement } from '../../src/modules/sky-shot/sky-shot.judge.js';
import { buildMatcher } from '../../src/modules/sky-shot/sky-shot.match.js';
import * as rules from '../../src/modules/sky-shot/sky-shot.rules.js';
import { asksWhichClub } from '../../src/modules/sky-shot/sky-shot.which-club.js';
import { buildDirectory, teamNamesOf } from '../../src/modules/tenable/tenable.identify.js';

// Invented clubs only: the repository is public.
const club = (name: string, fame: number, aliases: string[] = [], known = name) => ({ eid: name, name, known, fame, aliases, qualifier: null });
const world = teamNamesOf(buildDirectory('club', 'r', [
  club('FC Oddmere', 90, ['Oddies', 'ოდმერე']), club('Oddmere Jets', 45), club('Royal Vellmora', 95, ['Royal', 'როიალ ველმორა']), club('Royal Kelm', 65, ['როიალ კელმი']), club('Tarnby United', 70), club('Tarnby Dynamo', 45, ['Tarnby Blues']),
  club('West Hamlin United', 90, ['West Hamlin', 'United']), club('Ostrane FC', 50), club('West Ostrane Rovers', 45), club('Port Brenmoor', 80, ['Blues of Selby']), club('Selby CFC', 85, ['Selby']), club('Lone Star', 70), club('Small Star', 20),
]))[0]!;
const which = (typed: string, read?: string) => asksWhichClub('club', typed, read);

beforeEach(() => installTeamNames('club', world));
afterEach(() => installTeamNames('club', null));

describe('a refused text that does not say which club', () => {
  it('is a town or a word that several known clubs have in their name, in any letters we know them in', () => {
    for (const typed of ['Tarnby', 'royal', 'United', 'როიალი']) expect([typed, which(typed)]).toEqual([typed, true]);
  });
  it('is never what one clear club is called, though others have the word too', () => {
    for (const typed of ['Oddmere', 'FC Oddmere', 'ოდმერე', 'West Hamlin', 'Royal Vellmora', 'Tarnby Dynamo']) expect([typed, which(typed)]).toEqual([typed, false]);
  });
  it('is never a full name already, nor a word of one club only: a nickname of another does not count', () => {
    for (const typed of ['Ostrane FC', 'Selby', 'Star', 'Lone', 'Blues']) expect([typed, which(typed)]).toEqual([typed, false]);
    expect(which('Ostrane')).toBe(true);
  });
  it('is not one where the check wrote whose whole name it is', () => {
    expect([which('როიალი', 'Oddmere'), which('როიალი', 'Royal Vellmora'), which('როიალი', 'Nobody')]).toEqual([false, true, true]);
  });
  it('is none for a country, a name nobody has, letters any club has, another kind of answer, or while the clubs are not loaded', () => {
    for (const typed of ['Georgia', 'Kelmstead', 'FC', '']) expect([typed, which(typed)]).toEqual([typed, false]);
    expect(asksWhichClub('place', 'Tarnby')).toBe(false);
    installTeamNames('club', null);
    expect(which('Tarnby')).toBe(false);
  });
});

describe('the live check decides first', () => {
  const answers = [{ id: 'a', name: { en: 'Oddmere Jets' }, alt: [], tier: 1 }];
  const matcher = buildMatcher(answers, false);
  const prompt = (open = true, listed = answers): rules.SkyShotPrompt => ({ id: 'q', kind: 'club', question: { en: 'Name a club' }, rule: 'Any.', open, answers: listed });
  const game = (reading: { verdict: 'yes' | 'no' | 'unsure'; name: string } | null, row: StoredJudgement | null = null, over: Partial<JudgeDeps> = {}) => {
    const rows = new Map<string, StoredJudgement>(row ? [['tarnby', row]] : []);
    const recall = vi.fn(async () => (reading ? { ...reading, rarity: 3, source: null } : null));
    const put = vi.fn(async (_q: string, key: string, r: NewJudgement): Promise<StoredJudgement> => { const kept = { fits: r.fits, name: r.name, tier: r.tier, answerId: r.answerId, unsure: r.unsure, searched: r.searched, pending: true }; rows.set(key, kept); return kept; });
    const get = async (_q: string, key: string) => rows.get(key) ?? null;
    const deps = { store: { get, peek: get, put, named: async () => null, touch: async () => undefined }, recall, search: vi.fn(async () => null), enabled: () => true, take: async () => true, ...over } as unknown as JudgeDeps;
    return { rows, recall, put, say: (typed = 'Tarnby', opts = {}, p = prompt()) => judgeNow(p, matcher, typed, { pool: 'ranked', waitMs: 4_000, ...opts }, deps) };
  };
  const no: StoredJudgement = { fits: false, name: null, tier: null, answerId: null, unsure: false, searched: false, pending: true };

  it('a yes stays a yes, new or stored', async () => {
    expect(await game({ verdict: 'yes', name: 'Tarnby United' }).say()).toMatchObject({ fits: true, name: 'Tarnby United' });
    expect(await game(null, { ...no, fits: true, name: 'Tarnby United', tier: 2 }).say()).toMatchObject({ fits: true });
  });
  it('a no is stored as ever, and asks for the full name; the next player hears the same without another check', async () => {
    const g = game({ verdict: 'no', name: 'Tarnby United' });
    const admitted = vi.fn();
    for (let n = 0; n < 2; n += 1) expect(await g.say('Tarnby', { admitted })).toEqual({ fits: false, ask: 'full_name' });
    expect([g.recall.mock.calls.length, g.put.mock.calls.length, admitted.mock.calls.length]).toEqual([1, 1, 1]);
    expect(g.rows.get('tarnby')).toMatchObject({ fits: false, unsure: false, pending: true });
  });
  it('a stored no needs no check left, also one a person gave', async () => {
    for (const row of [no, { ...no, pending: false }]) expect(await game(null, row).say('Tarnby', { waitMs: 0 })).toEqual({ fits: false, ask: 'full_name' });
  });
  it('a plain no stays plain', async () => {
    expect(await game({ verdict: 'no', name: 'FC Oddmere' }).say('Oddmere')).toEqual({ fits: false });
  });
  it('a doubt asks only once it stands; before that it is looked up', async () => {
    const doubt = { ...no, unsure: true };
    expect(await game(null, doubt).say()).toBe('later');
    expect(await game(null, doubt).say('Tarnby', { waitMs: 0 })).toBeNull();
    expect(await game(null, { ...doubt, searched: true }).say()).toBe('which');
    // On a complete list nobody doubts: it is a no.
    expect(await game(null, doubt).say('Tarnby', {}, prompt(false))).toEqual({ fits: false, ask: 'full_name' });
  });
  it('without a verdict nothing is said: no check left, or none running', async () => {
    for (const over of [{ take: async () => false }, { enabled: () => false }]) expect(await game({ verdict: 'no', name: '' }, null, over).say()).toBeNull();
    expect(await game({ verdict: 'no', name: '' }).say('Tarnby', { waitMs: 0 })).toBeNull();
  });
  it('a verdict is never lost over the words', async () => {
    const get = vi.fn(async () => no).mockResolvedValueOnce(no);
    const store = { get, peek: async () => { throw new Error('gone'); } };
    expect(await judgeNow(prompt(), matcher, 'Tarnby', { pool: 'ranked', waitMs: 4_000 }, { store, enabled: () => true } as unknown as JudgeDeps)).toEqual({ fits: false });
  });
  it('tells nothing about the list: the same words whether a club with the word is an answer or not', async () => {
    const other = [{ id: 'b', name: { en: 'Tarnby Dynamo' }, alt: [], tier: 1 }];
    const said = await Promise.all([prompt(), prompt(true, other)].map((p) => judgeNow(p, buildMatcher(p.answers, false), 'Tarnby', { pool: 'ranked', waitMs: 0 }, { store: { get: async () => no }, enabled: () => true } as unknown as JudgeDeps)));
    expect(said).toEqual([{ fits: false, ask: 'full_name' }, { fits: false, ask: 'full_name' }]);
  });

  it('costs what a plain no or doubt costs: the same result and the same lock, only the words differ', () => {
    const state = rules.next(rules.newState(), 1_000);
    const play = (verdict: Parameters<typeof rules.answer>[5]) => rules.answer(state, prompt(), matcher, ' Tarnby ', 2_000, verdict);
    for (const [asked, plain] of [[{ fits: false as const, ask: 'full_name' as const }, { fits: false as const }], ['which' as const, null]] as const) {
      const [a, b] = [play(asked), play(plain)];
      expect(a.state.last).toEqual({ ...b.state.last, ask: 'full_name' });
      expect({ ...a, state: { ...a.state, last: null } }).toEqual({ ...b, state: { ...b.state, last: null } });
    }
    expect(play({ fits: false, ask: 'full_name' })).toMatchObject({ result: 'wrong', state: { lock: 2_000 + rules.WRONG_LOCK_MS } });
  });
});
