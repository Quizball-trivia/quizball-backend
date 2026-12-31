import { expect, it } from 'vitest';
import '../setup.js';
import { FootballGridPlayerSpellings, FootballGridSpellingsMap } from '../../src/modules/football-grid/football-grid-spellings.js';
import { FootballGridNameIndex, footballGridMatchKey } from '../../src/modules/football-grid/football-grid.answer-resolver.js';
import type { FootballGridAliasRecord } from '../../src/modules/football-grid/football-grid.types.js';

const row = (id: string, alias: string, normalizedAlias: string, locale: FootballGridAliasRecord['locale'] = 'en'): FootballGridAliasRecord =>
  ({ id, playerId: 'p1', alias, normalizedAlias, locale, acceptancePolicy: 'unique_only' });

it('tells a footballer\'s spellings as they were given, and the same objects every time', () => {
  const rows = [row('a1', 'Pím Vord', 'pim vord'), row('a2', 'vord', 'vord'), row('a3', 'ვორდი', 'ვორდი', 'ka')];
  const map = new FootballGridSpellingsMap();
  map.add(new FootballGridPlayerSpellings('p1', rows));
  expect(map.get('p1')).toEqual(rows);
  expect(map.get('p1')).toBe(map.get('p1'));
  expect(map.get('p1')![0]).toBe([...map][0]![1][0]);
  expect([map.get('p2'), map.has('p1'), map.has('p2'), map.size, [...map.keys()]]).toEqual([undefined, true, false, 1, ['p1']]);
});

it('tells a spelling with any character in it as it was, and no other', () => {
  const texts = ['pim\u0001vord', 'pim\u0002vord', '"', '\\', '[1,"x"]', '', '\n', '𝔸\ud800', '0'];
  const rows = texts.flatMap((text, i) => [row(`a${i}`, text, text), row(`b${i}`, text, 'vord'), row(`c${i}`, 'Vord', text)]);
  expect(new FootballGridPlayerSpellings('p1', rows).records).toEqual(rows);
  for (const one of rows) expect(new FootballGridPlayerSpellings('p1', [one]).records).toEqual([one]);
  for (const a of rows) for (const b of rows) {
    const same = a.alias === b.alias && a.normalizedAlias === b.normalizedAlias;
    expect(new FootballGridPlayerSpellings('p1', [a]).spelledLike(new FootballGridPlayerSpellings('p1', [b]))).toBe(same);
  }
});

it('takes two lists\' spellings for the same whatever their ids, also after they were read', () => {
  const one = new FootballGridPlayerSpellings('p1', [row('a1', 'Vord', 'vord')]);
  const other = new FootballGridPlayerSpellings('p1', [row('b7', 'Vord', 'vord')]);
  expect(one.records[0]!.id).toBe('a1');
  expect(one.spelledLike(other)).toBe(true);
  for (const changed of [row('a1', 'vord', 'vord'), row('a1', 'Vord', 'vorda'), row('a1', 'Vord', 'vord', 'ka')]) expect(one.spelledLike(new FootballGridPlayerSpellings('p1', [changed]))).toBe(false);
  expect(one.spelledLike(new FootballGridPlayerSpellings('p1', [row('a1', 'Vord', 'vord'), row('a2', 'Vord', 'vord')]))).toBe(false);
});

it('the index tells each name with its holders, in the order they came, each once', () => {
  const index = new FootballGridNameIndex();
  const names: Array<[string, string]> = [['p1', 'pim vord'], ['p2', 'pim vord'], ['p1', 'pim vord'], ['p3', 'pim  vord'], ['p2', 'vord'], ['p4', '-']];
  const plain = new Map<string, Array<{ playerId: string; raw: string }>>();
  for (const [playerId, raw] of names) {
    index.add(playerId, raw);
    const key = footballGridMatchKey(raw);
    if (!key) continue;
    const held = plain.get(key) ?? plain.set(key, []).get(key)!;
    if (!held.some((one) => one.playerId === playerId && one.raw === raw)) held.push({ playerId, raw });
  }
  const same = () => {
    expect(index.size).toBe(plain.size);
    for (const [key, held] of plain) expect(index.get(key)).toEqual(held);
    expect([...index.holders()]).toEqual([...plain.values()].flat());
    expect(index.get('nobody')).toBeUndefined();
  };
  same();
  index.finish();
  same();
  index.add('p2', 'vord');
  same();
  index.add('p5', 'vord');
  plain.get('vord')!.push({ playerId: 'p5', raw: 'vord' });
  same();
});
