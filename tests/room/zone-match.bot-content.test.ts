import { afterEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

vi.mock('../../src/modules/footballers/footballers.russian.js', async (original) => ({ ...(await original<object>()), activeRussianVersion: async () => null }));
vi.mock('../../src/modules/footballers/footballers.greek.js', async (original) => ({ ...(await original<object>()), activeGreekVersion: async () => null }));

const { roomRepo } = await import('../../src/modules/room/room.repo.js');
const { roomService } = await import('../../src/modules/room/room.service.js');
const { startMatch, zoneMatchPackSchema } = await import('../../src/modules/room/games/zone-match/zone-match.engine.js');

// Invented content only (the repo is public).
const text = (t: string) => ({ en: t });
const categories = Array.from({ length: 12 }, (_, i) => ({ id: `cat${i}`, name: text(`Category ${i}`), imageUrl: null, icon: null }));
const mcqs = categories.flatMap((c) =>
  Array.from({ length: 10 }, (_, n) => ({ id: `${c.id}-q${n}`, categoryId: c.id, prompt: text(`Made-up ${n} of ${c.id}`), options: [text('a'), text('b'), text('c'), text('d')], correctIndex: n % 4 })));
const content = zoneMatchPackSchema.parse({
  seed: 4242, categories, mcqs, fallback: mcqs.slice(0, 20).map((q) => q.id),
  numerics: Array.from({ length: 8 }, (_, i) => ({ id: `n${i}`, prompt: text(`Invented number ${i}?`), unit: text('units'), value: 10 + i * 7, step: 1, precision: 0 })),
  rules: { counters: false, downsides: false, attackerWinsTies: false, energy: false, hiddenLoadouts: false, bicycle: 'comeback' },
});

function liveMatch(id: string) {
  const row = { id, game: 'zone_match', engine_version: 2, lobby_id: null, status: 'active', state_version: 1, phase_token: 1, result: null, has_content: true, phase_deadline_at: null, state: startMatch(2, content, Date.now()), now: new Date() };
  const seats = ['person', 'bot'].map((user_id, seat) => ({
    user_id, seat, slot: seat, admitted: true, active: true, connected: true, presence_gen: 1, absence_used_ms: 0, is_guest: false, is_ai: false, locale: 'en',
    absent_since: null, absence_deadline_at: null, ready_at: new Date(), left_at: null, nickname: user_id, avatar_url: null, avatar_customization: null,
  }));
  vi.spyOn(roomRepo, 'getMatch').mockImplementation(async () => row as never);
  vi.spyOn(roomRepo, 'seats').mockImplementation(async () => seats as never);
  return vi.spyOn(roomRepo, 'getContent').mockImplementation(async () => structuredClone(content) as never);
}

describe('the questions of a live match, for the computer player', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('are in memory once it has looked at the match, however often it looks', async () => {
    const read = liveMatch('00000000-0000-4000-8000-00000000aa01');
    expect(roomService.liveContent('00000000-0000-4000-8000-00000000aa01')).toBeNull();
    for (let step = 0; step < 5; step += 1) {
      await roomService.snapshot('00000000-0000-4000-8000-00000000aa01', 'bot');
      expect(roomService.liveContent('00000000-0000-4000-8000-00000000aa01')).toEqual(content);
    }
    expect(read).toHaveBeenCalledTimes(1);
  });
});
