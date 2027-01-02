import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { JudgeDeps } from '../../src/modules/sky-shot/sky-shot.judge.js';
import type { Reading } from '../../src/modules/open-answers/open-answers.check.js';

/** The few Redis commands the show's check uses, in memory. */
const strings = new Map<string, string>();
const hashes = new Map<string, Map<string, string>>();
const zsets = new Map<string, Map<string, number>>();
const hash = (key: string) => hashes.get(key) ?? hashes.set(key, new Map()).get(key)!;
const zset = (key: string) => zsets.get(key) ?? zsets.set(key, new Map()).get(key)!;
const redis = {
  get: async (key: string) => strings.get(key) ?? null,
  set: async (key: string, value: string, opts?: { NX?: boolean }) => {
    if (opts?.NX && strings.has(key)) return null;
    strings.set(key, value);
    return 'OK';
  },
  exists: async (key: string) => (strings.has(key) ? 1 : 0),
  del: async (key: string) => { strings.delete(key); },
  expire: async () => true,
  hSetNX: async (key: string, field: string, value: string) => { if (!hash(key).has(field)) hash(key).set(field, value); },
  hSet: async (key: string, field: string, value: string) => { hash(key).set(field, value); },
  hGet: async (key: string, field: string) => hash(key).get(field) ?? null,
  hGetAll: async (key: string) => Object.fromEntries(hash(key)),
  hDel: async (key: string, field: string) => { hash(key).delete(field); },
  zAdd: async (key: string, member: { score: number; value: string }) => { zset(key).set(member.value, member.score); },
  zRem: async (key: string, value: string) => { zset(key).delete(value); },
  zCount: async (key: string, min: number) => [...zset(key).values()].filter((score) => score >= min).length,
  multi: () => {
    const out: unknown[] = [];
    const chain = {
      incr: (key: string) => { strings.set(key, String(Number(strings.get(key) ?? 0) + 1)); out.push(Number(strings.get(key))); return chain; },
      hSetNX: (key: string, field: string, value: string) => { if (!hash(key).has(field)) hash(key).set(field, value); out.push(1); return chain; },
      hSet: (key: string, field: string, value: string) => { hash(key).set(field, value); out.push(1); return chain; },
      expire: () => { out.push(true); return chain; },
      exec: async () => out,
    };
    return chain;
  },
  /** What the scripts do, step for step (their Lua runs in wl-live-game.integration.test.ts). */
  eval: async (script: string, { keys: [a, b, c], arguments: args }: { keys: string[]; arguments: string[] }) => {
    if (script === scripts.verdict) {
      const before = strings.get(a!);
      const held = before ? JSON.parse(before) as { unsure: boolean; searched: boolean } : null;
      if (held && !(held.unsure && (args[2] === '0' || (args[3] === '1' && !held.searched)))) return before;
      strings.set(a!, args[0]!);
      return args[0];
    }
    if (script === scripts.begin) {
      if (strings.has(c!)) return 'closed';
      if (strings.has(a!)) return strings.get(a!);
      strings.set(a!, args[0]!);
      zset(b!).set(args[2]!, Number(args[3]));
      return 'ok';
    }
    zset(b!).delete(args[1]!);
    if (args[2]) strings.set(c!, args[2]);
    if (strings.get(a!) === args[0]) strings.delete(a!);
    return 1;
  },
};
const scripts = { verdict: '', begin: '' };
vi.mock('../../src/modules/weekend-league/wl-redis.js', () => ({ wlRedis: () => redis }));

const { showJudgements, showLogKey, SKY_BEGIN_SCRIPT, SKY_VERDICT_SCRIPT, wlSkyCheck, wlSkyCheckRunning, wlSkyChecksPending, wlSkyClaim, wlSkyClaimDone, wlSkyClaims, wlSkyQuestion } = await import('../../src/modules/weekend-league/wl-sky-check.js');
Object.assign(scripts, { verdict: SKY_VERDICT_SCRIPT, begin: SKY_BEGIN_SCRIPT });

