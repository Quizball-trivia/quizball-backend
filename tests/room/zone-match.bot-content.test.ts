import { afterEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

vi.mock('../../src/modules/footballers/footballers.russian.js', async (original) => ({ ...(await original<object>()), activeRussianVersion: async () => null }));
vi.mock('../../src/modules/footballers/footballers.greek.js', async (original) => ({ ...(await original<object>()), activeGreekVersion: async () => null }));

// What the computer player looks its match's questions up by: names the content it was given.
const itemCrowds = vi.hoisted(() => vi.fn(async (_game: string, _ids: readonly string[]) => new Map()));
vi.mock('../../src/modules/room/room.item-crowd.js', async (original) => ({ ...(await original<object>()), itemCrowds }));
vi.mock('../../src/modules/room/games/zone-match/zone-match.knowledge.js', async (original) => ({ ...(await original<object>()), topicLeans: async () => ({}) }));

const { roomRepo } = await import('../../src/modules/room/room.repo.js');
const { roomService } = await import('../../src/modules/room/room.service.js');
// The driver loads this on its first step; loaded here, it is not part of a test's time.
await import('../../src/realtime/services/room-realtime.service.js');
const { startZoneMatchBot, zoneBotDrivers } = await import('../../src/modules/room/games/zone-match/zone-match.bot.js');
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
  afterEach(() => {
    for (const [id, d] of zoneBotDrivers) { if (d.timer) clearTimeout(d.timer); zoneBotDrivers.delete(id); }
    vi.useRealTimers();
    vi.restoreAllMocks();
    itemCrowds.mockClear();
  });

  it('are in memory once it has looked at the match, however often it looks', async () => {
    const read = liveMatch('00000000-0000-4000-8000-00000000aa01');
    expect(roomService.liveContent('00000000-0000-4000-8000-00000000aa01')).toBeNull();
    for (let step = 0; step < 5; step += 1) {
      await roomService.snapshot('00000000-0000-4000-8000-00000000aa01', 'bot');
      expect(roomService.liveContent('00000000-0000-4000-8000-00000000aa01')).toEqual(content);
    }
    expect(read).toHaveBeenCalledTimes(1);
  });

  // The first read fills the memory; any later one gets other questions, so the two cannot be mistaken for each other.
  const stored = { ...content, mcqs: content.mcqs.map((q) => ({ ...q, id: `stored-${q.id}` })) };
  const idsGiven = () => itemCrowds.mock.calls[0]![1];

  async function playSteps(id: string) {
    const read = liveMatch(id);
    read.mockImplementationOnce(async () => structuredClone(content) as never).mockImplementation(async () => structuredClone(stored) as never);
    vi.useFakeTimers();
    startZoneMatchBot({} as never, id, 'bot');
    await vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
      expect(vi.mocked(roomRepo.getMatch).mock.calls.length).toBeGreaterThanOrEqual(4);
      expect(itemCrowds).toHaveBeenCalledTimes(1);
    }, { timeout: 10_000 });
    return read;
  }

  it('are the ones it plays from, without reading them again', async () => {
    const read = await playSteps('00000000-0000-4000-8000-00000000aa02');
    expect(idsGiven()).toContain('cat0-q0');
    expect(idsGiven()).not.toContain('stored-cat0-q0');
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('are read from the database when this server does not have them in memory', async () => {
    vi.spyOn(roomService, 'liveContent').mockReturnValue(null);
    const read = await playSteps('00000000-0000-4000-8000-00000000aa03');
    expect(idsGiven()).toContain('stored-cat0-q0');
    expect(read.mock.calls.length).toBeGreaterThan(1);
  });
});
