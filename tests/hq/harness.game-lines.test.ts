import { describe, expect, it, vi } from 'vitest';
import '../setup.js';

const { firstGroup, gameMakers, lastDays, lineStatus, seatFreeAt, stuckBecause } = await import('../../src/modules/harness/harness.game-lines.js');
const { kickoffMix, STEP_WORDS } = await import('../../src/modules/harness/harness.recipes.js');
const { MAKERS, ROUTES, makerView, routesNow } = await import('../../src/modules/harness/harness.flow.js');
const { fewestSets, GAME_SHELVES, poolItem, questionLines, SHELVES } = await import('../../src/modules/harness/harness.game-shelves.js');
const { repeatsOf, repeatsSay, tooMany } = await import('../../src/modules/harness/harness.seen-before.js');
const { snapshotCache } = await import('../../src/modules/hq/hq.cache.js');

const now = new Date('2026-12-24T12:00:00Z');
const seats = new Map([['cx', { id: 'cx', provider: 'codex', blocked: true, lost: false, says: 'You’ve hit your usage limit. Visit the page or try again at Dec 26th, 2026 10:02 PM.' }], ['cl', { id: 'cl', provider: 'claude', blocked: false, lost: false, says: null }]]);
type Maker = Parameters<typeof lineStatus>[0]['makers'][number];
const maker = (over: Partial<Maker> = {}, steps: Array<Partial<Maker['steps'][number]>> = [{}]): Maker => ({
  key: 'days', name: 'Day Builder', run: 'agents', state: 'quiet', doing: null, ...over,
  steps: steps.map((s) => ({ name: 'Write', agentName: 'Writer', running: 0, queued: 0, stuck: '', does: '', ...s })),
}) as unknown as Maker;
const status = (over: Partial<Parameters<typeof lineStatus>[0]>) => lineStatus({ state: 'on', makers: [maker()], daysLeft: null, made: 0, lastMadeAt: null, unit: ['day', 'days'], now, ...over });

