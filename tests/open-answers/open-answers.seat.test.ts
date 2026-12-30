import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const create = vi.hoisted(() => vi.fn());
const db = vi.hoisted(() => vi.fn(async (..._: unknown[]) => []));
vi.mock('@anthropic-ai/sdk', () => {
  class Anthropic { messages = { create }; }
  return { default: Object.assign(Anthropic, { APIError: class extends Error {}, APIConnectionTimeoutError: class extends Error {} }) };
});
vi.mock('../../src/db/index.js', () => ({ sql: db }));

import { config } from '../../src/core/config.js';
import { checksConfigured, checksEnabled, deepSearch, readEvidence, readFootballers, recall, search } from '../../src/modules/open-answers/open-answers.check.js';
import { cardOfSeat, jsonIn, readSeat, seatOpen } from '../../src/modules/open-answers/open-answers.seat.js';

const question = { question: 'Name a player of Lumen FC', rule: 'senior games', kind: 'a footballer' };
const windows = { five_hour: { status: 'allowed', utilization: 0.1, resets_at: null, seen_at: '2026-12-25T00:00:00.000Z' } };
const state = (over = {}) => ({ account: 'seat-1', open: true, why: null, until: null, running: 0, windows, ...over });
const url = 'https://example.test/lumen';
const net = vi.fn();
const reply = (body: unknown, status = 200) => net.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));
const said = (json: unknown, pages: string[] = []) => ({ ok: true, text: `Here: ${JSON.stringify(json)}`, pages, usage: { input: 9, output: 3, searches: pages.length }, ms: 1, state: state() });
const yes = { name: 'Ivo Lumen', verdict: 'yes', rarity: 2 };

beforeEach(async () => {
  vi.stubGlobal('fetch', net);
  Object.assign(config, { ANSWER_CHECKER_URL: 'http://checker.test', ANSWER_CHECKER_KEY: 'k'.repeat(32), ANTHROPIC_API_KEY: undefined });
  reply(state());
  await readSeat();
});
const env = config.NODE_ENV;
afterEach(() => {
  config.NODE_ENV = env;
  expect(create).not.toHaveBeenCalled();
  net.mockReset(); db.mockClear(); vi.unstubAllGlobals(); vi.useRealTimers();
  Object.assign(config, { ANSWER_CHECKER_URL: undefined, ANSWER_CHECKER_KEY: undefined });
});

it('asks the subscription, with no paid key', async () => {
  expect([checksConfigured(), checksEnabled()]).toEqual([true, true]);
  reply(said(yes));
  const usage = vi.fn();
  expect(await recall(question, 'ivo lumen', 2_000, usage)).toEqual({ ...yes, source: null });
  expect(usage).toHaveBeenCalledWith(expect.objectContaining({ input_tokens: 9, output_tokens: 3 }));
  const sent = JSON.parse(net.mock.calls.at(-1)![1].body);
  expect(sent).toMatchObject({ search: false, timeoutMs: 1_900 });
  expect(sent.system).toContain('"verdict"');
});
it('a searched yes needs a page the search returned', async () => {
  reply(said({ ...yes, source: url }, [url]));
  expect(await search(question, 'ivo', 9_000)).toMatchObject({ verdict: 'yes', source: url });
  reply(said({ ...yes, source: 'https://made.up/x' }, [url]));
  expect(await search(question, 'ivo', 9_000)).toMatchObject({ verdict: 'unsure', source: null });
  reply(said({ ...yes, source: url }));
  expect(await search(question, 'ivo', 9_000)).toBeNull();
});
it('the deeper search is another task, with the same proof asked of it', async () => {
  reply(said({ ...yes, source: url }, [url]));
  await search(question, 'ivo', 9_000);
  const quick = JSON.parse(net.mock.calls.at(-1)![1].body);
  reply(said({ ...yes, source: url }, ['https://example.test/other', url]));
  expect(await deepSearch(question, 'ivo', 45_000)).toMatchObject({ verdict: 'yes', source: url });
  const deep = JSON.parse(net.mock.calls.at(-1)![1].body);
  expect(deep).toMatchObject({ search: true, timeoutMs: 44_900, user: quick.user });
  expect(deep.system).not.toBe(quick.system);
  // The checker takes no longer task.
  expect(deep.system.length).toBeLessThan(8_000);
  reply(said({ ...yes, source: 'https://made.up/x' }, [url]));
  expect(await deepSearch(question, 'ivo', 45_000)).toMatchObject({ verdict: 'unsure', source: null });
});
it('reads names and evidence', async () => {
  reply(said({ footballers: [{ name: 'Ivo Lumen', born: 1990 }] }));
  expect(await readFootballers('lumen', 2_000)).toEqual([{ name: 'Ivo Lumen', born: 1990 }]);
  reply(said({ clue1: 'yes', clue2: 'no' }));
  expect(await readEvidence('task', 'sheet', 2_000)).toEqual(['yes', 'no']);
});
it('at its limit the lists decide alone, until the reset', async () => {
  const until = new Date(Date.now() + 60_000).toISOString();
  reply({ ok: false, why: 'limit', ms: 1, state: state({ open: false, why: 'limit', until }) });
  expect(await recall(question, 'ivo', 2_000)).toBeNull();
  expect(checksEnabled()).toBe(false);
  const asked = net.mock.calls.length;
  expect(await recall(question, 'ivo', 2_000)).toBeNull();
  expect(net.mock.calls.length).toBe(asked);
  expect(seatOpen(Date.now() + 61_000)).toBe(true);
});
it('a checker that is gone switches the check off, never on to the paid key', async () => {
  config.ANTHROPIC_API_KEY = 'paid';
  net.mockRejectedValueOnce(new Error('ECONNREFUSED'));
  expect(await recall(question, 'ivo', 2_000)).toBeNull();
  expect(checksEnabled()).toBe(false);
  reply(state());
  await readSeat();
  expect(checksEnabled()).toBe(true);
  vi.useFakeTimers({ now: Date.now() + 71_000 });
  expect(checksEnabled()).toBe(false);
  config.ANTHROPIC_API_KEY = undefined;
});
it('writes the allowance on the HQ card only when it changed', async () => {
  config.NODE_ENV = 'prod';
  reply(state()); await readSeat();
  db.mockClear();
  reply(state()); await readSeat();
  expect(db).not.toHaveBeenCalled();
  reply(state({ windows: { five_hour: { ...windows.five_hour, utilization: 0.2 } } })); await readSeat();
  expect(db.mock.calls[0]).toContain('seat-1');
});
it.each(['staging', 'local'] as const)('%s checks answers too, and leaves the cards in HQ alone', async (where) => {
  config.NODE_ENV = where;
  db.mockClear();
  reply(state({ windows: { five_hour: { ...windows.five_hour, utilization: 0.3 } } }));
  await readSeat();
  expect(cardOfSeat()).toBeNull();
  expect(db).not.toHaveBeenCalled();
  expect(checksEnabled()).toBe(true);
  config.NODE_ENV = 'prod';
  expect(cardOfSeat()).toBe('seat-1');
});
it('finds the JSON of a reply', () => { expect([jsonIn('```json\n{"a":1}\n```'), jsonIn('none'), jsonIn('{"a":')]).toEqual([{ a: 1 }, null, null]); });