// Invented universe: none of these players exist.
const evaluation = {
  people: true, kind: 'footballer', rule: 'Any footballer who wore the red shirt.', open: true,
  answers: [
    { n: { en: 'Zorvan Peltik', ka: 'ზორვან პელტიკი' }, a: ['Peltiks'], t: 0 },
    { n: { en: 'Amri Volesko', ka: 'ამრი ვოლესკო' }, a: [], t: 2 },
    { n: { en: 'Tibor Quennel', ka: 'ტიბორ კვენელი' }, a: [], t: 4 },
  ],
};
const question = wlSkyQuestion('q-1', 'Name a red shirt footballer', evaluation);
const said = (over: Partial<Reading>): Reading => ({ verdict: 'yes', name: '', rarity: 3, source: null, ...over });
const deps = (over: Partial<JudgeDeps> = {}): JudgeDeps => ({
  store: showJudgements, enabled: () => true, take: async () => true, recall: async () => said({}), search: async () => null, ...over,
});
const tick = () => new Promise((resolve) => { setTimeout(resolve, 5); });
/** A model reply that comes when released. */
const held = (value: Reading) => { let release = () => {}; const reading = new Promise<Reading>((resolve) => { release = () => resolve(value); }); return { reading, release }; };
const at = (typed: string, userId = 'u1', attemptId = 'a1') => ({ tournamentId: 't', attemptId, userId, typed, now: 1_000, deadline: 20_000 });

beforeEach(() => { strings.clear(); hashes.clear(); zsets.clear(); });