describe('each game', () => {
  it('tells what every step of an agents’ line does, and names no step that is gone', () => {
    for (const [key, words] of Object.entries(STEP_WORDS)) expect(MAKERS.find((m) => m.key === key)?.steps.map((s) => s.name), key).toEqual(Object.keys(words!));
    expect(MAKERS.filter((m) => m.run === 'agents' && m.steps.length > 0 && !STEP_WORDS[m.key]).map((m) => m.key)).toEqual([]);
  });

  it('has a list to open for every game that is drawn', () => {
    expect(Object.keys(ROUTES).filter((g) => !GAME_SHELVES[g]?.length)).toEqual([]);
    for (const keys of Object.values(GAME_SHELVES)) for (const k of keys) expect(SHELVES[k]).toBeDefined();
  });

  it('shows the answers of a round whose names are written per language', () => {
    const row = { game: 'ultimo', item_id: 'u-1', difficulty: 'easy', enabled: true, created_at: now, payload: { title: { en: 'Moons of Vexor' }, hint: { en: 'Any size' }, answers: [{ id: 'a', display: { en: 'Pell' } }, { id: 'b', display: { en: 'Dru' } }] } };
    expect(poolItem(row as never, null).lines).toEqual([{ text: 'Any size', mark: null }, { text: 'Pell, Dru', mark: 'right' }]);
  });

  it('lists an ordering question from its first place, whichever way the values run', () => {
    const items = [['Dust United', 2], ['Crater City', 1], ['Orbit Town', 3]].map(([en, sort_value]) => ({ label: { en }, sort_value }));
    for (const direction of ['asc', 'desc']) expect(questionLines('put_in_order', { direction, items }).map((l) => l.text)).toEqual(['1. Crater City', '2. Dust United', '3. Orbit Town']);
  });

  it('says why work waits, and nothing when it only waits its turn', () => {
    expect(stuckBecause([{ kind: 'a', game: null, n: 4, error: null }], seats)).toBe('');
    expect(stuckBecause([{ kind: 'a', game: null, n: 2, error: 'waiting for an account: cx: blocked; cl: would run on the writer’s own model' }], seats))
      .toBe('2 pieces of work wait: the GPT account has used up its limit until Dec 26, 2026 10:02 PM. The other AI may not take over, because it wrote this itself.');
    const lost = new Map([['cx', { id: 'cx', provider: 'codex', blocked: true, lost: true, says: 'Please sign in again.' }]]);
    expect(stuckBecause([{ kind: 'a', game: null, n: 1, error: 'waiting for an account: cx: blocked; cl: of the writer\'s own make' }], lost))
      .toBe('1 piece of work waits: the GPT account has lost its login. Somebody must log in again on the HQ server. The other AI may not take over, because it wrote this itself.');
    expect(seatFreeAt('something else')).toBe('');
  });

  it('puts the worst thing first', () => {
    expect(status({ state: 'retired', made: 3 }).tone).toBe('waste');
    expect(status({ state: 'retired', made: 3, inDuels: true, lastMadeAt: now.toISOString() })).toEqual({ tone: 'ok', label: 'For friend duels', says: 'Off the Play page; friend duels still use it. Last new one in the last 24 hours' });
    expect(status({ state: 'retired' }).tone).toBe('off');
    expect(status({ daysLeft: 2, makers: [maker({}, [{ name: 'Check facts', stuck: 'no seat' }])] })).toMatchObject({ tone: 'short', says: '2 days left, and check facts is stuck' });
    expect(status({ makers: [maker({}, [{ stuck: 'no seat', running: 1 }])] }).tone).toBe('stuck');
    expect(status({ makers: [maker({}, [{ running: 1 }])] })).toMatchObject({ tone: 'working', says: 'Writer: write' });
    expect(status({ makers: [maker({ run: 'person' })], daysLeft: 10 }).tone).toBe('short');
    expect(status({ makers: [maker({ run: 'person' })] }).tone).toBe('hand');
    expect(status({ makers: [maker({ state: 'off' })] }).tone).toBe('off');
    // The answers it still gets make no new day.
    const answers = maker({ key: 'answerer', name: 'Nightly answer update', run: 'outside', onlyAnswers: true }, []);
    expect(status({ makers: [maker({ state: 'off' }), answers], made: 2, daysLeft: 20 })).toMatchObject({ label: 'Switched off', says: 'Day Builder makes nothing for it; 20 days ready; nothing made that we can see' });
    expect(status({ makers: [maker(), answers], made: 2 }).tone).toBe('ok');
    expect(status({ makers: [{ ...answers, state: 'off' } as Maker] }).tone).toBe('off');
    expect(status({ made: 2 }).tone).toBe('ok');
    expect(status({ daysLeft: 90 }).label).toBe('Full');
    expect(status({ missing: true }).label).toBe('Not live yet');
    expect(status({}).tone).toBe('quiet');
  });

  it('says when the last one was made, and no number the page draws beside it', () => {
    const ago = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();
    expect([0, 1, 5].map((d) => status({ made: 12, lastMadeAt: ago(d) }).says)).toEqual(['Last new one in the last 24 hours', 'Last new one yesterday', 'Last new one 5 days ago']);
    const byHand = { makers: [maker({ run: 'person' })] };
    expect([status({ ...byHand, lastMadeAt: ago(3) }).says, status(byHand).says]).toEqual(['Last made 3 days ago', 'Nothing made that we can see']);
    expect(status({ makers: [maker({ state: 'off' })], daysLeft: 20, lastMadeAt: ago(1) }).says).toBe('Day Builder makes nothing for it; 20 days ready; last made yesterday');
    expect([status({ daysLeft: 90 }).says, status({ state: 'retired', made: 3 }).says]).toEqual(['90 days ready, so there is nothing to add', 'Players cannot open this game any more, but the agents still make it: 3 days in 14 days']);
  });

  it('counts what players had had before per game and language, and says so when it is a lot', () => {
    const on = (day: string, game: string, lang: string, players: number, shown: number, again: number) => ({ day, game, lang, players, shown, again });
    const all = repeatsOf([
      on('2026-12-23', 'dato_falso', 'en', 20, 200, 10), on('2026-12-24', 'dato_falso', 'en', 20, 200, 30), on('2026-12-24', 'dato_falso', 'it', 5, 100, 60),
      // Too few things, and too few people: a regular who has seen it all is not the game.
      on('2026-12-24', 'dato_falso', 'el', 9, 10, 9), on('2026-12-24', 'dato_falso', 'fr', 4, 90, 90),
      // A day with two regulars, in a game that is full on other days, says nothing; nor do few people on many days.
      on('2026-12-22', 'dato_falso', 'it', 2, 500, 500),
      ...['2026-12-20', '2026-12-21', '2026-12-22'].map((day) => on(day, 'pistas', 'en', 14, 900, 900)),
      on('2026-12-24', 'minuto', 'en', 60, 99, 99),
    ]);
    expect([...all.keys()]).toEqual(['dato-falso']);
    const r = all.get('dato-falso')!;
    expect(r).toEqual({ share: 33, shown: 600, langs: [{ lang: 'it', share: 60, shown: 100 }, { lang: 'en', share: 10, shown: 400 }] });
    expect(repeatsSay(r)).toBe('In matches with others this week, of 100 things dealt to a player 33 were not new to them (in Italian 60)');
    expect(repeatsSay({ ...r, langs: [] })).toBe('In matches with others this week, of 100 things dealt to a player 33 were not new to them');
    expect(tooMany(r)).toBe(true);
    expect(tooMany({ share: 10, shown: 500, langs: [{ lang: 'it', share: 50, shown: 80 }] })).toBe(true);
    expect(tooMany({ share: 24, shown: 500, langs: [{ lang: 'it', share: 49, shown: 80 }] })).toBe(false);
    expect(status({ daysLeft: 90, repeats: r })).toMatchObject({ tone: 'short', label: 'Repeats in matches' });
    // What stops a game today comes before it, and so does a game that runs out and is made by hand.
    expect(status({ makers: [maker({ run: 'person' })], daysLeft: 10, repeats: r }).label).toBe('Runs out soon');
    expect(status({ makers: [maker({}, [{ stuck: 'no seat' }])], repeats: r }).tone).toBe('stuck');
    expect(status({ daysLeft: 90, repeats: { ...r, share: 5, langs: [] } }).label).toBe('Full');
  });

  it('names the languages with the fewest sets, only when they differ', () => {
    expect(fewestSets(new Map([['en', 5], ['it', 5]]))).toBe('');
    expect(fewestSets(new Map())).toBe('');
    expect(fewestSets(new Map([['en', 9], ['it', 2], ['el', 2]]))).toBe('Only 2 of them for Greek, Italian: a set made for one country is dealt only there');
    expect(fewestSets(new Map([['ka', 9], ...['en', 'it', 'el', 'fr', 'id'].map((l): [string, number] => [l, 2])]))).toContain('Only 2 of them for English, French, Greek and 2 more languages');
  });

  it('counts a day in Georgia, oldest first', () => {
    const days = lastDays(new Map([['2026-12-25', 7]]), new Date('2026-12-24T21:00:00Z'));
    expect(days).toHaveLength(14);
    expect(days.at(-1)).toEqual({ day: '2026-12-25', n: 7 });
    expect(days[0]!.day).toBe('2026-12-12');
  });

  it('opens a calendar on today and everything else on all of it', () => {
    const groups = [{ key: 'd1', note: 'Played' }, { key: 'd2', note: 'Today' }] as never;
    expect(firstGroup({ key: 'days', groups })).toBe('d2');
    expect(firstGroup({ key: 'days', groups: [{ key: 'd1', note: 'Played' }, { key: 'd2', note: 'Today · One weak puzzle' }] as never })).toBe('d2');
    expect(firstGroup({ key: 'kickoff', groups })).toBe('');
  });

  it('counts the kinds of questions with what the editors want of each', () => {
    const mix = kickoffMix([{ kind: null, n: 10 }, { kind: 'goal_minute', n: 2 }, { kind: 'final_year', n: 3 }, { kind: 'debut_year', n: 1 }, { kind: 'brand_new', n: 5 }]);
    expect(mix[0]).toEqual({ name: 'Four options', n: 10, wish: null });
    expect(mix.find((r) => r.name === 'The year something happened')).toMatchObject({ n: 4, wish: 'more' });
    expect(mix.find((r) => r.wish === 'never')).toMatchObject({ n: 2 });
    expect(mix.find((r) => r.name === 'Height')).toMatchObject({ n: 0, wish: 'more' });
    expect(mix.at(-1)).toEqual({ name: 'Other numbers', n: 5, wish: null });
    expect(mix.some((r) => r.name === 'Shirt numbers')).toBe(false);
  });

  it('counts the question line for Kick Off only while it writes for Kick Off', () => {
    const parts = (on: boolean) => ({
      flow: { games: [] }, agents: new Map(), builder: null, on: (k: string) => on && k === 'classic.kick_off.on',
      counts: [{ kind: 'make', status: 'running', n: 2, last: now }, { kind: 'make', status: 'done', n: 9, last: now }],
    }) as never;
    const read = { waiting: [{ kind: 'make', game: null, n: 4, error: 'waiting for an account' }], seats: new Map(), notStored: new Set<string>() } as never;
    const line = (on: boolean) => gameMakers('zone-match', parts(on), read, now).find((m) => m.key === 'questions')!;
    expect(line(true)).toMatchObject({ state: 'working', running: 2, done24h: 9 });
    expect(line(false)).toMatchObject({ state: 'off', running: 0, done24h: 0 });
    expect(line(false).steps.some((s) => s.stuck)).toBe(false);
    expect(routesNow('zone-match', () => false).map((r) => r.maker)).toEqual(['kickoff', 'oldline']);
    expect(gameMakers('ranked', parts(false), read, now).find((m) => m.key === 'questions')).toMatchObject({ state: 'working' });
  });

  it('says who makes a day: a person until the switch of the game is on, then HQ and its reader', () => {
    const at = (game: string, on: boolean) => gameMakers(game, { flow: { games: [] }, counts: [], agents: new Map(), on: (key: string) => on && key === 'days.conexiones.store', builder: null } as never, { waiting: [], seats: new Map(), notStored: new Set() } as never, now);
    expect(at('conexiones', false).map((m) => [m.key, m.state])).toEqual([['draw', 'off'], ['hand', 'quiet']]);
    expect(at('conexiones', true).map((m) => [m.key, m.steps.map((s) => s.name)])).toEqual([['draw', ['Read each day']]]);
    expect(at('conexiones', true)[0]!.steps[0]!.does).not.toBe('');
    // A game drawn from loaded data has no reader.
    expect(at('name-chain', true).map((m) => [m.key, m.steps])).toEqual([['draw', []]]);
    expect(routesNow('conexiones', () => false).map((r) => r.maker)).toEqual(['hand']);
    expect(routesNow('conexiones', () => true).map((r) => r.maker)).toEqual(['draw']);
  });

  it('calls another AI a stand-in, not a newer version of the same one', () => {
    const line = MAKERS.find((m) => m.key === 'questions')!;
    const by = (m: string) => (m.startsWith('gpt') ? 'codex' : 'claude');
    const step = (model: string, used: string | null) => makerView(line, [], new Map([[line.steps[0]!.agent, { slug: line.steps[0]!.agent, name: 'A', provider: by(model), model, used, usedProvider: used && by(used), status: 'active' }]]), () => false, null, now).steps[0]!;
    expect(step('claude-sonnet-5-6', 'claude-sonnet-5-5')).toMatchObject({ standIn: false, model: 'claude-sonnet-5-6' });
    expect(step('gpt-6.1-sol', 'claude-sonnet-5-6')).toMatchObject({ standIn: true, model: 'claude-sonnet-5-6' });
    expect(step('gpt-6.1-sol', null)).toMatchObject({ standIn: false, model: 'gpt-6.1-sol' });
  });
});

