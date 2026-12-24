import { describe, expect, it } from 'vitest';
import { aliasesIn, mergeAliases } from '../../src/modules/tenable/tenable.aliases.js';
import { listProblems, tenableListSchema } from '../../src/modules/tenable/tenable.content.js';
import { buildDirectory, judge, withRussian, type TenableEntity } from '../../src/modules/tenable/tenable.identify.js';
import { TENABLE_MATCHER_VERSION } from '../../src/modules/tenable/tenable.identify.js';

// Invented countries and footballers only: the repository is public.
const E = (eid: string, name: string, fame = 50, aliases: string[] = []): TenableEntity => ({ eid, name, known: name, fame, aliases, qualifier: null });
const NATIONS = [
  E('new', 'Republic of Marovia', 60, ['Marovia']), E('old', 'Marovia', 55), E('union', 'Marovian Union', 40, ['Unión Marovia']),
  E('north', 'Norland'), E('other', 'Sudland'),
];
const nations = buildDirectory('nation', 'rel', NATIONS);
const none = new Set<number>();
const LIST = [{ eid: 'new', also: ['old', 'union'] }, { eid: 'north' }];

describe('a slot that stands for more than one record', () => {
  it('takes the earlier country as the listed one, by name and by a pick', () => {
    expect(judge(nations, [{ eid: 'new' }, { eid: 'north' }], none, 'Marovian Union')).toEqual({ kind: 'wrong', eid: 'union' });
    expect(judge(nations, LIST, none, 'Marovian Union')).toEqual({ kind: 'right', slot: 0, eid: 'new' });
    expect(judge(nations, LIST, none, 'Marovia', 'old')).toEqual({ kind: 'right', slot: 0, eid: 'new' });
  });

  it('reads a name both records carry as the slot, and only once', () => {
    expect(nations.identify('Marovia').kind).toBe('ambiguous');
    expect(judge(nations, LIST, none, 'Marovia')).toEqual({ kind: 'right', slot: 0, eid: 'new' });
    expect(judge(nations, LIST, new Set([0]), 'Marovia')).toEqual({ kind: 'repeat', slot: 0, eid: 'new' });
    expect(judge(nations, LIST, new Set([0]), 'Marovian Union')).toEqual({ kind: 'repeat', slot: 0, eid: 'new' });
  });

  it('keeps every other country wrong', () => {
    expect(judge(nations, LIST, none, 'Sudland')).toEqual({ kind: 'wrong', eid: 'other' });
  });

  it('is checked as content: every record in the release, none named twice', () => {
    const slots = Array.from({ length: 10 }, (_, i) => ({ eid: `s${i}`, figure: { value: 10 - i, unit: 'goals' as const } }));
    const text = { en: 'Invented', es: 'Inventada', ka: 'გამოგონილი', tr: 'Uydurma' };
    const list = (also: string[]) => ({
      id: 'invented', kind: 'nation', release: 'rel', matcher: TENABLE_MATCHER_VERSION, tier: 'easy', topicKey: 'invented', title: text, note: null, asOf: null,
      slots: slots.map((slot, i) => (i === 0 ? { ...slot, also } : slot)),
    });
    expect(tenableListSchema.safeParse(list(['old'])).success).toBe(true);
    expect(tenableListSchema.safeParse(list(['s3'])).success).toBe(false);
    expect(tenableListSchema.safeParse(list([])).success).toBe(false);
    const directory = buildDirectory('nation', 'rel', slots.map((slot, i) => E(slot.eid, `Invented${'abcdefghij'[i].repeat(5)}`)));
    expect(listProblems(tenableListSchema.parse(list(['gone'])), directory)).toEqual(['slot 1: gone is not in the release']);
  });
});

describe('a well-known name of the list against a namesake nobody knows', () => {
  const people = buildDirectory('player', 'rel', [
    E('star', 'Tarin Orlenko', 80), E('dust', 'Pavo Orlanko', 5), E('dust2', 'Milo Orlanko', 4), E('mid', 'Ivo Orlinko', 45), E('kid', 'Dario Bekman', 3),
  ]);
  it('one wrong letter still means the star, even when it is the name of others', () => {
    expect(judge(people, ['star'], none, 'Orlanko')).toMatchObject({ kind: 'right', eid: 'star' });
  });
  it('a name people do know stays its own holder', () => {
    expect(judge(people, ['star'], none, 'Orlinko')).toEqual({ kind: 'wrong', eid: 'mid' });
  });
  it('a found star, a listed nobody and another name change nothing', () => {
    expect(judge(people, ['star'], new Set([0]), 'Orlanko').kind).toBe('wrong');
    expect(judge(people, ['star', 'dust'], none, 'Pavo Orlanko')).toMatchObject({ kind: 'right', eid: 'dust' });
    expect(judge(people, ['star'], none, 'Bekman')).toEqual({ kind: 'wrong', eid: 'kid' });
  });
  it('one letter between two countries is another country', () => {
    const near = buildDirectory('nation', 'rel', [E('a', 'Norland', 80), E('b', 'Norlind', 5)]);
    expect(judge(near, ['a'], none, 'Norlind')).toEqual({ kind: 'wrong', eid: 'b' });
  });
});

describe('pinned country names in other scripts', () => {
  const merged = mergeAliases(NATIONS, [{ eid: 'north', aliases: ['Норляндия', 'Terra do Norte'] }]);
  it('are handed to the directory of their script', () => {
    expect(aliasesIn('nation', merged[3], 'cyrillic')).toEqual(['Норляндия']);
    expect(aliasesIn('nation', merged[3], 'greek')).toEqual([]);
    expect(aliasesIn('player', merged[3], 'cyrillic')).toEqual([]);
    const russian = buildDirectory('nation', 'rel', merged.map((e) => ({ ...E(e.eid, `Страна${{ new: 'а', old: 'б', union: 'в', north: 'г', other: 'д' }[e.eid]}`), aliases: aliasesIn('nation', e, 'cyrillic') })), 'cyrillic');
    expect(judge(withRussian(buildDirectory('nation', 'rel', merged), russian), LIST, none, 'Норляндия')).toMatchObject({ kind: 'right', eid: 'north' });
  });
});
