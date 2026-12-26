import { beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

const redis = vi.hoisted(() => ({ eval: vi.fn(), sIsMember: vi.fn(async () => false), hGet: vi.fn(async () => null), pTTL: vi.fn(async () => -2), get: vi.fn(async () => null), set: vi.fn(async (): Promise<string | null> => 'OK') }));
const check = vi.hoisted(() => ({ said: { fits: false } as unknown, handed: null as unknown }));
const record = vi.hoisted(() => vi.fn());
vi.mock('../../src/modules/weekend-league/wl-redis.js', async (original) => ({ ...(await original<object>()), wlRedis: () => redis, wlRedisNowMs: async () => 2_000 }));
vi.mock('../../src/modules/weekend-league/wl-sky-check.js', async (original) => ({ ...(await original<object>()), wlSkyCheckRunning: async () => false,
  // `handed`: another server settled this guess, and this one only passes its result on.
  wlSkyCheck: async (_seat: unknown, _question: unknown, settle: (checked: unknown) => unknown) => check.handed ?? settle(check.said) }));
vi.mock('../../src/modules/content-gaps/content-gaps.recorder.js', async (original) => ({ ...(await original<object>()), contentGaps: { record, recordAll: vi.fn() } }));
const { wlAcceptAnswer, wlAnswerHotCacheInternals } = await import('../../src/modules/weekend-league/wl-live-engine.js');
const { caches } = wlAnswerHotCacheInternals;

const at = Date.now();
const show = (kind: string, evaluation: Record<string, unknown>) => {
  const put = (map: unknown, key: string, value: unknown) => (map as Map<string, unknown>).set(key, { value, at });
  put(caches.runHotCache, 't:a', { attempt_id: 'a', tournament_id: 't', game_index: 0, round_index: 0, question_index: 0, question_id: 'q1', status: 'dispatched', playable_at_ms: '1000', deadline_at_ms: '20000' });
  put(caches.contentHotCache, 'q1', { kind, evaluation, prompt: 'A fixture?', config: {} });
  put(caches.participantHotCache, 't:0', new Set(['u']));
};
const say = (answer: unknown, more: object = {}) => wlAcceptAnswer({ tournamentId: 't', attemptId: 'a', userId: 'u', answer, ...more });

describe('what a player typed in the show is kept', () => {
  beforeEach(() => { record.mockClear(); redis.eval.mockReset(); check.said = { fits: false }; check.handed = null; for (const map of Object.values(caches)) (map as Map<string, unknown>).clear(); });

  it('a guess at a career or a clue question, right or refused; never a tap or a bot', async () => {
    redis.eval.mockResolvedValue(1);
    show('career_path', { accepted_answers: ['Tomas Varnik'], display_answer: { en: 'Tomas Varnik' } });
    expect(await say('Pim Farran')).toMatchObject({ accepted: true, correct: false });
    expect(record.mock.lastCall?.[0]).toMatchObject({ game: 'monday_show', mode: 'realtime', boardKey: 'q1', verdict: 'miss', text: 'Pim Farran' });
    await say('Tomas Varnik');
    expect(record.mock.lastCall?.[0]).toMatchObject({ verdict: 'accepted' });
    await say('Pim Farran', { bot: true });
    expect(record).toHaveBeenCalledTimes(2);
    show('who_am_i', { accepted_answers: ['Tomas Varnik'] });
    await say({ guess: 'Olo Brenn' });
    expect(record.mock.lastCall?.[0]).toMatchObject({ verdict: 'miss', text: 'Olo Brenn' });
    show('mcq', { correct_id: 'b' });
    await say('a');
    expect(record).toHaveBeenCalledTimes(3);
  });

  it('a refused Longshot answer, once when the same guess is sent again', async () => {
    show('sky_shot', { people: true, answers: [{ n: { en: 'Tomas Varnik' }, t: 1 }] });
    redis.eval.mockResolvedValueOnce([-3, 1000]).mockResolvedValueOnce([-3, 0]);
    expect(await say('Pim Farran')).toMatchObject({ accepted: false, reason: 'wrong' });
    await say('Pim Farran');
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.lastCall?.[0]).toMatchObject({ game: 'monday_show', boardKey: 'q1', verdict: 'miss', text: 'Pim Farran' });
  });

  it('a guess is kept by the server that settled it only, and a doubtful one the first time only', async () => {
    show('sky_shot', { people: true, answers: [{ n: { en: 'Tomas Varnik' }, t: 1 }] });
    check.handed = { accepted: false, reason: 'wrong', lock_ms: 1000 };
    expect(await say('Pim Farran')).toMatchObject({ reason: 'wrong', lock_ms: 1000 });
    expect(record).not.toHaveBeenCalled();
    check.handed = null;
    check.said = 'unsure';
    redis.set.mockResolvedValueOnce('OK').mockResolvedValueOnce(null);
    expect(await say('Pim Farran')).toEqual({ accepted: false, reason: 'unsure', lock_ms: 0 });
    expect(await say('Pim Farran')).toEqual({ accepted: false, reason: 'unsure', lock_ms: 0 });
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.lastCall?.[0]).toMatchObject({ verdict: 'unknown', text: 'Pim Farran' });
  });

  it('only the text that was judged is kept: over 120 characters nothing', async () => {
    const long = 'Pim Farran '.repeat(12);
    show('sky_shot', { people: true, answers: [{ n: { en: 'Tomas Varnik' }, t: 1 }] });
    redis.eval.mockResolvedValue([-3, 1000]);
    expect(await say(long)).toMatchObject({ accepted: false, reason: 'wrong' });
    redis.eval.mockResolvedValue(1);
    show('career_path', { accepted_answers: ['Tomas Varnik'], display_answer: { en: 'Tomas Varnik' } });
    await say(long);
    expect(record).not.toHaveBeenCalled();
    redis.eval.mockResolvedValue([-3, 1000]);
    show('sky_shot', { people: true, answers: [{ n: { en: 'Tomas Varnik' }, t: 1 }] });
    await say('  Pim Farran ');
    expect(record.mock.lastCall?.[0]).toMatchObject({ text: 'Pim Farran' });
  });
});
