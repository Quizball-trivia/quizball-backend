import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installTeamNames } from '../../src/modules/name-reader/name-teams.js';
import { judgeNow, type JudgeDeps, type StoredJudgement } from '../../src/modules/sky-shot/sky-shot.judge.js';
import { buildMatcher } from '../../src/modules/sky-shot/sky-shot.match.js';
import * as rules from '../../src/modules/sky-shot/sky-shot.rules.js';
import { asksWhichClub } from '../../src/modules/sky-shot/sky-shot.which-club.js';
import { buildDirectory, teamNamesOf } from '../../src/modules/tenable/tenable.identify.js';

// Invented clubs only: the repository is public. Oddmere is a town with a big club of its name, Tarnby one with a small club.
const club = (name: string, fame: number, aliases: string[] = []) => ({ eid: name, name, known: name, fame, aliases, qualifier: null });
const world = teamNamesOf(buildDirectory('club', 'r', [
  club('FC Oddmere', 90, ['Oddies', 'ოდმერე']), club('FC Tarnby', 40), club('1. S.L. Ostrane', 80, ['Ostrane']), club('Royal Vellmora', 95, ['Royal']), club('Royal Kelm', 50), club('Tarnby Dynamo', 30),
]))[0]!;
const A = (id: string, en: string, alt: string[] = []): rules.SkyShotAnswer => ({ id, name: { en }, alt, tier: 1 });
const answers = [A('a', 'Oddmere Rangers Reserves'), A('b', 'Tarnby Dynamo', ['ტარნბის დინამო']), A('c', 'Royal Kelm'), A('d', 'FC Brenmoor'), A('e', 'Georgia Stars')];
const matcher = buildMatcher(answers, false);
const prompt = (kind: rules.AnswerKind = 'club', open = true): rules.SkyShotPrompt => ({ id: 'q', kind, question: { en: 'Name a club' }, rule: 'Any.', open, answers });
const which = (typed: string, kind: rules.AnswerKind = 'club') => asksWhichClub(prompt(kind), matcher, typed);

beforeEach(() => installTeamNames('club', world));
afterEach(() => installTeamNames('club', null));

describe('a word of a listed club’s name', () => {
  it('asks for the full name when it is a town, a word of many clubs, or a small club called like its town', () => {
    for (const typed of ['Tarnby', 'royal', 'Dynamo', 'ტარნბის', 'rangers reserves', 'Brenmoor']) expect([typed, which(typed)]).toEqual([typed, true]);
  });
  it('is no question when a well known club is called just that, in any of its names', () => {
    expect(which('Oddmere')).toBe(false);
    const oddies = buildMatcher([A('a', 'Oddies of Kelm', ['ოდმერე კელმი']), A('b', 'Ostrane Kelm')], false);
    for (const typed of ['Oddies', 'ოდმერე', 'Ostrane']) expect(asksWhichClub(prompt(), oddies, typed)).toBe(false);
  });
  it('is none for the whole name, a name in no list, a country, letters any club has, or a question about something else', () => {
    for (const typed of ['Royal Kelm', 'Kelm City', 'Vellmora', 'Georgia', 'FC', 'Tarn', '']) expect([typed, which(typed)]).toEqual([typed, false]);
    expect(which('Tarnby', 'place')).toBe(false);
  });
  it('cannot be told while the clubs are not loaded', () => {
    installTeamNames('club', null);
    expect(which('Tarnby')).toBe(false);
  });
});

describe('the judge', () => {
  const deps = (row: StoredJudgement | null) => {
    const asked = vi.fn();
    const put = vi.fn();
    return { asked, put, deps: { store: { get: async () => row, put, named: async () => null, touch: async () => undefined }, recall: asked, search: asked, enabled: () => true, take: async () => true } as unknown as JudgeDeps };
  };
  const no: StoredJudgement = { fits: false, name: 'FC Tarnby', tier: null, answerId: null, unsure: false, searched: true, pending: true };
  const say = (row: StoredJudgement | null, d = deps(row)) => judgeNow(prompt(), matcher, 'Tarnby', { pool: 'ranked', waitMs: 4_000 }, d.deps);

  it('asks no model and stores nothing, also where a model once called it wrong', async () => {
    for (const row of [null, no]) {
      const d = deps(row);
      expect(await say(row, d)).toBe('which');
      expect([d.asked.mock.calls.length, d.put.mock.calls.length]).toEqual([0, 0]);
    }
  });
  it('leaves a yes, and what a person decided', async () => {
    expect(await say({ ...no, fits: true, tier: 3 })).toMatchObject({ fits: true });
    expect(await say({ ...no, pending: false })).toEqual({ fits: false });
  });
});

it('costs the player nothing, and the page is told what to ask for, also on a full list', () => {
  const state = rules.next(rules.newState(), 1_000);
  const out = rules.answer(state, prompt('club', false), matcher, ' Tarnby ', 2_000, 'which');
  expect(out).toMatchObject({ result: 'unsure', state: { open: true, lock: state.lock, last: { kind: 'unsure', text: 'Tarnby', ask: 'full_name' } } });
});
