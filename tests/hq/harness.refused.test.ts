import { createHash } from 'node:crypto';
import type { Server } from 'node:http';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeServer, listenOnLoopback } from '../http/loopback-server.js';
import '../setup.js';

vi.mock('../../src/core/geo.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../src/core/geo.js')>()), detectCountryFromRequest: vi.fn(async () => null) }));
const { config } = await import('../../src/core/config.js');
const { createApp } = await import('../../src/app.js');
const { refusalReads, refusalReadsBodySchema } = await import('../../src/modules/harness/harness.refusal-reads.js');
const { refusedAnswers, refusedReportSchema } = await import('../../src/modules/harness/harness.refused.js');

const answer = { id: 'a'.repeat(16), game: 'pebble-toss', question: 'Mossford', answer: 'Ollo Brindle', players: 2, verdict: 'right', state: 'ready' };
const game = { game: 'pebble-toss', refused: 10, judged: 8, right: 1, unsure: 2, spentCents: 0 };
const report = { day: '2030-01-02', games: [game], answers: [answer] };
const ok = (r: unknown) => refusedReportSchema.safeParse(r).success;

describe('a report of refused answers', () => {
  it('is taken when it adds up', () => expect(ok(report)).toBe(true));
  it.each([
    ['a day that is no date', { ...report, day: '2030-02-31' }],
    ['more judged than refused', { ...report, games: [{ ...game, judged: 11 }] }],
    ['more right and unsure than judged', { ...report, games: [{ ...game, right: 7 }] }],
    ['more fixed and open than right', { ...report, games: [{ ...game, fixed: 1, open: 1 }] }],
    ['more right in the random part than the part', { ...report, games: [{ ...game, sampled: 2, sampleRight: 3 }] }],
    ['checks that do not add up', { ...report, checks: { wrongMen: 1, wrongMenIn: 2, tests: 0, testsBroken: 0, skipped: 0, skippedRight: 0, late: 0 } }],
    ['a game named twice', { ...report, games: [game, game] }],
    ['an answer twice', { ...report, answers: [answer, answer] }],
    ['an answer of a game it does not name', { ...report, answers: [{ ...answer, game: 'moss-run' }] }],
    ['a wrong answer that is ready', { ...report, answers: [{ ...answer, verdict: 'wrong' }] }],
    ['an unsure answer that is ready', { ...report, answers: [{ ...answer, verdict: 'unsure' }] }],
    ['a field nobody asked for, such as who typed it', { ...report, answers: [{ ...answer, userId: 'x' }] }],
    ['too many answers', { ...report, answers: Array.from({ length: 401 }, (_, i) => ({ ...answer, id: i.toString(16).padStart(16, '0') })) }],
    ['a text that is too long', { ...report, answers: [{ ...answer, answer: 'x'.repeat(121) }] }],
  ])('is refused with %s', (_, bad) => expect(ok(bad)).toBe(false));
});

const batch = (n: number, more: Record<string, unknown> = {}) => ({ id: n.toString(16).padStart(16, '0'), reader: 'first', questions: [{ ask: 'Name a mayor of Mossford.', answers: [{ id: 'b'.repeat(16), typed: 'Ollo Brindle' }] }], ...more });

describe('a batch for the outside readers', () => {
  const ok = (r: unknown) => refusalReadsBodySchema.safeParse(r).success;
  it('is taken with its question and its answers, and nothing else', () => {
    expect(ok({ ask: [batch(1), batch(2, { reader: 'second', avoid: ['some-model'] })], take: ['c'.repeat(16)] })).toBe(true);
    expect(ok({})).toBe(true);
    expect(ok({ ask: [batch(1), batch(1)] })).toBe(false);
    expect(ok({ ask: [batch(1, { reader: 'third' })] })).toBe(false);
    expect(ok({ ask: [batch(1, { questions: [{ ask: 'x', answers: Array.from({ length: 81 }, () => ({ id: 'b'.repeat(16), typed: 'x' })) }] })] })).toBe(false);
    // What our own database thinks of an answer never reaches a reader.
    expect(ok({ ask: [batch(1, { questions: [{ ask: 'x', ours: 'wrong', answers: [{ id: 'b'.repeat(16), typed: 'x' }] }] })] })).toBe(false);
  });
});

describe('who may send and read refused answers', () => {
  let server: Server;
  const path = '/api/v1/agent/makers/refused';
  const before = config.HQ_MACHINE_TOKENS_SHA256;
  const setTokens = (value: string | undefined) => { (config as { HQ_MACHINE_TOKENS_SHA256?: string }).HQ_MACHINE_TOKENS_SHA256 = value; };
  const hash = (token: string) => createHash('sha256').update(token).digest('hex');
  const post = (token: string, body: unknown = report) => request(server).post(path).set('Authorization', `Bearer ${token}`).send(body as object);
  beforeAll(async () => { server = await listenOnLoopback(createApp()); });
  afterAll(() => closeServer(server));
  beforeEach(() => {
    setTokens(`facts=${hash('facts-token')},desk=${hash('desk-token')}`);
    vi.spyOn(refusedAnswers, 'receive').mockResolvedValue({ written: 1, decided: [] });
  });
  afterEach(() => { setTokens(before); vi.restoreAllMocks(); });

  it('takes a report from the football database computer only', async () => {
    expect((await post('facts-token')).status).toBe(200);
    expect((await post('desk-token')).status).toBe(403);
    expect((await post('nobody')).status).toBe(401);
    setTokens(undefined);
    expect((await post('facts-token')).status).toBe(404);
    expect(refusedAnswers.receive).toHaveBeenCalledTimes(1);
  });

  it('takes and gives outside readings to the same computer only', async () => {
    const exchange = vi.spyOn(refusalReads, 'exchange').mockResolvedValue({ on: true, room: 3, taken: [], reads: [] });
    const ask = (token: string, body: unknown) => request(server).post(`${path}/reads`).set('Authorization', `Bearer ${token}`).send(body as object);
    expect((await ask('facts-token', { ask: [batch(1)] })).body).toEqual({ on: true, room: 3, taken: [], reads: [] });
    expect((await ask('desk-token', { ask: [batch(1)] })).status).toBe(403);
    expect((await ask('facts-token', { ask: 'all' })).status).toBeGreaterThanOrEqual(400);
    expect(exchange).toHaveBeenCalledTimes(1);
  });

  it('refuses a broken report and one that is too big', async () => {
    expect((await post('facts-token', { ...report, day: 'soon' })).status).toBeGreaterThanOrEqual(400);
    expect((await post('facts-token', { ...report, pad: 'x'.repeat(600 * 1024) })).status).toBe(413);
    expect(refusedAnswers.receive).not.toHaveBeenCalled();
  });

  it('shows nothing and decides nothing without an admin', async () => {
    expect((await request(server).get('/api/v1/admin/harness/refused')).status).toBe(401);
    expect((await request(server).put(`/api/v1/admin/harness/refused/${answer.id}/state`).send({ state: 'ready' })).status).toBe(401);
  });
});
