import { beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

const redis = vi.hoisted(() => ({ eval: vi.fn(), sIsMember: vi.fn(async () => false), hGet: vi.fn(async () => null), pTTL: vi.fn(async () => -2), get: vi.fn(async () => null) }));
const record = vi.hoisted(() => vi.fn());
vi.mock('../../src/modules/weekend-league/wl-redis.js', async (original) => ({ ...(await original<object>()), wlRedis: () => redis, wlRedisNowMs: async () => 2_000 }));
vi.mock('../../src/modules/weekend-league/wl-sky-check.js', async (original) => ({ ...(await original<object>()), wlSkyCheckRunning: async () => false,
  wlSkyCheck: async (_seat: unknown, _question: unknown, settle: (checked: unknown) => unknown) => settle({ fits: false }) }));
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
  beforeEach(() => { record.mockClear(); redis.eval.mockReset(); for (const map of Object.values(caches)) (map as Map<string, unknown>).clear(); });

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
});
