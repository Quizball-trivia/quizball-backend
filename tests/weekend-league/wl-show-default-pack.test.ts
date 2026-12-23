import { describe, expect, it } from 'vitest';
import { DEFAULT_SHOW_QUESTIONS, defaultShowPack, libraryKey, promptKey, skyShowQuestion } from '../../src/modules/weekend-league/show-packs/default-pack.js';
import { showPackLayout, showPackSlots } from '../../src/modules/weekend-league/show-packs/show-pack.js';
import { wlSkyScore } from '../../src/modules/weekend-league/wl-sky-shot.js';

const answers = [
  { id: 'a', name: { en: 'Luka Modrić', ka: 'ლუკა მოდრიჩი' }, alt: ['Modric'], tier: 0 },
  { id: 'b', name: { en: 'Kylian Mbappé', ka: 'კილიან მბაპე' }, alt: ['ემბაპე'], tier: 1 },
  { id: 'c', name: { en: 'Luís Figo', ka: 'ლუიშ ფიგუ' }, alt: [], tier: 4 },
];
const question = (n: number, over: Record<string, unknown> = {}) => ({
  id: `q-${n}`,
  content: { kind: 'footballer', open: true, rule: '', question: { en: `Name a player ${n}`, ka: `დაასახელე ფეხბურთელი ${n}` }, answers, ...over },
});
const library = (count: number) => Array.from({ length: count }, (_, i) => question(i + 1));

describe('the show default pack', () => {
  it('is one Sky Shot round of ten questions, in library order', () => {
    const pack = defaultShowPack('orshabatoba', '2026-12-28', library(14), new Set());
    expect(pack).not.toBeNull();
    expect(showPackLayout(pack!)).toEqual([{ kind: 'sky_shot', count: DEFAULT_SHOW_QUESTIONS, title: { ka: 'Longshot', en: 'Longshot' } }]);
    expect(pack!.rounds[0]!.questions.map((q) => q.prompt.en)).toEqual(Array.from({ length: 10 }, (_, i) => `Name a player ${i + 1}`));
  });

  it('plays as the engine expects: typed answers score by rarity, surnames count for people', () => {
    const pack = defaultShowPack('orshabatoba', '2026-12-28', library(10), new Set())!;
    const [slot] = showPackSlots(pack);
    expect(slot!.kind).toBe('sky_shot');
    expect(wlSkyScore(slot!.evaluation, 'მოდრიჩი')).toMatchObject({ correct: true, points: 10 });
    expect(wlSkyScore(slot!.evaluation, 'ემბაპე')).toMatchObject({ correct: true, points: 30 });
    expect(wlSkyScore(slot!.evaluation, 'Figo')).toMatchObject({ correct: true, points: 100 });
    expect(wlSkyScore(slot!.evaluation, 'ზიდანი').correct).toBe(false);
  });

  it('never repeats a question an earlier show asked, in either language', () => {
    const asked = new Set([promptKey('Name a  player 1'), promptKey('დაასახელე ფეხბურთელი 2')]);
    const pack = defaultShowPack('orshabatoba', '2026-12-28', library(12), asked)!;
    expect(pack.rounds[0]!.questions.map((q) => q.prompt.en)).toEqual(Array.from({ length: 10 }, (_, i) => `Name a player ${i + 3}`));
  });

  it('keeps each question\'s library id, and never repeats one whose wording was corrected since its show', () => {
    const first = defaultShowPack('orshabatoba', '2026-12-28', library(10), new Set())!;
    expect(first.rounds[0]!.questions.map((q) => q.sky!.library_id)).toEqual(Array.from({ length: 10 }, (_, i) => `q-${i + 1}`));
    const reworded = [question(1, { question: { en: 'Name a player, reworded', ka: 'დაასახელე, შესწორებული' } }), ...library(12).slice(1)];
    const next = defaultShowPack('orshabatoba', '2027-01-04', reworded, new Set([libraryKey('q-1')]))!;
    expect(next.rounds[0]!.questions.map((q) => q.sky!.library_id)).toEqual(Array.from({ length: 10 }, (_, i) => `q-${i + 2}`));
  });

  it('skips a question without Georgian wording and one listed twice', () => {
    const sources = [question(1, { question: { en: 'Only English' } }), question(2), question(2), ...library(12).slice(2)];
    const pack = defaultShowPack('orshabatoba', '2026-12-28', sources, new Set())!;
    expect(pack.rounds[0]!.questions.map((q) => q.prompt.en)).toEqual(Array.from({ length: 10 }, (_, i) => `Name a player ${i + 2}`));
  });

  it('gives no pack when fewer than ten questions are free', () => {
    expect(defaultShowPack('orshabatoba', '2026-12-28', library(9), new Set())).toBeNull();
    expect(defaultShowPack('orshabatoba', '2026-12-28', library(10), new Set([promptKey('Name a player 4')]))).toBeNull();
  });

  it('marks clubs and other non-people so surnames are not guessed', () => {
    expect(skyShowQuestion(question(1).content)!.sky!.people).toBe(true);
    expect(skyShowQuestion(question(1, { kind: 'club' }).content)!.sky!.people).toBe(false);
  });
});