describe('snapshotCache', () => {
  const at = (ms: number, v: number) => ({ at: new Date(ms).toISOString(), v });
  const settle = () => new Promise((r) => setTimeout(r, 0));

  it('waits only for the very first answer, then serves the last one and renews it behind', async () => {
    let t = 1_000;
    const cache = snapshotCache<{ at: string; v: number }>('x', 100, () => null, () => t);
    expect((await cache.get('k', async () => at(t, 1))).v).toBe(1);
    const slow = vi.fn(async () => at(t, 2));
    expect((await cache.get('k', slow)).v).toBe(1);
    expect(slow).not.toHaveBeenCalled();
    t = 2_000;
    expect((await cache.get('k', slow)).v).toBe(1);
    await settle();
    expect((await cache.get('k', slow)).v).toBe(2);
    expect(slow).toHaveBeenCalledTimes(1);
  });

  it('keeps the old answer when renewing fails', async () => {
    let t = 1_000;
    const cache = snapshotCache<{ at: string; v: number }>('x', 100, () => null, () => t);
    await cache.get('k', async () => at(t, 1));
    t = 5_000;
    await cache.get('k', async () => { throw new Error('db down'); });
    await settle();
    expect((await cache.get('k', async () => { throw new Error('db down'); })).v).toBe(1);
  });

  it('leaves a database in trouble alone for half a minute before it tries again', async () => {
    let t = 1_000;
    const cache = snapshotCache<{ at: string; v: number }>('x', 100, () => null, () => t);
    await cache.get('k', async () => at(t, 1));
    const down = vi.fn(async () => { throw new Error('db down'); });
    for (t of [5_000, 6_000, 34_000]) { await cache.get('k', down); await settle(); }
    expect(down).toHaveBeenCalledTimes(1);
    t = 35_001;
    await cache.get('k', async () => at(t, 2));
    await settle();
    expect((await cache.get('k', down)).v).toBe(2);
  });

  it('leaves it alone too when there has never been an answer', async () => {
    let t = 1_000;
    const cache = snapshotCache<{ at: string; v: number }>('x', 100, () => null, () => t);
    const down = vi.fn(async () => { throw new Error('db down'); });
    for (t of [1_000, 2_000, 30_000]) await expect(cache.get('k', down)).rejects.toThrow('db down');
    expect(down).toHaveBeenCalledTimes(1);
    t = 31_001;
    expect((await cache.get('k', async () => at(t, 2))).v).toBe(2);
  });

  it('takes the newer answer another server kept instead of asking the database again', async () => {
    let t = 1_000;
    const kept = new Map<string, string>();
    const store = { read: async (k: string) => kept.get(k) ?? null, write: async (k: string, v: string) => kept.set(k, v) };
    const [one, other] = [1, 2].map(() => snapshotCache<{ at: string; v: number }>('x', 100, () => store, () => t));
    await one.get('k', async () => at(t, 1));
    t = 9_000;
    kept.clear();
    await other.get('k', async () => at(t, 2));
    await settle();
    const never = vi.fn(async () => at(t, 3));
    expect((await one.get('k', never)).v).toBe(2);
    expect(never).not.toHaveBeenCalled();
  });

  it('waits for a new answer where the work itself runs behind a page', async () => {
    let t = 1_000;
    const cache = snapshotCache<{ at: string; v: number }>('x', 100, () => null, () => t);
    await cache.get('k', async () => at(t, 1));
    expect((await cache.fresh('k', async () => at(t, 9))).v).toBe(1);
    t = 5_000;
    expect((await cache.fresh('k', async () => at(t, 2))).v).toBe(2);
  });

  it('opens on what was kept before a restart, and works when the store does not', async () => {
    const kept = new Map<string, string>();
    const store = { read: async (k: string) => kept.get(k) ?? null, write: async (k: string, v: string) => kept.set(k, v) };
    await snapshotCache<{ at: string; v: number }>('x', 100, () => store, () => 1_000).get('k', async () => at(1_000, 1));
    const never = vi.fn(async () => at(1_050, 9));
    expect((await snapshotCache<{ at: string; v: number }>('x', 100, () => store, () => 1_050).get('k', never)).v).toBe(1);
    expect(never).not.toHaveBeenCalled();
    const broken = { read: async () => { throw new Error('gone'); }, write: async () => { throw new Error('gone'); } };
    expect((await snapshotCache<{ at: string; v: number }>('x', 100, () => broken).get('k', async () => at(0, 3))).v).toBe(3);
  });
});