describe('the live check of a show answer', () => {
  it('reads a show question as the daily judge does', () => {
    expect(question.prompt).toMatchObject({ id: 'q-1', kind: 'footballer', open: true, rule: 'Any footballer who wore the red shirt.' });
    expect(question.matcher.exact('volesko')).toBe(1);
    expect(question.matcher.exact('Voleskko')).toBeNull();
  });

  it('a question from before the check keeps to its list, unless it says otherwise', () => {
    const { answers } = evaluation;
    expect(wlSkyQuestion('q-2', 'x', { answers }).prompt.open).toBe(false);
    expect(wlSkyQuestion('q-3', 'x', { answers, rule: 'Red shirts only.' }).prompt.open).toBe(true);
    expect(wlSkyQuestion('q-4', 'x', { answers, open: true }).prompt.open).toBe(true);
    expect(wlSkyQuestion('q-5', 'x', { answers, rule: 'Red shirts only.', open: false }).prompt.open).toBe(false);
  });

  it('asks for the full name of a club, and asks no model and stores nothing for it', async () => {
    const { installTeamNames } = await import('../../src/modules/name-reader/name-teams.js');
    const { buildDirectory, teamNamesOf } = await import('../../src/modules/tenable/tenable.identify.js');
    installTeamNames('club', teamNamesOf(buildDirectory('club', 'r', [{ eid: 'c1', name: 'FC Tarnby', known: 'FC Tarnby', fame: 40, aliases: [], qualifier: null }]))[0]!);
    try {
      const clubs = wlSkyQuestion('q-club', 'Name a club', { kind: 'club', open: true, rule: 'Any.', answers: [{ n: { en: 'Tarnby Dynamo' }, a: [], t: 1 }] });
      const recall = vi.fn(async () => said({ verdict: 'no', name: 'FC Tarnby' }));
      expect(await wlSkyCheck(at('Tarnby'), clubs, async (c) => c, deps({ recall }))).toBe('which');
      expect(recall).not.toHaveBeenCalled();
      expect(hashes.size).toBe(0);
    } finally { installTeamNames('club', null); }
  });

  it('credits the listed answer a typo or another spelling meant', async () => {
    const out = await wlSkyCheck(at('Voleskko'), question, async (c) => c, deps({ recall: async () => said({ name: 'Amri Volesko' }) }));
    expect(out).toMatchObject({ fits: true, answer: 1, tier: 2 });
  });

  it('accepts a right answer the list lacks, one rarity for every spelling of it', async () => {
    const first = await wlSkyCheck(at('Naro Fintz'), question, async (c) => c, deps({ recall: async () => said({ name: 'Naro Fintz', rarity: 3 }) }));
    expect(first).toEqual({ fits: true, answer: null, name: 'Naro Fintz', tier: 3 });
    const second = await wlSkyCheck(at('N. Fintz', 'u2'), question, async (c) => c, deps({ recall: async () => said({ name: 'Naro Fintz', rarity: 1 }) }));
    expect(second).toMatchObject({ fits: true, tier: 3 });
  });

  it('a no from memory alone does not refuse the same man under another spelling', async () => {
    expect(await wlSkyCheck(at('N. Fintz'), question, async (c) => c, deps({ recall: async () => said({ verdict: 'no', name: 'Naro Fintz' }) }))).toEqual({ fits: false });
    expect(await wlSkyCheck(at('Naro Fintz', 'u2'), question, async (c) => c, deps({ recall: async () => said({ name: 'Naro Fintz', rarity: 3 }) }))).toMatchObject({ fits: true, tier: 3 });
  });

  it('keeps what it judged readable for the next day', async () => {
    await wlSkyCheck(at('Naro Fintz'), question, async (c) => c, deps({ recall: async () => said({ name: 'Naro Fintz', rarity: 3 }) }));
    expect([...hash(showLogKey('q-1')).values()].map((row) => JSON.parse(row))).toEqual([expect.objectContaining({ fits: true, name: 'Naro Fintz' })]);
  });

  it('asks once for everybody: the stored verdict answers the next player', async () => {
    const recall = vi.fn(async () => said({ verdict: 'no', name: 'Bruk Ostra' }));
    expect(await wlSkyCheck(at('Bruk Ostra'), question, async (c) => c, deps({ recall }))).toEqual({ fits: false });
    expect(await wlSkyCheck(at('bruk ostra', 'u2'), question, async (c) => c, deps({ recall }))).toEqual({ fits: false });
    expect(recall).toHaveBeenCalledTimes(1);
  });

  it('leaves what the model does not know to the background check, and starts no search itself', async () => {
    const search = vi.fn(async () => null);
    expect(await wlSkyCheck(at('Someone Odd'), question, async (c) => c, deps({ search, recall: async () => said({ verdict: 'unsure', name: 'Someone Odd' }) }))).toBe('later');
    expect(search).not.toHaveBeenCalled();
  });

  it('is unsure once a search could not tell either', async () => {
    await showJudgements.put('q-1', 'someoneodd', { fits: false, name: null, tier: null, answerId: null, typed: 'Someone Odd', refused: false, unsure: true, searched: true, source: null, model: 'm' });
    expect(await wlSkyCheck(at('Someone Odd'), question, async (c) => c, deps())).toBe('unsure');
  });

  it('keeps an answer in line once, from the moment it was first sent', async () => {
    const claim = { attemptId: 'a1', questionId: 'q-1', userId: 'u1', typed: 'Someone Odd', elapsedMs: 900, until: 40_000 };
    await wlSkyClaim('t', claim);
    await wlSkyClaim('t', { ...claim, typed: 'someone odd', elapsedMs: 5_000 });
    expect(await wlSkyClaims('t')).toEqual([claim]);
    await wlSkyClaimDone('t', claim);
    expect(await wlSkyClaims('t')).toEqual([]);
  });

  it('is off without a key; without allowance nobody can tell; a model that does not answer is asked again in the background', async () => {
    expect(await wlSkyCheck(at('x one'), question, async (c) => c, deps({ enabled: () => false }))).toBe('off');
    expect(await wlSkyCheck(at('x two'), question, async (c) => c, deps({ take: async () => false }))).toBe('unsure');
    expect(await wlSkyCheck(at('x three'), question, async (c) => c, deps({ recall: async () => null }))).toBe('later');
    let on = true;
    expect(await wlSkyCheck(at('x four'), question, async (c) => c, deps({ enabled: () => on, recall: async () => { on = false; return null; } }))).toBe('off');
  });

  it('two players sharing one failed check hear the same', async () => {
    const recall = async () => { await tick(); return null; };
    const both = await Promise.all(['u1', 'u2'].map((user) => wlSkyCheck(at('Shared One', user), question, async (c) => c, deps({ recall }))));
    expect(both).toEqual(['later', 'later']);
  });

  it('asks a model about four answers of a player per question, not more', async () => {
    const recall = vi.fn(async () => said({ verdict: 'no', name: 'Nobody' }));
    for (const typed of ['aaa', 'bbb', 'ccc', 'ddd']) await wlSkyCheck(at(typed), question, async (c) => c, deps({ recall }));
    expect(await wlSkyCheck(at('eee'), question, async (c) => c, deps({ recall }))).toBe('spent');
    expect(recall).toHaveBeenCalledTimes(4);
  });

  it('a model too slow for the player uses up one check, not two', async () => {
    const asked = 'wl:t:a:a1:skychecks:u1:asked';
    const { reading, release } = held(said({ verdict: 'no', name: 'Slow Model' }));
    expect(await wlSkyCheck({ ...at('Slow Model'), now: 21_800 }, question, async (c) => c, deps({ recall: () => reading }))).toBe('later');
    release();
    expect(strings.get(asked)).toBe('1');
  });

  it('holds the question open until the verdict is written, and lets it go afterwards', async () => {
    let during = false;
    await wlSkyCheck(at('Naro Fintz'), question, async () => { during = await wlSkyChecksPending('t', 'a1', 2_000); }, deps());
    expect(during).toBe(true);
    expect(await wlSkyChecksPending('t', 'a1', 2_000)).toBe(false);
  });

  it('a check that never came back does not hold the question past its limit', async () => {
    zset('wl:t:a:a1:skychecks').set('u1', 7_700);
    expect(await wlSkyChecksPending('t', 'a1', 7_000)).toBe(true);
    expect(await wlSkyChecksPending('t', 'a1', 8_000)).toBe(false);
  });

  it('takes one answer of a player at a time', async () => {
    const { reading, release } = held(said({ verdict: 'no', name: 'Late One' }));
    const first = wlSkyCheck(at('Late One'), question, async (c) => c, deps({ recall: () => reading }));
    await tick();
    expect(await wlSkyCheckRunning('t', 'a1', 'u1')).toBe(true);
    expect(await wlSkyCheck(at('Another'), question, async (c) => c, deps())).toBe('busy');
    release();
    expect(await first).toEqual({ fits: false });
    expect(await wlSkyCheckRunning('t', 'a1', 'u1')).toBe(false);
  });

  it('the same answer sent again gets the first one\'s result and never lets go of its hold', async () => {
    const { reading, release } = held(said({ name: 'Naro Fintz' }));
    const settle = vi.fn(async (c: unknown) => ({ result: c }));
    const first = wlSkyCheck(at('Naro Fintz'), question, settle, deps({ recall: () => reading }));
    await tick();
    const again = wlSkyCheck(at('naro fintz'), question, settle, deps({ recall: async () => null }));
    await tick();
    expect(await wlSkyChecksPending('t', 'a1', 2_000)).toBe(true);
    release();
    const [a, b] = await Promise.all([first, again]);
    expect(b).toEqual(a);
    expect(settle).toHaveBeenCalledTimes(1);
  });

  it('ends inside its hold when the check hangs, and leaves a newer check\'s marks alone', async () => {
    const late = { ...at('Slow One'), now: 22_300 };
    const settled = await wlSkyCheck(late, question, async (c) => {
      strings.set('wl:t:a:a1:skychecks:u1', 'newer|x');
      zset('wl:t:a:a1:skychecks').set('newer', 99_000);
      return c;
    }, deps({ store: { ...showJudgements, get: () => new Promise(() => {}) } }));
    expect(settled).toBe('unsure');
    expect(strings.get('wl:t:a:a1:skychecks:u1')).toBe('newer|x');
    expect(await wlSkyChecksPending('t', 'a1', 30_000)).toBe(true);
  });

  it('takes nothing once the question is closed', async () => {
    strings.set('wl:t:a:a1:closed', '1');
    expect(await wlSkyCheck(at('Too Late'), question, async (c) => c, deps())).toBe('closed');
  });

  it('servers settling the same doubt end with one verdict', async () => {
    const row = { name: 'Odd One', tier: 2, answerId: null, typed: 'odd one', refused: false, source: null, model: 'm', counted: false };
    await showJudgements.put('q-1', 'oddone', { ...row, fits: false, unsure: true, searched: false });
    const [a, b] = await Promise.all([
      showJudgements.put('q-1', 'oddone', { ...row, fits: true, unsure: false, searched: true }),
      showJudgements.put('q-1', 'oddone', { ...row, fits: false, unsure: false, searched: true }),
    ]);
    expect(b.fits).toBe(a.fits);
    expect((await showJudgements.get('q-1', 'oddone'))?.fits).toBe(a.fits);
  });
});
