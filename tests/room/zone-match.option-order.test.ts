import { describe, expect, it, vi } from 'vitest';
import { answerTag } from '../../src/modules/room/games/zone-match/zone-match.answer-check.js';
import { zoneBotInternals } from '../../src/modules/room/games/zone-match/zone-match.bot.js';
import { applyCommand, itemAnswers, optionOrder, startMatch, tick, viewOf, zoneMatchPackSchema, type ZoneMatchContent, type ZoneMatchState } from '../../src/modules/room/games/zone-match/zone-match.engine.js';
import { packFaults } from '../../src/modules/room/games/zone-match/zone-match.pack-check.js';
import { zoneMatchRoomEngine } from '../../src/modules/room/games/zone-match/zone-match.room.js';
import { ROOM_LOCALES } from '../../src/modules/room/room.types.js';

const { ids, crowd } = vi.hoisted(() => ({ ids: Array.from({ length: 16 }, (_, i) => `cat${i}`), crowd: vi.fn() }));
vi.mock('../../src/modules/room/games/zone-match/zone-match.categories.js', () => ({
  zoneCategoryCatalog: { get: async () => ({ categories: ids.map((id) => ({ id })), merged: null, ready: true, choosable: true, dealable: ids }) },
  zoneDealableIdsDirect: async () => ids,
}));
vi.mock('../../src/modules/room/room.item-crowd.js', async (original) => ({ ...(await original<object>()), itemCrowds: crowd }));

// Invented content: the stored right option is always the first, as lopsided as a pool can be.
const text = (en: string) => Object.fromEntries(ROOM_LOCALES.map((l) => [l, l === 'en' ? en : `${en} (${l})`]));
const place = (option: Record<string, string>) => 'WXYZ'.indexOf(option.en.at(-1)!);
const pick = async (_wanted: unknown, tag?: string, opts?: { categories?: string[] | null }) => (opts?.categories ?? ids).flatMap((id) => (tag === 'mcq'
  ? Array.from({ length: 10 }, (_, n) => ({ item_id: `${id}-q${n}`, difficulty: 'easy', seen_at: null, payload: { category: { id, name: text(id), imageUrl: null, icon: null }, prompt: text(`Q${n} ${id}`), options: ['W', 'X', 'Y', 'Z'].map((o) => text(`${id} ${n} ${o}`)), correctIndex: 0 } }))
  : Array.from({ length: 4 }, (_, n) => ({ item_id: `${id}-n${n}`, difficulty: 'easy', seen_at: null, payload: { category: { id }, kind: 'invented', source: 'Invented', prompt: text(`N${n} ${id}`), unit: text('units'), value: 5, precision: 0 } }))));
const deal = async (): Promise<ZoneMatchContent> =>
  zoneMatchPackSchema.parse((await zoneMatchRoomEngine.deal(pick as never, null, 2, { locales: ['en'], unknownLocale: false, maxVersion: 6 }))!.content);
/** Runs a match to its first open question. */
const toQuestion = (content: ZoneMatchContent): ZoneMatchState => {
  let s = startMatch(2, content, 0);
  while (!s.match.mcq) s = tick(s, content, s.deadline);
  return s;
};

describe('Kick Off shows the options in an order of the match’s own', () => {
  it('every place is right about as often, and the right text stays the right text', async () => {
    const at = [0, 0, 0, 0];
    for (let i = 0; i < 30; i += 1) {
      for (const q of (await deal()).mcqs) {
        at[q.correctIndex] += 1;
        expect(place(q.options[q.correctIndex])).toBe(0);
        expect(optionOrder(q)).toEqual(q.options.map(place));
      }
    }
    const all = at.reduce((a, b) => a + b, 0);
    for (const n of at) expect(Math.abs(n / all - 0.25)).toBeLessThan(0.04);
  });

  it('is a sound pack, the same at every reading, with the same order in every language and for both seats', async () => {
    const content = await deal();
    expect(packFaults(content, 'draft').filter((f) => !f.includes('language'))).toEqual([]);
    expect(zoneMatchPackSchema.parse(JSON.parse(JSON.stringify(content)))).toEqual(content);
    const s = toQuestion(content);
    const asked = content.mcqs.find((q) => q.id === s.match.mcq!.question.id)!;
    for (const seat of [0, 1]) for (const locale of ROOM_LOCALES) {
      const view = viewOf(s, content, seat, locale);
      expect(view.question!.options).toEqual(asked.options.map((o) => o[locale]));
      expect(view.match.mcq!.question.correctIndex).toBe(-1);
      expect([0, 1, 2, 3].filter((i) => answerTag(view.tapCheck!.salt, i) === view.tapCheck!.tag)).toEqual([asked.correctIndex]);
      // The stored places are not sent: they say nothing about the answer, but they are nobody's business.
      expect(JSON.stringify(view)).not.toContain('"#"');
    }
  });

  it('judges the tap by what was on screen, reveals that option, and counts it at its stored place', async () => {
    const content = await deal();
    let s = toQuestion(content);
    const asked = content.mcqs.find((q) => q.id === s.match.mcq!.question.id)!;
    const wrong = [0, 1, 2, 3].find((i) => i !== asked.correctIndex)!;
    const { key } = s.match.mcq!;
    const now = s.match.mcq!.startedAt + 100;
    s = applyCommand(s, content, 0, { type: 'answer', key, index: asked.correctIndex }, now).state;
    s = applyCommand(s, content, 1, { type: 'answer', key, index: wrong }, now).state;
    while (s.match.battleStep === 'mcq') s = tick(s, content, s.deadline);
    expect(viewOf(s, content, 0, 'en').match.mcq!.question.correctIndex).toBe(asked.correctIndex);
    while (!s.answers) s = tick(s, content, s.deadline);
    expect(itemAnswers(s, content)).toEqual([
      { itemId: asked.id, seat: 0, pick: 0 },
      { itemId: asked.id, seat: 1, pick: place(asked.options[wrong]) },
    ]);
  });

  it('a match dealt before the shuffle keeps its places', () => {
    expect(optionOrder({ options: [text('a W'), text('a X'), text('a Y'), text('a Z')] })).toEqual([0, 1, 2, 3]);
  });

  it('a computer player reads the crowd by option, not by place', async () => {
    const content = await deal();
    crowd.mockImplementation(async (_game: string, items: string[]) => new Map(items.map((itemId) => [itemId, { itemId, difficulty: 'easy', options: [0.6, 0.3, 0.1, 0], guess: null }])));
    const mind = await zoneBotInternals.mindOf(content, 'bot');
    for (const q of content.mcqs) expect(mind.crowd.get(q.id)!.options).toEqual(q.options.map((o) => [0.6, 0.3, 0.1, 0][place(o)]));
  });
});
