import { afterEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

const { roomRepo } = await import('../../src/modules/room/room.repo.js');
const { roomService } = await import('../../src/modules/room/room.service.js');
const { startMatch, zoneMatchPackSchema } = await import('../../src/modules/room/games/zone-match/zone-match.engine.js');
const { MATCH_ROUNDS } = await import('../../src/modules/room/games/zone-match/engine/zoneMatch.rules.js');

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

/** The match row and its two seats in memory; the clock is moved to each deadline the room asks to be woken at. */
function room(matchId: string, awayMs: number) {
  let now = 1_000_000;
  const endOfCelebration = now + 5_600;
  const s = startMatch(2, content, now);
  let row: Record<string, unknown> = {
    id: matchId, game: 'zone_match', engine_version: 2, lobby_id: null, status: 'active', state_version: 1, phase_token: 1, result: null, has_content: true,
    phase_deadline_at: new Date(now + awayMs),
    state: {
      ...s, phase: 'match', status: ['in', 'away'], deadline: endOfCelebration,
      match: { ...s.match, stage: 'play', battleStep: 'outcome', advanceAt: endOfCelebration, round: MATCH_ROUNDS - 1, score: { player: 3, opponent: 2 }, outcome: { roundOver: true } },
    },
  };
  let seats = ['a', 'b'].map((user_id, seat) => ({
    user_id, seat, slot: seat, admitted: true, active: true, connected: seat === 0, presence_gen: 1, absence_used_ms: 0, is_guest: false, locale: 'en',
    absent_since: seat ? new Date(now) : null, absence_deadline_at: seat ? new Date(now + awayMs) : null, ready_at: new Date(now), left_at: null,
  }));
  const tx = { savepoint: (work: (sp: unknown) => unknown) => work(tx) };
  vi.spyOn(roomRepo, 'withTx').mockImplementation(async (work) => work(tx as never));
  vi.spyOn(roomRepo, 'getMatch').mockImplementation(async () => ({ ...row, now: new Date(now) }) as never);
  vi.spyOn(roomRepo, 'lockMatch').mockImplementation(async () => ({ ...row, now: new Date(now) }) as never);
  vi.spyOn(roomRepo, 'getContent').mockResolvedValue(content as never);
  vi.spyOn(roomRepo, 'liveMatchForUser').mockImplementation(async () => ({ id: matchId, game: 'zone_match' }) as never);
  vi.spyOn(roomRepo, 'seats').mockImplementation(async () => seats.map((seat) => ({ ...seat })) as never);
  vi.spyOn(roomRepo, 'deactivate').mockImplementation(async (_tx, _id, userId) => { seats = seats.map((seat) => (seat.user_id === userId ? { ...seat, active: false } : seat)); });
  vi.spyOn(roomRepo, 'rebaseAbsences').mockResolvedValue(undefined);
  const markPresent = vi.spyOn(roomRepo, 'markPresent').mockResolvedValue(undefined);
  vi.spyOn(roomRepo, 'saveState').mockImplementation(async (_tx, _id, data) => {
    row = { ...row, state: data.state, phase_deadline_at: data.deadlineAt, phase_token: (row.phase_token as number) + 1 };
    return row as never;
  });
  const finish = vi.spyOn(roomRepo, 'finish').mockImplementation(async (_tx, _row, data) => { row = { ...row, status: data.status, state: data.state }; });
  return {
    finish, markPresent, deadline: () => (row.phase_deadline_at as Date).getTime() - 1_000_000,
    /** The scheduler, a moment late as it always is. */
    async wake() {
      now = Math.max(now, (row.phase_deadline_at as Date).getTime()) + 20;
      const expire = () => roomService.expire(matchId, row.phase_token as number).then(() => true, (error: { code?: string }) => error.code !== 'room_content_unavailable');
      // Like the scheduler: again when the room's content was not there in time (a busy test machine).
      while (!(await expire())) await new Promise((resolve) => { setTimeout(resolve, 100); });
    },
    at(ms: number) { now = 1_000_000 + ms; },
  };
}

describe("a rival whose time to come back runs out during the last goal's celebration", () => {
  afterEach(() => vi.restoreAllMocks());

  it('full time comes when the celebration ends, on the score', async () => {
    const r = room('00000000-0000-4000-8000-000000000001', 200);
    await r.wake();
    expect(r.finish).not.toHaveBeenCalled();
    expect(r.deadline()).toBe(5_600);
    await r.wake();
    expect(r.finish).toHaveBeenCalledOnce();
    expect(r.finish.mock.calls[0]![2]).toMatchObject({ status: 'completed', result: { reason: 'score', standings: [{ userId: 'a', place: 1, withdrawn: false }, { userId: 'b', place: 2, withdrawn: false }] } });
  });

  it('back a moment after it ran out: the seat stays given up', async () => {
    const r = room('00000000-0000-4000-8000-000000000002', 200);
    r.at(1_000);
    await roomService.present('b', ['zone_match', 'zone_match@2']);
    expect(r.markPresent).not.toHaveBeenCalled();
    expect(r.deadline()).toBe(5_600);
  });
});
