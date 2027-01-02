import { afterEach, describe, expect, it, vi } from 'vitest';
import { loopbackRequest } from '../http/loopback-server.js';
import '../setup.js';

vi.mock('../../src/core/geo.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../src/core/geo.js')>()), detectCountryFromRequest: vi.fn(async () => null) }));
const { createApp } = await import('../../src/app.js');
/** Rows the next query gets; null: the real client, which these tests never use. */
const store = vi.hoisted(() => ({ rows: null as object[] | null }));
vi.mock('../../src/db/index.js', async (original) => {
  const real = await original<{ sql: (...a: unknown[]) => unknown }>();
  return { ...real, sql: new Proxy(real.sql, { apply: (target, self, args) => (store.rows ? Promise.resolve(store.rows) : Reflect.apply(target, self, args)) }) };
});
const names = vi.hoisted(() => ({ now: null as object | null }));
vi.mock('../../src/modules/footballers/footballers.names.js', async (original) => ({ ...(await original<object>()), currentFootballerNames: () => names.now, namesPending: () => false }));
const live = vi.hoisted(() => ({ on: false }));
vi.mock('../../src/modules/open-answers/open-answers.check.js', async (original) => ({ ...(await original<object>()), checksEnabled: () => live.on }));
const { trialBodySchema, trialGame, trialToday, tryOn, answerTrial } = await import('../../src/modules/harness/harness.answer-trial.js');
const { TRIAL_GAMES, clubNames } = await import('../../src/modules/harness/harness.answer-trial.games.js');

afterEach(() => { names.now = null; live.on = false; vi.restoreAllMocks(); });

describe('the games an answer can be tried in', () => {
  it('are each named once, and say how they are played', () => {
    expect(new Set(TRIAL_GAMES.map((g) => g.id)).size).toBe(TRIAL_GAMES.length);
    for (const g of TRIAL_GAMES) expect([g.id, /^[a-z0-9_-]{2,40}$/.test(g.id), g.name.length > 0, g.about.length > 20]).toEqual([g.id, true, true, true]);
  });
  it('are all the games where a player types an answer', () => {
    expect(TRIAL_GAMES.map((g) => g.id).sort()).toEqual([
      'card-detective', 'career-path', 'countdown', 'daily-tic-tac-toe', 'darts', 'last-answer', 'missing-xi', 'monday-show', 'name-chain', 'pass-chain', 'shared-player', 'sky-shot', 'squad-spin', 'tenable', 'tic-tac-toe', 'who-am-i',
    ]);
    expect(() => trialGame('chess')).toThrow(/No such game/);
  });
});

it('a refusal says nothing while the names are loading, a yes stands', async () => {
  const no = { judge: () => ({ verdict: 'refused' as const, means: null, note: '' }) };
  expect((await tryOn({ people: true }, no, 'Vexor')).verdict).toBe('not_ready');
  expect((await tryOn({ people: false }, no, 'Vexor')).verdict).toBe('refused');
  expect((await tryOn({ people: true }, { judge: () => ({ verdict: 'accepted', means: null, note: '' }) }, 'Vexor')).verdict).toBe('accepted');
  names.now = { holders: (text: string) => (text === 'Pell' ? ['p1'] : []), pending: () => false };
  expect(await tryOn({ people: true }, no, 'Vexor')).toEqual({ verdict: 'refused', means: null, note: '' });
  // Known, but not from this question: the reason is another one than an unknown name.
  expect(await tryOn({ people: true }, no, 'Pell')).toMatchObject({ verdict: 'refused', known: true, note: expect.stringContaining('knows') });
});

it('says of a Sky Shot answer what the game says: the list, a verdict given earlier, then a slip', async () => {
  const { skyShotContent } = await import('../../src/modules/sky-shot/sky-shot.service.js');
  const { buildMatcher } = await import('../../src/modules/sky-shot/sky-shot.match.js');
  const answers = [{ id: 'a1', name: { en: 'Mossford' }, tier: 1 }];
  const day = (open: boolean) => ({ day: '2030-01-05', prompts: [{ id: 'pebbles', kind: 'club', question: { en: 'Name a pebble club' }, rule: '', open, answers }], matchers: [buildMatcher(answers, false)] });
  const get = vi.spyOn(skyShotContent, 'get');
  const say = async (open: boolean, typed: string, row?: object) => {
    get.mockResolvedValue(new Map([['2030-01-05', day(open)]]) as never);
    store.rows = row ? [{ unsure: false, tier: 2, answerId: null, ...row }] : [];
    try { const said = await (await trialGame('sky-shot').open('2030-01-05:0'))!.judge(typed); return said.unlisted ? 'unlisted' : said.verdict; } finally { store.rows = null; }
  };
  expect(await say(true, 'Mossford FC')).toBe('accepted');
  expect(await say(true, 'Vale', { fits: true, name: 'Vale' })).toBe('accepted');
  // Its list is full: a yes to another name does not count, one to a listed name does.
  expect(await say(false, 'Vale', { fits: true, name: 'Vale' })).toBe('refused');
  expect(await say(false, 'Mossies', { fits: true, name: 'Mossford' })).toBe('accepted');
  expect(await say(true, 'Mosford')).toBe('accepted');
  expect(await say(true, 'Mosford', { fits: false, name: 'Mosford' })).toBe('refused');
  expect(await say(true, 'Vale')).toBe('refused');
  // With the live check on, what our list lacks is still said to be missing from it.
  live.on = true;
  expect(await say(true, 'Vale')).toBe('unlisted');
  expect(await say(true, 'Vale', { fits: false, unsure: true, name: 'Vale' })).toBe('unlisted');
  expect(await say(true, 'Mosford')).toBe('unlisted');
  expect(await say(true, 'Mossford FC')).toBe('accepted');
});

