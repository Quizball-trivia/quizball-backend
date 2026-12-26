import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installFootballerNames } from '../../src/modules/footballers/footballers.names.js';
import { resolvePassChainPlayer } from '../../src/modules/daily-challenges/pass-chain.resolve.js';
import { matchesCardName } from '../../src/modules/partners/games/card-detective/cd-partner.rules.js';
import { buildDirectory, judge, type TenableEntity } from '../../src/modules/tenable/tenable.identify.js';
import { matchesAccepted } from '../../src/modules/weekend-league/wl-live-engine.js';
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

describe('the partners’ Card Detective and the Monday show', () => {
  it('take a slip in the name, never another known footballer', () => {
    expect(matchesCardName('Varnk', ['Tamas Varnik', 'Varnik'])).toBe(true);
    expect(matchesCardName('Tomas Varnik', ['Tamas Varnik'])).toBe(false);
    expect(matchesCardName('Mos', ['Teo Arlan Moss', 'Moss'])).toBe(true);
    expect(matchesCardName('Mikkel', ['Mikael'])).toBe(false);
    for (const only of ['jr', 'Junior', 'ჟუნიორი']) expect(matchesCardName(only, ['Zevo Junior', 'Zev Jr', 'ზევო ჟუნიორი'])).toBe(false);
    expect(matchesCardName('Junior', ['Zevo Oskarel', 'Junior'])).toBe(true);
    const evaluation = { accepted_answers: ['Tamas Varnik'], display_answer: { en: 'Tamas Varnik' } };
    expect(matchesAccepted('Tamas Varnk', evaluation)).toBe(true);
    expect(matchesAccepted('Tomas Varnik', evaluation)).toBe(false);
  });
});
