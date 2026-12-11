import { describe, expect, it, vi } from 'vitest';

vi.mock('../../src/db/index.js', () => ({ sql: async () => [] }));
vi.mock('../../src/realtime/redis.js', () => ({ getRedisClient: () => null }));
vi.mock('../../src/realtime/locks.js', () => ({ acquireLock: vi.fn(), extendLock: vi.fn(), releaseLock: vi.fn() }));

const { applyCommand, startMatch, tick, viewOf, zoneMatchPackSchema } = await import('../../src/modules/room/games/zone-match/zone-match.engine.js');
const { zoneBotInternals, BOT_ATTACK_PENALTY, attacksOn } = await import('../../src/modules/room/games/zone-match/zone-match.bot.js');
const { zoneMatchItemsV5Engine, zoneMatchRoomEngine } = await import('../../src/modules/room/games/zone-match/zone-match.room.js');
const { consumeSeatItem } = await import('../../src/modules/room/room.item-spends.js');
type State = ReturnType<typeof startMatch>;
type Content = ReturnType<typeof zoneMatchPackSchema.parse>;

// Invented content only (the repo is public).
const text = (t: string) => ({ en: t });
const categories = Array.from({ length: 12 }, (_, i) => ({ id: `cat${i}`, name: text(`Category ${i}`), imageUrl: null, icon: null }));
const mcqs = categories.flatMap((c) =>
  Array.from({ length: 10 }, (_, n) => ({ id: `${c.id}-q${n}`, categoryId: c.id, prompt: text(`Question ${n} of ${c.id}`), options: [text('a'), text('b'), text('c'), text('d')], correctIndex: n % 4 })));
const content: Content = zoneMatchPackSchema.parse({
  seed: 99, categories, mcqs, fallback: mcqs.slice(0, 20).map((q) => q.id),
  numerics: Array.from({ length: 8 }, (_, i) => ({ id: `n${i}`, prompt: text(`Number ${i}?`), unit: text('u'), value: i, step: 1, precision: 0 })),
  rules: { counters: false, downsides: false, attackerWinsTies: false, energy: false, hiddenLoadouts: false, bicycle: 'comeback' },
  loadouts: [{ helplines: ['noise', 'shuffle'], celebration: 'classic', tifo: 'matchday-mix' }, { helplines: [], celebration: 'classic', tifo: 'matchday-mix' }],
});

function nextQuestion(s0: State, from: number, afterKey = -1): { s: State; now: number } {
  let s = s0;
  let now = from;
  for (let i = 0; i < 200; i += 1) {
    if (s.match.stage === 'play' && s.match.battleStep === 'mcq' && s.match.mcq!.key !== afterKey) return { s, now };
    now = Math.max(now + 1, s.deadline);
    s = tick(s, content, now);
  }
  throw new Error('no question');
}
const driver = () => ({ timer: null, lease: null, planned: new Map<string, number>(), startedAt: 0 });

