import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { applyCommand, itemAnswers, startMatch, tick, viewOf, withOptionOrder, zoneMatchPackSchema, type ZoneMatchContent, type ZoneMatchState } from '../../src/modules/room/games/zone-match/zone-match.engine.js';
import { ROOM_LOCALES } from '../../src/modules/room/room.types.js';

/**
 * While a new build goes out, servers of the build before it finish the matches they serve, and a match can pass from
 * one to the other in both directions. zone-match.old-server-state.json is a state as the build of 22 December 2026
 * (before options were shuffled) stored it: the first question is open and seat 0 tapped the third option. Invented content.
 */
const oldState = (correctIndex: number): ZoneMatchState => {
  const state = JSON.parse(readFileSync(new URL('./zone-match.old-server-state.json', import.meta.url), 'utf8')) as ZoneMatchState;
  state.match.mcq!.question.correctIndex = correctIndex as 0;
  return state;
};
/** That build's own question schema, copied: it refuses fields it does not know. */
const oldQuestion = z.object({
  id: z.string().min(1).max(64), categoryId: z.string().min(1).max(64), prompt: z.record(z.string().max(400)),
  options: z.array(z.record(z.string().max(400))).length(4), correctIndex: z.number().int().min(0).max(3),
}).strict();

const text = (en: string) => Object.fromEntries(ROOM_LOCALES.map((l) => [l, l === 'en' ? en : `${en} (${l})`]));
const ids = Array.from({ length: 12 }, (_, i) => `cat${i}`);
const oldPack: ZoneMatchContent = zoneMatchPackSchema.parse({
  seed: 7,
  categories: ids.map((id) => ({ id, name: text(id), imageUrl: null, icon: null })),
  mcqs: ids.flatMap((id) => [0, 1, 2].map((n) => ({ id: `${id}-q${n}`, categoryId: id, prompt: text(`Q${n} ${id}`), options: ['W', 'X', 'Y', 'Z'].map((o) => text(`${id} ${n} ${o}`)), correctIndex: n }))),
  fallback: ids.map((id) => `${id}-q0`),
  numerics: Array.from({ length: 6 }, (_, n) => ({ id: `n${n}`, prompt: text(`N${n}`), unit: text('units'), value: 5, step: 1, precision: 0 })),
  rules: { counters: false, downsides: false, attackerWinsTies: false, energy: false, hiddenLoadouts: false, bicycle: 'comeback' },
});
const ORDER = [2, 0, 3, 1];
const newPack: ZoneMatchContent = { ...oldPack, mcqs: oldPack.mcqs.map((q) => withOptionOrder(q, ORDER)) };

/** Seat 1 taps the right option on a new server, which then closes the question. */
function finishQuestion(state: ZoneMatchState, content: ZoneMatchContent) {
  const { key, question, startedAt } = state.match.mcq!;
  const asked = content.mcqs.find((q) => q.id === question.id)!;
  let s = applyCommand(state, content, 1, { type: 'answer', key, index: asked.correctIndex }, startedAt + 200).state;
  while (s.match.battleStep === 'mcq') s = tick(s, content, s.deadline);
  const shown = viewOf(s, content, 0, 'en');
  const right = shown.question!.options[shown.match.mcq!.question.correctIndex];
  while (!s.answers) s = tick(s, content, s.deadline);
  return { right, answers: itemAnswers(s, content) };
}
const shape = (value: unknown): unknown => (value && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shape(v)])) : Array.isArray(value) ? 'list' : typeof value);

describe('an old and a new server share a Kick Off match', () => {
  it('a new server finishes a match an old one dealt: options where they were, the tap of before counted', () => {
    const { right, answers } = finishQuestion(oldState(0), oldPack);
    expect(right).toBe('cat11 0 W');
    expect(answers).toEqual([{ itemId: 'cat11-q0', seat: 0, pick: 2 }, { itemId: 'cat11-q0', seat: 1, pick: 0 }]);
  });

  it('a new server takes back a match it dealt, after an old one played it: every pick at its stored place', () => {
    const { right, answers } = finishQuestion(oldState(ORDER.indexOf(0)), newPack);
    expect(right).toBe('cat11 0 W');
    expect(answers).toEqual([{ itemId: 'cat11-q0', seat: 0, pick: ORDER[2] }, { itemId: 'cat11-q0', seat: 1, pick: 0 }]);
  });

  it('an old server can read what a new one deals and stores', () => {
    for (const q of newPack.mcqs) expect(oldQuestion.parse(JSON.parse(JSON.stringify(q)))).toEqual(q);
    let s = startMatch(2, newPack, 0);
    while (!s.match.mcq) s = tick(s, newPack, s.deadline);
    s = applyCommand(s, newPack, 0, { type: 'answer', key: s.match.mcq!.key, index: 2 }, s.match.mcq!.startedAt + 100).state;
    expect(shape(JSON.parse(JSON.stringify(s)))).toEqual(shape(oldState(ORDER.indexOf(0))));
  });
});
