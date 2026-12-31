import { expect, it } from 'vitest';
import { NameHolders } from '../../src/core/name-holders.js';
import { letterCount, PackedTexts } from '../../src/core/packed-texts.js';

const seeded = (seed: number) => () => (seed = (seed * 48271) % 2147483647) / 2147483647;
const PARTS = ['va', 'lor', 'ken', 'é', 'ßt', 'ша', 'ლი', 'نا', '𝔸', ' ', 'o', 'a'];
const texts = (random: () => number, most = 4) => () => Array.from({ length: 1 + Math.floor(random() * most) }, () => PARTS[Math.floor(random() * PARTS.length)]!).join('');

it('NameHolders says what a plain map of lists says, however many names it grows to', () => {
  const random = seeded(5);
  const text = texts(random);
  const holders = new NameHolders();
  const plain = new Map<string, number[]>();
  for (let player = 0; player < 6_000; player += 1) {
    for (let n = 0; n < 3; n += 1) {
      const name = text();
      holders.add(name, player);
      const list = plain.get(name);
      if (!list) plain.set(name, [player]);
      else if (list[list.length - 1] !== player) list.push(player);
    }
  }
  expect([...holders.keys()]).toEqual([...plain.keys()]);
  for (const [name, list] of plain) expect(holders.get(name)).toEqual(list);
  for (let n = 0; n < 5_000; n += 1) {
    const name = text() + text();
    expect(holders.has(name)).toBe(plain.has(name));
    expect(holders.get(name)).toEqual(plain.get(name));
  }
  holders.trim();
  holders.add('added after the trim', 7);
  holders.add('added after the trim', 8);
  expect(holders.get('added after the trim')).toEqual([7, 8]);
  for (const [name, list] of plain) expect([...holders.at(holders.idOf(name))]).toEqual(list);
  expect(holders.idOf('nobody at all')).toBe(-1);
  expect([...holders.at(holders.idOf('nobody at all'))]).toEqual([]);
  holders.add('', 1);
  expect(holders.get('')).toBeUndefined();
});

it('a list handed out is the caller\'s own', () => {
  const holders = new NameHolders();
  holders.add('vord', 1);
  holders.add('vord', 2);
  (holders.get('vord') as number[]).push(9);
  expect(holders.get('vord')).toEqual([1, 2]);
  const empty = new NameHolders().trim();
  empty.add('vord', 1);
  empty.add('vord', 2);
  expect(empty.get('vord')).toEqual([1, 2]);
});

it('PackedTexts keeps, orders and compares texts as strings do', () => {
  const text = texts(seeded(9));
  const sorted = Array.from({ length: 4_000 }, text).concat('', 'x'.repeat(3_000)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const none = PackedTexts.of([]);
  expect([none.push('abc'), none.at(0), none.size]).toEqual([0, 'abc', 1]);
  const packed = PackedTexts.of(sorted);
  expect(packed.size).toBe(sorted.length);
  sorted.forEach((held, i) => expect(packed.at(i)).toBe(held));
  for (const part of ['', 'v', 'or', 'va lor', 'ლი', '𝔸'.slice(1), 'nowhere']) expect(packed.including(part)).toEqual(sorted.flatMap((held, i) => (held.includes(part) ? [i] : [])));
  for (let n = 0; n < 500; n += 1) {
    const asked = text();
    const from = sorted.findIndex((held) => held >= asked);
    expect(packed.firstFrom(asked)).toBe(from === -1 ? sorted.length : from);
    const i = Math.min(packed.firstFrom(asked), sorted.length - 1);
    expect(packed.startsWith(i, asked)).toBe(sorted[i]!.startsWith(asked));
    expect(packed.is(i, asked)).toBe(sorted[i] === asked);
  }
});

it('maybeNear never says no to a text within that many slips, and leaves the count as it was', () => {
  const random = seeded(3);
  const text = texts(random, 6);
  for (let n = 0; n < 5_000; n += 1) {
    const name = text();
    let slipped = [...name].join('');
    const slips = 1 + Math.floor(random() * 2);
    for (let s = 0; s < slips; s += 1) {
      const at = Math.floor(random() * slipped.length);
      const kind = Math.floor(random() * 4);
      if (kind === 0) slipped = slipped.slice(0, at) + slipped.slice(at + 1);
      else if (kind === 1) slipped = `${slipped.slice(0, at)}q${slipped.slice(at)}`;
      else if (kind === 2) slipped = `${slipped.slice(0, at)}z${slipped.slice(at + 1)}`;
      else slipped = slipped.slice(0, at) + (slipped[at + 1] ?? '') + (slipped[at] ?? '') + slipped.slice(at + 2);
    }
    const letters = letterCount(slipped);
    expect(PackedTexts.of([name]).maybeNear(0, letters, slips)).toBe(true);
    PackedTexts.of(['wholly other']).maybeNear(0, letters, slips);
    expect(letters).toEqual(letterCount(slipped));
  }
  expect(PackedTexts.of(['kenlor']).maybeNear(0, letterCount('vastopb'), 2)).toBe(false);
});