it('shows the first answers only, and says so with the total', async () => {
  names.now = {};
  const game = TRIAL_GAMES.find((g) => g.id === 'countdown')!;
  vi.spyOn(game, 'open').mockResolvedValue({ id: 'q', day: null, title: 'Moons', kind: 'many', ask: 'Moons', total: 90, answers: Array.from({ length: 90 }, (_, i) => `Moon ${i}`), judge: () => ({ verdict: 'accepted', means: 'Moon 1', note: '' }) });
  const said = await answerTrial.try('countdown', { question: 'q', typed: 'Moon 1' });
  expect(said).toMatchObject({ verdict: 'accepted', question: { total: 90 } });
  expect(said.question.answers.length).toBe(60);
  vi.spyOn(game, 'open').mockResolvedValue(null);
  await expect(answerTrial.try('countdown', { question: 'q', typed: 'x' })).rejects.toThrow(/not there/);
});

it('takes a question and a text and nothing else, and a day is Georgia’s', () => {
  expect(trialBodySchema.safeParse({ question: 'q', typed: ' ' }).success).toBe(false);
  expect(trialBodySchema.safeParse({ question: 'q', typed: 'x', user: 'u' }).success).toBe(false);
  expect(trialToday(new Date('2030-01-02T20:30:00Z'))).toBe('2030-01-03');
});

it('is closed to everybody but admins: these are the answers of days to come', async () => {
  const agent = await loopbackRequest(createApp());
  const base = '/api/v1/admin/harness';
  for (const path of [`${base}/answer-checks/games`, `${base}/answer-checks/games/tenable/questions`, `${base}/answer-tester`]) expect([path, (await agent.get(path)).status]).toEqual([path, 401]);
  expect((await agent.post(`${base}/answer-checks/games/tenable/try`).send({ question: 'q', typed: 'x' })).status).toBe(401);
});

it('says which footballer a Pass Chain question means: several have one name', async () => {
  const { passChainTrial } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
  vi.spyOn(passChainTrial, 'players').mockResolvedValue([{ id: 'p1', name: 'Zeddo', clubs: ['Mossford', 'Green Vale'] }, { id: 'p2', name: 'Zeddo', clubs: ['Pebble Town'] }]);
  vi.spyOn(passChainTrial, 'linked').mockResolvedValue([]);
  const ask = async (id: string) => (await trialGame('pass-chain').open(id))!.ask;
  expect(await ask('p1')).toContain('Zeddo here is the footballer who played for Mossford, Green Vale.');
  expect(await ask('p2')).toContain('Pebble Town');
});

it('writes a club without its letters only where that is no other club', () => {
  const all = ['AC Mossford', 'Inter Mossford', 'SL Vale', 'Pell 04 Harbour', 'Dru United'];
  expect(all.map((c) => clubNames(c, all))).toEqual([['AC Mossford'], ['Inter Mossford'], ['SL Vale', 'Vale'], ['Pell 04 Harbour', 'Pell Harbour'], ['Dru United']]);
});

describe('what the tester is told of a Tic Tac Toe square', () => {
  const clue = (family: 'manager' | 'teammate' | 'club', labelEn: string) => ({ id: labelEn, key: `${family}:moon`, family, labelEn, labelKa: labelEn });
  const view = { rows: [clue('manager', 'Zed Moonby'), clue('teammate', 'Pim Vale')], columns: [clue('club', 'Mossford')] };

  it('says coach for a coach and team-mate for a team-mate, with the rule of the game', async () => {
    const { tttAsk } = await import('../../src/modules/harness/harness.answer-trial.games.js');
    expect(tttAsk(view, 0)).toContain('1. Zed Moonby (coach: he played under this coach');
    expect(tttAsk(view, 0)).toMatch(/training session.*\n2\. Mossford\n/);
    expect(tttAsk(view, 3)).toContain('1. Pim Vale (team-mate: he is a different footballer');
    expect(tttAsk(view, 3)).toMatch(/friendly, a training session or a matchday squad/);
    expect(tttAsk(view, 0) + tttAsk(view, 3)).not.toMatch(/manager|teammate/i);
  });
});
