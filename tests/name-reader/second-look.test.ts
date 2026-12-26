import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { footballerNamesOf, installFootballerNames } from '../../src/modules/footballers/footballers.names.js';
import { buildUniverse } from '../../src/modules/footballers/footballers.universe.js';
import { resolvePassChainPlayer } from '../../src/modules/daily-challenges/pass-chain.resolve.js';
import { matchesCardName } from '../../src/modules/partners/games/card-detective/cd-partner.rules.js';
import { buildDirectory, judge, type TenableEntity } from '../../src/modules/tenable/tenable.identify.js';
import { matchesAccepted } from '../../src/modules/weekend-league/wl-live-engine.js';
import { countdownMatchV2, matchAnswerV2 } from '../../src/realtime/possession-answer-matching.js';
import { countdownMatch, fuzzyMatchesAnswer } from '../../src/modules/daily-challenges/verified/answer-matching.js';
import { readCountdown } from '../../src/modules/daily-challenges/verified/countdown.read.js';
import { NAMES } from '../footballers/names-fixture.js';

// The games that read names their own way ask the shared reader when they are left without an answer. Invented
// footballers only (names-fixture.ts).
beforeEach(() => installFootballerNames(NAMES));
afterEach(() => installFootballerNames(null));

describe('Pass Chain', () => {
  const row = (id: string, ...normalized_aliases: string[]) => ({ id, normalized_aliases });
  const POOL = [row('gal-a', 'ezio galtero', 'galtero'), row('osk-a', 'zevo oskarel', 'oskarel'), row('var-b', 'tamas varnik')];
  const read = (text: string, links?: (id: string) => boolean) => resolvePassChainPlayer(POOL, text, links ? { links: (r) => links(r.id) } : {}, NAMES).row?.id ?? null;

  it('reads a badly misspelt name only against the players who fit the step', () => {
    expect(read('Osckarrell', () => true)).toBe('osk-a');
    expect(read('Osckarrell', (id) => id !== 'osk-a')).toBeNull();
    expect(read('Osckarrell')).toBeNull();
  });

  it('never takes the name of another known footballer for one who fits', () => {
    expect(read('Tomas Varnik', (id) => id === 'var-b')).toBeNull();
  });
});

describe('Top 10', () => {
  const E = (eid: string, name: string, known: string, fame: number): TenableEntity => ({ eid, name, known, fame, aliases: [], qualifier: null });
  const directory = buildDirectory('player', 'rel', [E('gal-a', 'Ezio Galtero', 'Galtero', 50), E('osk-a', 'Zevo Oskarel', 'Oskarel', 10), E('var-a', 'Tomas Varnik', 'Varnik', 70), E('var-b', 'Tamas Varnik', 'Varnik', 40)]);

  it('turns a badly misspelt name into its slot, once', () => {
    const list = ['gal-a', 'osk-a'];
    expect(judge(directory, list, new Set(), 'Osckarrell')).toEqual({ kind: 'right', slot: 1, eid: 'osk-a' });
    expect(judge(directory, list, new Set([1]), 'Osckarrell').kind).not.toBe('right');
  });

  it('leaves the name of a known footballer who is not on the list wrong', () => {
    expect(judge(directory, ['var-b', 'osk-a'], new Set(), 'Tomas Varnik').kind).toBe('wrong');
    expect(judge(directory, ['gal-a'], new Set(), 'Osck').kind).not.toBe('right');
  });
});

describe('"Junior" alone', () => {
  const ACCEPTED = ['Zevo Junior', 'Zev Jr', 'ზევო ჟუნიორი', 'ზევო ჯუნიორი', 'Зево Жуниор'];
  it('names nobody, in any game or alphabet, unless he is listed by it', () => {
    for (const only of ['jr', 'Junior', 'ჟუნიორი', 'ჯუნიორი', 'жуниор']) {
      expect(matchesCardName(only, ACCEPTED), only).toBe(false);
      expect(fuzzyMatchesAnswer(only, ACCEPTED), only).toBe(false);
      expect(matchAnswerV2(only, ACCEPTED), only).toBeNull();
    }
    expect(matchAnswerV2('juniorr', ACCEPTED)).toBeNull();
    expect(resolvePassChainPlayer([{ id: 'x', normalized_aliases: ['zevo junior'] }], 'junior', { links: () => true }, NAMES).row).toBeNull();
    expect(matchAnswerV2('Junior', ['Zevo Oskarel', 'Junior'])).not.toBeNull();
  });
});

describe('Countdown', () => {
  const evaluationOf = (...names: string[]) => ({ kind: 'countdown', answerGroups: names.map((name) => ({ id: name, display: { en: name }, acceptedAnswers: [name] })) }) as never;
  it('takes "Junior" alone only for a man known by it, never for a slip in a club', () => {
    expect(countdownMatchV2(evaluationOf('Junior Varnik Town', 'Moss Juniors'), 'Junior', new Set())).toBeNull();
    installFootballerNames(footballerNamesOf(buildUniverse('junior', [{ pid: 'jun', name: 'Taro Lin Gallo Júnior', game: 'Júnior', fame: 70, aliases: [] }])));
    expect(countdownMatchV2(evaluationOf('Taro Lin Gallo Júnior', 'Ezio Galtero'), 'Júnior', new Set())?.id).toBe('Taro Lin Gallo Júnior');
  });

  it('does not take an answer typed twice for a slip in another one', () => {
    const groups = [{ id: 'a', acceptedAnswers: ['Mikkelo'] }, { id: 'b', acceptedAnswers: ['Mikkelio'] }];
    const evaluation = { kind: 'countdown', answerGroups: groups.map((g) => ({ ...g, display: { en: g.acceptedAnswers[0] } })) } as never;
    expect(countdownMatchV2(evaluation, 'Mikkelo', new Set())?.id).toBe('a');
    expect(countdownMatchV2(evaluation, 'Mikkelo', new Set(['a']))).toBeNull();
    expect(countdownMatch('Mikkelo', groups, ['a'])).toBeNull();
    expect(readCountdown('Mikkelo', groups, ['a'])).toBeNull();
  });
});

describe('the partners’ Card Detective and the Monday show', () => {
  it('take a slip in the name, never another known footballer', () => {
    expect(matchesCardName('Varnk', ['Tamas Varnik', 'Varnik'])).toBe(true);
    expect(matchesCardName('Tomas Varnik', ['Tamas Varnik'])).toBe(false);
    expect(matchesCardName('Mos', ['Teo Arlan Moss', 'Moss'])).toBe(true);
    expect(matchesCardName('Mikkel', ['Mikael'])).toBe(false);
    for (const text of ['Arlan Moss', 'ArlanMoss']) expect(matchesCardName(text, ['Teo Arlan Moss'])).toBe(false);
    expect(matchesCardName('Junior', ['Zevo Oskarel', 'Junior'])).toBe(true);
    const evaluation = { accepted_answers: ['Tamas Varnik'], display_answer: { en: 'Tamas Varnik' } };
    expect(matchesAccepted('Tamas Varnk', evaluation)).toBe(true);
    expect(matchesAccepted('Tomas Varnik', evaluation)).toBe(false);
  });
});
