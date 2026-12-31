import { describe, expect, it } from 'vitest';
import { asksTheSame, printOf, repeatsAmong, sharedAnswers, type Print } from '../../src/modules/sky-shot/sky-shot.repeats.js';

// Invented places only.
const LANDS = ['Alvora', 'Brenmark', 'Corvia', 'Dunmere', 'Estovar', 'Feldan', 'Gorland', 'Hestia', 'Ilmar', 'Jorvena', 'Keldor', 'Lumria', 'Mossford', 'Nerova', 'Ostrana', 'Pellin', 'Quorin', 'Ravenna Isle', 'Sorvik', 'Tarn'];
const q = (id: string, en: string, names: string[], alt: (n: string) => string[] = () => []) => printOf(id, { question: { en }, answers: names.map((n) => ({ name: { en: n, ka: `ka ${n}` }, alt: alt(n) })) });
/** Every word counts the same: the rare ones of a real library do not matter here. */
const plain = () => 1;

describe('the same question under another id', () => {
  it('knows it by nearly equal answers, whatever the words', () => {
    const a = q('scored-against', 'Name a land Osric Vane has scored against', LANDS);
    const b = q('victims', 'Vane put the ball past half the globe! Which side conceded?', [...LANDS.slice(1), 'Umbria Vale']);
    expect(sharedAnswers(a, b)).toEqual([0.95, 0.95]);
    expect(asksTheSame(a, b, plain)).toBe(true);
  });
  it('knows most of a list with the same wording, also when the names are written another way', () => {
    const balls = LANDS.slice(0, 12);
    const wide = q('tournament-ball', 'Name an official Lantern Cup or Harbour Cup ball', [...balls, 'Zephyr', 'Yonder', 'Xylo', 'Wisp', 'Vale']);
    const narrow = q('cup-ball', 'Name an official Lantern Cup match ball', balls.map((n) => `Tidal ${n}`), (n) => [n.replace('Tidal ', '')]);
    expect(sharedAnswers(wide, narrow)).toEqual([12 / 17, 1]);
    expect(asksTheSame(wide, narrow, plain)).toBe(true);
  });
  it('lets two questions about lands pass that share two in three answers and ask something else', () => {
    const top = q('top-four', 'Name a national side that finished in the top four of a Lantern Cup', LANDS.slice(0, 15));
    const beat = q('beat-dunmere', 'Little Tarn sent Dunmere home! Which other side won against them?', LANDS.slice(5, 20));
    expect(sharedAnswers(top, beat)).toEqual([10 / 15, 10 / 15]);
    expect(asksTheSame(top, beat, plain)).toBe(false);
  });
  it('a short list inside a long one is not the same question, and a handful of answers says too little', () => {
    expect(asksTheSame(q('finalists', 'Lost a final', LANDS.slice(0, 8)), q('semi', 'Reached the last four', LANDS), plain)).toBe(false);
    expect(asksTheSame(q('a', 'Who won the Lantern Cup twice', LANDS.slice(0, 4)), q('b', 'Which land has a red flag', LANDS.slice(0, 4)), plain)).toBe(false);
  });
  it('the same words are the same question, and another season is another one', () => {
    expect(asksTheSame(q('a', 'Name a land by the sea!', LANDS.slice(0, 9)), q('b', 'Name a land by the sea', LANDS.slice(11)), plain)).toBe(true);
    expect(asksTheSame(q('a', 'Who won the Lantern Cup twice', LANDS.slice(0, 3)), q('b', 'Which land won the Lantern Cup twice', LANDS.slice(0, 3)), plain)).toBe(true);
    expect(asksTheSame(q('a', 'Name a side of the 2010 Moon League', LANDS), q('b', 'Name a side of the 2015 Moon League', [...LANDS.slice(3), 'Umbria', 'Vale', 'Wisp']), plain)).toBe(false);
    expect(asksTheSame(q('a', 'Vane struck in the 7-1. Whom did he beat?', LANDS), q('b', 'Whom did the scorer of 1954 beat?', LANDS), plain)).toBe(true);
  });
  it('leaves out what a day, a show or an earlier candidate asks, and says which', async () => {
    const asked = [{ print: q('old', 'Name a land', LANDS), day: '2027-01-02', show: null }, { print: q('shown', 'Name a harbour', LANDS.slice(0, 6).map((n) => `${n} Quay`)), day: null, show: '2026-12-14' }];
    const other = (id: string, x: string): Print => q(id, `Name a ${x}`, LANDS.map((n) => `${n} ${x}`));
    const found = await repeatsAmong([q('new-id', 'Which land?', LANDS), q('shown', 'reworded', ['a1', 'b2', 'c3', 'd4', 'e5']), other('tower', 'Tower'), other('tower-2', 'Tower'), other('mill', 'Mill')], asked);
    expect([...found].map(([id, a]) => [id, a.print.id, a.day ?? a.show])).toEqual([['new-id', 'old', '2027-01-02'], ['shown', 'shown', '2026-12-14'], ['tower-2', 'tower', null]]);
  });
});
