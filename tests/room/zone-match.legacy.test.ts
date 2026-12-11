import { describe, expect, it } from 'vitest';
import { zoneMatchPackSchema, type ZoneMatchContent } from '../../src/modules/room/games/zone-match/zone-match.engine.js';
import { zoneMatchFreeV1Engine, zoneMatchPaidV2Engine, zoneMatchRoomEngine } from '../../src/modules/room/games/zone-match/zone-match.room.js';
import { HELPLINES } from '../../src/modules/room/games/zone-match/engine/zoneMatch.cards.js';
import { IDLE, type MatchState } from '../../src/modules/room/games/zone-match/engine/zoneMatch.machine.js';
import { seatView } from '../../src/modules/room/games/zone-match/engine/zoneMatch.view.js';

// Invented content only (the repo is public).
const text = (t: string) => ({ en: t });
const categories = Array.from({ length: 12 }, (_, i) => ({ id: `cat${i}`, name: text(`Category ${i}`), imageUrl: null, icon: null }));
const mcqs = categories.flatMap((c) =>
  Array.from({ length: 10 }, (_, n) => ({ id: `${c.id}-q${n}`, categoryId: c.id, prompt: text(`Question ${n}`), options: [text('a'), text('b'), text('c'), text('d')], correctIndex: n % 4 })));
const content: ZoneMatchContent = zoneMatchPackSchema.parse({
  seed: 9, categories, mcqs, fallback: mcqs.slice(0, 20).map((q) => q.id),
  numerics: Array.from({ length: 8 }, (_, i) => ({ id: `n${i}`, prompt: text(`Number ${i}?`), unit: text('u'), value: i, step: 1, precision: 0 })),
  rules: { counters: false, downsides: false, attackerWinsTies: false, energy: false, hiddenLoadouts: false, bicycle: 'comeback' },
});

describe('a version-1 match finishes under the rules it began with', () => {
  it('starts at the loadout pick, then plays each seat its own cards on a round’s first question', () => {
    const gate = zoneMatchFreeV1Engine.start(2, content, 0);
    expect(gate.phase).toBe('loadout');
    const one = zoneMatchFreeV1Engine.apply(gate, content, 0, { type: 'loadout', cards: ['fifty-fifty'] }, 10).state;
    const both = zoneMatchFreeV1Engine.apply(one, content, 1, { type: 'loadout', cards: ['fog'] }, 20).state;
    expect(both.phase).toBe('match');
    expect(both.match.windowMode).toBe('round');
    expect(both.match.deck.player).toEqual(['fifty-fifty']);
    expect(both.match.deck.opponent).toEqual(['fog']);
  });

  it('a stored version-1 match still at its pick resumes there when its clock runs out (no helplines handed out)', () => {
    const gate = zoneMatchFreeV1Engine.start(2, content, 0);
    const started = zoneMatchFreeV1Engine.tick(gate, content, gate.deadline);
    expect(started.phase).toBe('match');
    expect(started.match.windowMode).toBe('round');
    expect(started.match.deck.player).not.toEqual([...HELPLINES]);
  });

  it('versions 2 and 4 start straight into the match with the helplines, usable on any question', () => {
    for (const engine of [zoneMatchPaidV2Engine, zoneMatchRoomEngine]) {
      const s = engine.start(2, content, 0);
      expect(s.phase).toBe('match');
      expect(s.match.windowMode).toBe('question');
      expect(s.match.deck.player).toEqual([...HELPLINES]);
    }
  });
});

describe('who kicks off stays hidden until the coin toss', () => {
  const at = (stage: MatchState['stage']): MatchState => ({ ...IDLE, stage, kickoff: 'opponent' });
  it('hides it at every stage before the toss, a stored deck reveal included', () => {
    for (const stage of ['idle', 'showdown', 'deckReveal', 'draft', 'categories'] as const) {
      expect(seatView(at(stage), 'player').state.kickoff).toBe('player');
      expect(seatView(at(stage), 'opponent').state.kickoff).toBe('player');
    }
  });
  it('shows it from the toss on', () => {
    for (const stage of ['lineup', 'play', 'shootout', 'fulltime'] as const) {
      expect(seatView(at(stage), 'player').state.kickoff).toBe('opponent');
      expect(seatView(at(stage), 'opponent').state.kickoff).toBe('player');
    }
  });
});
