import { describe, expect, it } from 'vitest';
import '../setup.js';

const { INPUTS, MAKERS, ROUTES, SOURCES, STORES, makerView, routesNow } = await import('../../src/modules/harness/harness.flow.js');
const { DAY_GAMES } = await import('../../src/modules/harness/harness.days.js');
const { CONTENT_FACTS } = await import('../../src/modules/harness/harness.content-map.js');

describe('live map', () => {
  it('has the maker HQ itself names for each game the Day Builder makes', () => {
    for (const game of Object.keys(DAY_GAMES)) expect(ROUTES[game]?.routes.map((r) => r.maker).filter((m) => m !== 'tester'), game).toEqual(['days']);
  });

  it('draws every game the content map describes, from known inputs, by known makers', () => {
    expect(Object.keys(CONTENT_FACTS).filter((k) => !ROUTES[k])).toEqual([]);
    const inputs = new Set(INPUTS.map((i) => i.key));
    const makers = new Set(MAKERS.map((m) => m.key));
    for (const [game, g] of Object.entries(ROUTES)) {
      expect(STORES.some((s) => s.key === g.store), game).toBe(true);
      expect(g.routes.length, game).toBeGreaterThan(0);
      for (const r of g.routes) {
        expect(makers.has(r.maker), game).toBe(true);
        expect(r.reads.length > 0 && r.reads.every((i) => inputs.has(i)), game).toBe(true);
      }
    }
    for (const i of INPUTS) expect(i.from.every((f) => SOURCES.some((s) => s.key === f))).toBe(true);
  });

  it('leaves no input or maker with nothing to feed', () => {
    const routes = Object.values(ROUTES).flatMap((g) => g.routes);
    for (const i of INPUTS) expect(routes.some((r) => r.reads.includes(i.key)), i.key).toBe(true);
    for (const m of MAKERS) expect(routes.some((r) => r.maker === m.key), m.key).toBe(true);
  });

  const now = new Date('2026-12-23T12:00:00Z');
  const line = MAKERS.find((m) => m.key === 'questions')!;
  const agents = new Map([['fact-checker', { slug: 'fact-checker', name: 'Fact Checker', provider: 'codex', model: 'gpt', used: 'claude', usedProvider: 'claude', status: 'active' }]]);
  const count = (kind: string, status: string, n: number, last: string | null = null) => ({ kind, status, n, last: last ? new Date(last) : null });
  const view = (counts: ReturnType<typeof count>[]) => makerView(line, counts, agents, () => false, null, now);

  it('says what a line of agents is doing', () => {
    expect(view([]).state).toBe('quiet');
    expect(view([count('make', 'done', 3, '2026-12-23T09:00:00Z')]).state).toBe('today');
    expect(view([count('make', 'queued', 1)]).state).toBe('waiting');
    const busy = view([count('fact_check', 'running', 2, '2026-12-23T11:59:00Z'), count('fact_check', 'failed', 1, '2026-12-23T10:00:00Z'), count('round_check', 'running', 9)]);
    expect(busy).toMatchObject({ state: 'working', running: 2, failed24h: 1, lastAt: '2026-12-23T11:59:00.000Z' });
    expect(busy.steps.find((s) => s.agent === 'fact-checker')).toMatchObject({ agentName: 'Fact Checker', model: 'claude', standIn: true, running: 2 });
  });

  it('does not call queued or cancelled work a run', async () => {
    expect(view([count('make', 'queued', 1)])).toMatchObject({ state: 'waiting', lastAt: null });
  });

  it('believes what the Sky Shot builder reports, and not that an idle one works', () => {
    const sky = MAKERS.find((m) => m.key === 'longshot')!;
    const at = (doing: string, running = true) => makerView(sky, [], agents, () => false, null, now, { running, doing });
    expect(at('Building 7 new questions')).toMatchObject({ state: 'working', doing: 'Building 7 new questions' });
    expect(at('Building 7 new questions', false)).toMatchObject({ state: 'quiet', doing: null });
    for (const doing of ['Idle: 30 days ahead', 'Stopped: no seat', 'Started', 'Day built: 4 approved']) expect(at(doing)).toMatchObject({ state: 'quiet', doing: null });
  });

  it('is off only when every switch is off, and never while something still runs', () => {
    const kick = MAKERS.find((m) => m.key === 'kickoff')!;
    const at = (on: boolean, counts: ReturnType<typeof count>[] = []) => makerView(kick, counts, agents, (k) => on && k === 'content_check.zone_match.on', null, now).state;
    expect(at(false)).toBe('off');
    expect(at(true)).toBe('quiet');
    expect(at(false, [count('content_check', 'running', 1)])).toBe('working');
  });

  it('stops the Kick Off check when either of its two checkers is off', () => {
    const kick = MAKERS.find((m) => m.key === 'kickoff')!;
    const pausedOne = new Map(['kickoff-writer', 'answer-checker-codex', 'answer-checker-claude'].map((slug) => [slug, { slug, name: slug, provider: 'codex', model: 'gpt', used: null, usedProvider: null, status: slug === 'answer-checker-claude' ? 'paused' : 'active' }]));
    expect(makerView(kick, [], pausedOne, () => true, null, now).steps.map((s) => s.off)).toEqual([false, true]);
  });

  it('draws the Answer Tester into the games it may add to, once adding is switched on', () => {
    const feeds = (on: boolean) => Object.keys(ROUTES).filter((g) => routesNow(g, (k) => on && k === 'answer_tester.add').some((r) => r.maker === 'tester'));
    expect(feeds(false)).toEqual([]);
    expect(feeds(true)).toEqual(expect.arrayContaining(['daily-challenges', 'shared-player', 'sky-shot']));
    const tester = MAKERS.find((m) => m.key === 'tester')!;
    expect(makerView(tester, [], agents, () => false, null, now).state).toBe('off');
    expect(makerView(tester, [count('answer_hunt', 'done', 2, '2026-12-23T09:00:00Z')], agents, () => true, null, now)).toMatchObject({ state: 'today', done24h: 2 });
  });

  it('is off when all its agents are, or its own program is', () => {
    const slugs = [...new Set(line.steps.map((s) => s.agent))];
    const paused = (off: string[]) => new Map(slugs.map((slug) => [slug, { slug, name: slug, provider: 'codex', model: 'gpt', used: null, usedProvider: null, status: off.includes(slug) ? 'paused' : 'active' }]));
    const at = (off: string[]) => makerView(line, [], paused(off), () => false, null, now);
    expect(at(slugs).state).toBe('off');
    expect(at(slugs.slice(1)).state).toBe('quiet');
    expect(at(slugs.slice(1)).steps.map((s) => s.off)).toEqual(line.steps.map((s) => s.agent !== slugs[0]));
    const sky = MAKERS.find((m) => m.key === 'longshot')!;
    const builder = (on: boolean, doing: string) => makerView(sky, [], agents, () => false, null, now, { running: true, doing }, (id) => on || id !== 'sky-shot-builder').state;
    expect([builder(true, 'Idle'), builder(false, 'Idle'), builder(false, 'Building 7 new questions')]).toEqual(['quiet', 'off', 'working']);
  });

  it('goes by the last stored day for a maker that leaves no jobs in HQ', () => {
    const hand = MAKERS.find((m) => m.key === 'hand')!;
    const at = (stored: string | null) => makerView(hand, [], agents, () => false, stored, now);
    expect(at('2026-12-23T08:00:00.000Z')).toMatchObject({ state: 'today', lastAt: '2026-12-23T08:00:00.000Z', stores: ['calendar', 'bank', 'pools'] });
    expect(at('2026-12-01T08:00:00.000Z').state).toBe('quiet');
    expect(at(null).state).toBe('quiet');
  });

  it('does not take a new day as a sign that missing answers were added', () => {
    const answers = MAKERS.find((m) => m.key === 'answerer')!;
    expect(makerView(answers, [], agents, () => false, '2026-12-23T08:00:00.000Z', now)).toMatchObject({ state: 'quiet', lastAt: null });
  });

  it('takes the daily draw at its last stored day too, with its reader at work, idle or switched off', () => {
    const draw = MAKERS.find((m) => m.key === 'draw')!;
    const at = (counts: ReturnType<typeof count>[], stored: string | null, status = 'active') =>
      makerView(draw, counts, new Map([['day-judge', { slug: 'day-judge', name: 'Day Judge', provider: 'claude', model: 'm', used: null, usedProvider: null, status }]]), () => false, stored, now);
    expect(at([], '2026-12-23T08:00:00.000Z')).toMatchObject({ state: 'today', lastAt: '2026-12-23T08:00:00.000Z' });
    expect(at([count('day_judge', 'running', 1, '2026-12-23T11:59:00Z')], null)).toMatchObject({ state: 'working', lastAt: '2026-12-23T11:59:00.000Z' });
    // Most of its games need no reader.
    expect(at([], '2026-12-23T08:00:00.000Z', 'paused')).toMatchObject({ state: 'today', steps: [{ off: true }] });
  });
});