describe('bots feel the attacks', () => {
  it('Crowd Noise slows an answer it already planned, once, and costs it accuracy', () => {
    const { s, now } = nextQuestion(startMatch(2, content, 0), 0);
    const d = driver();
    const plain = viewOf(s, content, 1, 'en');
    expect(zoneBotInternals.decide(plain, content, d, now)).toBeNull();
    const planned = d.planned.get(`mcq-${s.match.mcq!.key}`)!;
    const noisy = applyCommand(s, content, 0, { type: 'live', duel: s.match.duelNo, key: s.match.mcq!.key, card: 'crowd-noise' }, now + 10).state;
    const view = viewOf(noisy, content, 1, 'en');
    expect(attacksOn(view.match)).toEqual(['noise']);
    expect(zoneBotInternals.decide(view, content, d, now + 20)).toBeNull();
    // Later by the noise's delay, but never past the question's deadline (a random plan near the end is cut there).
    const slowed = d.planned.get(`mcq-${s.match.mcq!.key}`)!;
    expect(slowed).toBeGreaterThan(planned);
    expect(slowed).toBeLessThanOrEqual(planned + BOT_ATTACK_PENALTY.noise.slowMs);
    // Once per question: looking again adds nothing.
    zoneBotInternals.decide(view, content, d, now + 30);
    expect(d.planned.get(`mcq-${s.match.mcq!.key}`)).toBe(slowed);
  });

  it('under a Shuffle Press it answers at the place it sees the option (right as often as its skill says, less the press)', () => {
    let { s, now } = nextQuestion(startMatch(2, content, 0), 0);
    const key = s.match.mcq!.key;
    s = applyCommand(s, content, 0, { type: 'live', duel: s.match.duelNo, key, card: 'shuffle-press' }, now + 10).state;
    s = applyCommand(s, content, 0, { type: 'answer', key, index: 0 }, now + 20).state;
    s = applyCommand(s, content, 1, { type: 'answer', key, index: 0 }, now + 30).state;
    ({ s, now } = nextQuestion(s, now + 30, key));
    const order = s.match.mcq!.order!.opponent!;
    const correct = content.mcqs.find((q) => q.id === s.match.mcq!.question.id)!.correctIndex;
    const view = viewOf(s, content, 1, 'en');
    expect(attacksOn(view.match)).toEqual(['shuffle']);
    let right = 0;
    const N = 400;
    for (let i = 0; i < N; i += 1) {
      const d = driver();
      d.planned.set(`mcq-${view.match.mcq!.key}`, 0);
      d.planned.set(`help-${view.match.mcq!.key}`, 0);
      const cmd = zoneBotInternals.decide(view, content, d, now + 60_000) as { type: string; index: number };
      expect(cmd.type).toBe('answer');
      if (cmd.index === order.indexOf(correct)) right += 1;
      // What it sends lands on the option it meant (the server maps the place back).
      const landed = applyCommand(s, content, 1, cmd as never, now + 100).state.match.mcq!.answers.opponent;
      expect(landed).toBe(order[cmd.index]);
    }
    expect(right / N).toBeGreaterThan(0.35);
    expect(right / N).toBeLessThan(0.65);
  });
});

describe('the runtime uses items, never bots’', () => {
  const seat = (isAi: boolean) => ({ user_id: 'u1', seat: 0, is_ai: isAi });
  async function used(isAi: boolean, owns: boolean, engine = zoneMatchItemsV5Engine) {
    const { s, now } = nextQuestion(startMatch(2, content, 0), 0);
    const command = { type: 'live' as const, duel: s.match.duelNo, key: s.match.mcq!.key, card: 'crowd-noise' as const };
    const after = applyCommand(s, content, 0, command, now + 10).state;
    const spender = { spendHelplineInTx: vi.fn(async () => owns) };
    const ok = await consumeSeatItem({} as never, { engine, matchId: 'm', commandId: 'c1', seat: seat(isAi), before: s, after, command }, spender);
    return { ok, spender };
  }

  it('a v5 helpline is taken from the owner’s items with the command id', async () => {
    const { ok, spender } = await used(false, true);
    expect(ok).toBe(true);
    expect(spender.spendHelplineInTx).toHaveBeenCalledWith({}, { matchId: 'm', userId: 'u1', commandId: 'c1', helplineId: 'noise' });
  });

  it('a seat without it has the command refused', async () => {
    expect((await used(false, false)).ok).toBe(false);
  });

  it('bots and the coin-priced versions never touch items', async () => {
    const bot = await used(true, false);
    expect(bot.ok).toBe(true);
    expect(bot.spender.spendHelplineInTx).not.toHaveBeenCalled();
    const v4 = await used(false, false, zoneMatchRoomEngine);
    expect(v4.ok).toBe(true);
    expect(v4.spender.spendHelplineInTx).not.toHaveBeenCalled();
  });
});
