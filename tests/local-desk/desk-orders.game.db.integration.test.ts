import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { discoverAdminRoutes, startGuardedTestServer } from './local-desk.test-server.js';
import { LANGS, line, noIdeasToday, oldOrder, open, order, question, throwaway, wipe, seenOf } from './desk-line.js';

// The step into the game: a question made at the desk in a player's Money Drop, and all the ways it must not get there.

const TEST_DB = process.env.DESK_GAME_TEST_DATABASE_URL;
if (TEST_DB) process.env.DATABASE_URL = throwaway(TEST_DB);

const MARK = 'zorpquax';
const TATO = { id: '00000000-0000-4000-8000-00000000d001', name: 'Tarn Editor', isAdmin: false };
const OTHER = { id: '00000000-0000-4000-8000-00000000d002', name: 'Orvel Editor', isAdmin: true };
type Session = { questionCount: number; questions: Array<{ id: string; category: string; difficulty: string; prompt: string; options: string[]; correctAnswerIndex: number }> };

(TEST_DB ? describe : describe.skip)('a desk question in Money Drop', () => {
  let sql: typeof import('../../src/db/index.js').sql;
  let desk: typeof import('../../src/modules/harness/harness.local-desk.js').localDesk;
  let daily: typeof import('../../src/modules/daily-challenges/daily-challenges.service.js').dailyChallengesService;
  let switches: typeof import('../../src/modules/daily-challenges/local-questions.js');
  let w: ReturnType<typeof line>;
  const category = randomUUID();

  const player = async (country: string | null) => {
    const id = randomUUID();
    await sql`INSERT INTO users (id, email, nickname, role, country) VALUES (${id}, ${`${id}@example.invalid`}, ${id.slice(0, 12)}, 'user', ${country})`;
    return id;
  };
  const set = async (key: string, value: unknown) => {
    await sql`INSERT INTO harness.policies (key, value) VALUES (${key}, ${sql.json(value as never)}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    await switches.readLocalSwitch();
  };
  const allOn = async () => { await set('local-content.on', true); await set('local-content.market.ge.on', true); await set('local-content.places.money-drop', 1); };
  /** Made by the real line; `good`: a person said so. */
  const made = async (n: number, good = true, market = 'ge', difficulty = 'easy') => {
    const before = (await sql<Array<{ id: string }>>`SELECT id FROM harness.local_desk_questions`).map((q) => q.id);
    const mark = `${MARK} ${randomUUID().slice(0, 8)}`;
    await oldOrder(sql, order(n, { market, difficulty }), TATO);
    const write = (await w.claim())!;
    await w.run(write);
    await w.done(write, { questions: Array.from({ length: n }, (_, i) => question(`${mark}${i}`, { difficulty })) });
    await w.all(mark);
    const ids = (await sql<Array<{ id: string }>>`SELECT id FROM harness.local_desk_questions WHERE state = 'ready' AND id <> ALL(${sql.array(before)}::uuid[])`).map((q) => q.id);
    expect(ids).toHaveLength(n);
    // As HQ does every half hour: nothing is dealt from the shelf.
    await sql`SELECT harness.local_shelf_joins()`;
    if (good) for (const id of ids) await desk.review(id, { game: 'moneyDrop', market, action: 'good', note: '', seen: await seenOf(sql, id, market) }, TATO);
    return ids;
  };
  const play = async (user: string, locale = 'ka') => (await daily.getChallengeSession(user, 'moneyDrop', locale)) as unknown as Session;
  const local = (s: Session) => s.questions.filter((q) => q.prompt.includes(MARK));
  /** As on the next days. */
  const daysLater = (n: number) => sql`UPDATE harness.local_desk_served SET day = day - ${n}::int`;

  beforeAll(async () => {
    ({ sql } = await import('../../src/db/index.js'));
    ({ localDesk: desk } = await import('../../src/modules/harness/harness.local-desk.js'));
    ({ dailyChallengesService: daily } = await import('../../src/modules/daily-challenges/daily-challenges.service.js'));
    switches = await import('../../src/modules/daily-challenges/local-questions.js');
    w = line(sql);
    await sql`INSERT INTO categories (id, slug, name, is_active) VALUES (${category}, 'tarnwick-ordinary', '{"en": "Tarnwick"}', true)`;
    for (let i = 0; i < 30; i += 1) {
      const q = question(`plain ${i}`);
      const [{ id }] = await sql<Array<{ id: string }>>`INSERT INTO questions (category_id, type, difficulty, status, prompt) VALUES (${category}, 'mcq_single', ${['easy', 'medium', 'hard'][i % 3]!}, 'published', ${sql.json(q.prompt)}) RETURNING id`;
      await sql`INSERT INTO question_payloads (question_id, payload) VALUES (${id}, ${sql.json({ type: 'mcq_single', options: q.options.map((o) => ({ id: randomUUID(), ...o })) } as never)})`;
    }
  });
  beforeEach(async () => {
    await wipe(sql); await open(sql); await noIdeasToday(sql);
    await sql`DELETE FROM harness.policies WHERE key LIKE 'local-content.%on' OR key = 'local-content.places.money-drop'`;
    switches.forgetLocalSwitch();
  });
  afterAll(async () => { vi.restoreAllMocks(); await (await import('../../src/db/index.js')).disconnectDb(); });

  it('one of the day\'s questions is the country\'s, whole, in the place of one of its level', async () => {
    const [id] = await made(1);
    await allOn();
    const user = await player('GE');
    const s = await play(user);
    expect(s.questions).toHaveLength(s.questionCount);
    expect(new Set(s.questions.map((q) => q.id)).size).toBe(s.questionCount);
    expect(local(s)).toEqual([expect.objectContaining({ id, category: 'ადგილობრივი ფეხბურთი', difficulty: 'easy', correctAnswerIndex: 1 })]);
    expect(local(s)[0]!.options).toHaveLength(4);
    const levels = ['easy', 'medium', 'hard'];
    expect(s.questions.map((q) => levels.indexOf(q.difficulty))).toEqual(s.questions.map((q) => levels.indexOf(q.difficulty)).sort());
    // It is one of the bank like the others, and so it stands in their history.
    const history = await sql`SELECT question_id FROM daily_challenge_served_questions WHERE user_id = ${user}`;
    expect([history.length, history.some((h) => h.question_id === id)]).toEqual([s.questionCount, true]);
  });

  it('in all twelve languages', async () => {
    await made(4);
    await allOn();
    for (const lang of LANGS) {
      const [q] = local(await play(await player('GE'), lang));
      expect(q, lang).toBeDefined();
      if (lang !== 'en') expect([q!.prompt.startsWith(`${lang} `), q!.options.every((o) => o.startsWith(`${lang} `))], lang).toEqual([true, true]);
    }
    const one = await switches.drawLocal(await player('GE'), 'moneyDrop', {}, (found) => ({ took: [found[0]!.row.id], set: found[0]! }));
    for (const part of [one!.row.prompt, one!.row.category_name, ...(one!.row.payload as unknown as { options: Array<{ text: object }> }).options.map((o) => o.text)]) expect(Object.keys(part as object).sort()).toEqual([...LANGS].sort());
  });

  it('never twice for the same player: not the same day, not later, not from two tabs', async () => {
    await made(2);
    await allOn();
    const user = await player('GE');
    const seen: string[] = [];
    for (let day = 0; day < 6; day += 1) {
      const tabs = await Promise.all([play(user), play(user), play(user)]);
      const now = tabs.flatMap((s) => local(s).map((q) => q.id));
      expect(now.length).toBeLessThanOrEqual(1);
      seen.push(...now);
      expect(local(await play(user))).toHaveLength(0);
      await daysLater(1);
    }
    expect(seen).toHaveLength(2);
    expect(new Set(seen).size).toBe(2);
    // Somebody else still gets them.
    expect(local(await play(await player('GE')))).toHaveLength(1);
  });

  it('at most the share HQ set, and a hard one only every third day', async () => {
    // One by one: those of one order have the same answers here in all languages but English, and no answer comes twice in a set.
    for (let i = 0; i < 5; i += 1) await made(1);
    await allOn();
    expect(local(await play(await player('GE')))).toHaveLength(1);
    await set('local-content.places.money-drop', 2);
    expect(local(await play(await player('GE')))).toHaveLength(2);
    await set('local-content.places.money-drop', 99);
    const most = await play(await player('GE'));
    expect([local(most).length, most.questions.length]).toEqual([5, most.questionCount]);
    await wipe(sql); await noIdeasToday(sql);
    await made(1, true, 'ge', 'hard');
    const third = (await sql<Array<{ yes: boolean }>>`SELECT ((now() AT TIME ZONE 'UTC')::date - date '2026-01-01') % 3 = 0 AS yes`)[0]!.yes;
    expect(local(await play(await player('GE')))).toHaveLength(third ? 1 : 0);
  });

  it('of two people a no counts, until somebody brings it back', async () => {
    const [id] = await made(1, false);
    await allOn();
    const plays = async () => (await play(await player('GE')).then(local)).map((q) => q.id);
    const say = async (action: 'good' | 'not_good', who: typeof TATO) => desk.review(id!, { game: 'moneyDrop', market: 'ge', action, note: '', seen: await seenOf(sql, id!), ...(action === 'good' ? {} : { reason: 'too_hard' as const }) }, who);
    await say('good', OTHER);
    expect(await plays()).toEqual([id]);
    await say('not_good', TATO);
    expect(await plays()).toEqual([]);
    await expect(say('good', OTHER)).rejects.toThrow(/Bring it back/);
    await desk.bringBack(id!, { game: 'moneyDrop', market: 'ge', text: await seenOf(sql, id!), seen: await sql<Array<{ id: string; at: string }>>`SELECT id, marked_at::text AS at FROM harness.content_marks WHERE mark = 'bad' AND settled_at IS NULL` }, OTHER);
    expect(await plays()).toEqual([id]);
  });

  it('only what a person called good, not one sent back since and none taken out', async () => {
    await made(1, false);
    await allOn();
    const nobody = async () => expect(local(await play(await player('GE')))).toHaveLength(0);
    await nobody();
    const [id] = await made(1);
    expect(local(await play(await player('GE'))).map((q) => q.id)).toEqual([id]);
    const change = await desk.review(id!, { game: 'moneyDrop', market: 'ge', action: 'change', note: 'Another word' }, OTHER);
    await nobody();
    await desk.undoDecision(change.decisionId, OTHER);
    expect(local(await play(await player('GE')))).toHaveLength(1);
    await desk.review(id!, { game: 'moneyDrop', market: 'ge', action: 'not_good', reason: 'fact_wrong', note: '' }, OTHER);
    await nobody();
  });

  it('a desk country is one country of players: Austria is not Germany, Belgium not the Netherlands, and nobody else has one', async () => {
    const all = { ge: 'GE', tr: 'TR', uk: 'GB', de: 'DE', es: 'ES', it: 'IT', fr: 'FR', br: 'BR' };
    await allOn();
    for (const market of Object.keys(all)) { await sql`UPDATE harness.local_desk_orders SET night_day = night_day - 1`; await made(1, true, market); await set(`local-content.market.${market}.on`, true); }
    const got = async (country: string | null) => local(await play(await player(country)));
    for (const [market, country] of Object.entries(all)) {
      const [q] = await got(country);
      expect((await sql`SELECT country FROM harness.local_desk_questions WHERE id = ${q!.id}`)[0]!.country, country).toBe(market);
    }
    for (const country of ['AT', 'CH', 'BE', 'IE', 'CY', 'AD', 'AZ', 'US', null]) expect(await got(country), String(country)).toHaveLength(0);
    // Only Germany on, and an Austrian.
    for (const market of Object.keys(all)) if (market !== 'de') await set(`local-content.market.${market}.on`, false);
    expect([(await got('AT')).length, (await got('DE')).length, (await got('GE')).length]).toEqual([0, 1, 0]);
    expect((await sql`SELECT string_agg(coalesce(harness.local_desk_country(c), '-'), ' ' ORDER BY n) AS m FROM unnest(ARRAY['PT', 'AR', 'NL', ' ge ', 'gb', 'XK', 'GB-NIR', 'GB-ENG', 'UK', '', NULL]) WITH ORDINALITY AS x (c, n)`)[0]!.m).toBe('pt ar nl ge uk - - - - - -');
    const guest = await daily.getGuestChallengeSession('moneyDrop', 'ka');
    expect(JSON.stringify(guest)).not.toContain(MARK);
  });

  it('whether it is on stands in memory: a player\'s way asks nobody, not read yet or not for long is off, and the timer holds up nothing', async () => {
    await made(3);
    await allOn();
    switches.forgetLocalSwitch();
    expect(local(await play(await player('GE')))).toHaveLength(0);
    await switches.readLocalSwitch();
    expect([switches.localQuestionsOn('moneyDrop'), switches.localQuestionsOn('moneyDrop', Date.now() + 4 * 60_000), switches.localQuestionsOn('moneyDrop', Date.now() + 6 * 60_000), switches.localQuestionsOn('careerPath'), switches.localQuestionsOn('trueFalse')]).toEqual([true, true, false, false, false]);
    const every = vi.spyOn(globalThis, 'setInterval');
    switches.startLocalQuestionsTimer(); switches.startLocalQuestionsTimer();
    expect(every).toHaveBeenCalledTimes(1);
    expect((every.mock.results[0]!.value as NodeJS.Timeout).hasRef()).toBe(false);
    switches.stopLocalQuestionsTimer();
    every.mockRestore();
  });

  it('with any switch off the answer is the same, byte for byte, and nothing is asked or written', async () => {
    const { dailyChallengesRepo } = await import('../../src/modules/daily-challenges/daily-challenges.repo.js');
    const rows = await dailyChallengesRepo.listPublishedQuestionsByTypeAndCategories('mcq_single', [], { limit: 30, excludeImagePayloads: true });
    const bank = vi.spyOn(dailyChallengesRepo, 'listPublishedQuestionsByTypeAndCategories').mockResolvedValue(rows);
    const user = await player('GE');
    const answer = async () => {
      let seed = 7;
      const random = vi.spyOn(Math, 'random').mockImplementation(() => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; });
      await sql`DELETE FROM daily_challenge_served_questions WHERE user_id = ${user}`;
      try { return JSON.stringify(await play(user)); } finally { random.mockRestore(); }
    };
    const before = await answer();
    await made(5);
    expect(await answer()).toBe(before);
    for (const off of ['local-content.on', 'local-content.market.ge.on', 'local-content.places.money-drop']) {
      await allOn();
      await set(off, off.includes('places') ? 0 : false);
      expect(await answer(), off).toBe(before);
      expect(await switches.drawLocal(user, 'moneyDrop', {}, () => { throw new Error('asked'); }), off).toBeNull();
      // The database says no by itself, whatever a server believes.
      expect(await sql`SELECT * FROM harness.local_draw(${user}, 'moneyDrop')`, off).toHaveLength(0);
    }
    expect(await sql`SELECT 1 FROM harness.local_desk_served`).toHaveLength(0);
    await allOn();
    expect(await answer()).not.toBe(before);
    bank.mockRestore();
  });

  it('when the desk cannot be read the daily is the world\'s', async () => {
    await made(1);
    await allOn();
    await sql`ALTER FUNCTION harness.local_draw(uuid, text, uuid[], boolean) RENAME TO local_draw_gone`;
    try {
      const s = await play(await player('GE'));
      expect([s.questions.length, local(s).length]).toEqual([s.questionCount, 0]);
    } finally { await sql`ALTER FUNCTION harness.local_draw_gone(uuid, text, uuid[], boolean) RENAME TO local_draw`; }
  });

  describe('a game that keeps its set for the day', () => {
    type View = { id: string; version: number; items: Array<{ id: string; prompt: string; options: string[] } | null>; itemCount: number };
    let attempts: typeof import('../../src/modules/daily-challenges/verified/attempt.service.js').dailyChallengeAttempts;
    beforeAll(async () => { ({ dailyChallengeAttempts: attempts } = await import('../../src/modules/daily-challenges/verified/attempt.service.js')); });
    const kept = async (id: string) => (await sql<Array<{ items: Array<{ id: string; prompt: string; desk?: boolean; spare?: { id: string; prompt: string; options: string[]; correctAnswerIndex: number } }> }>>`SELECT items FROM daily_challenge_attempts WHERE id = ${id}`)[0]!.items;
    /** Started, with the place of the desk's question in it, all before that one played. */
    const upTo = async (user: string) => {
      const me = { kind: 'member' as const, userId: user };
      const started = await attempts.start(me, 'moneyDrop', 'ka') as { attempt: View };
      const at = (await kept(started.attempt.id)).findIndex((x) => x.desk);
      let view = started.attempt;
      for (let i = 0; i < at; i += 1) {
        view = (await attempts.open(me, view.id, i)).attempt as View;
        view = (await attempts.act(me, view.id, { index: i, version: view.version, action: { type: 'timeout' } })).attempt as View;
      }
      return { me, id: started.attempt.id, at, started, open: async () => (await attempts.open(me, started.attempt.id, at)).attempt as View };
    };

    it('shows it when it is opened, and never tells the browser which one it is or what would stand in', async () => {
      await made(1, true, 'ge', 'easy'); await allOn();
      const g = await upTo(await player('GE'));
      expect(g.at).toBeGreaterThanOrEqual(0);
      expect(JSON.stringify(g.started)).not.toMatch(/"desk"|"spare"|zorpquax/);
      const view = await g.open();
      expect(view.items[g.at]!.prompt).toContain(MARK);
      expect(JSON.stringify(view)).not.toMatch(/"desk"|"spare"/);
      // The set that goes to the browser whole is not told either.
      expect(JSON.stringify(await play(await player('GE')))).not.toMatch(/"desk"|"spare"/);
    });

    const withdrawn: Array<[string, (id: string) => Promise<unknown>]> = [
      ['the fact is called wrong', (id) => desk.review(id, { game: 'moneyDrop', market: 'ge', action: 'not_good', reason: 'fact_wrong', note: '' }, OTHER)],
      ['somebody wants it changed', (id) => desk.review(id, { game: 'moneyDrop', market: 'ge', action: 'change', note: 'Another word' }, OTHER)],
      ['its country is switched off', () => set('local-content.market.ge.on', false)],
      ['all of it is switched off', () => set('local-content.on', false)],
      ['no place is left for it', () => set('local-content.places.money-drop', 0)],
    ];
    it.each(withdrawn)('before it was opened %s: the bank\'s question it had displaced comes instead', async (_what, change) => {
      const [id] = await made(1); await allOn();
      const user = await player('GE');
      const g = await upTo(user);
      const spare = (await kept(g.id))[g.at]!.spare!;
      await change(id!);
      const view = await g.open();
      expect(view.items[g.at]!.prompt).toBe(spare.prompt);
      expect(view.items[g.at]!.options).toEqual(spare.options);
      expect(JSON.stringify([view, await kept(g.id)])).not.toContain(MARK);
      expect(await sql`SELECT 1 FROM daily_challenge_served_questions WHERE user_id = ${user} AND question_id = ${spare.id}`).toHaveLength(1);
      // Played like any other: its right answer is its own.
      const out = await attempts.act(g.me, g.id, { index: g.at, version: view.version, action: { type: 'bet', allocations: spare.options.map((_, i) => (i === spare.correctAnswerIndex ? 1000 : 0)), auto: false } });
      expect((out.attempt as unknown as { reveals: Array<{ correctAnswerIndex: number }> }).reveals[g.at]!.correctAnswerIndex).toBe(spare.correctAnswerIndex);
    });

    it('once it is open it stays, whatever happens to it', async () => {
      const [id] = await made(1); await allOn();
      const g = await upTo(await player('GE'));
      await g.open();
      await withdrawn[0]![1](id!);
      expect((await g.open()).items[g.at]!.prompt).toContain(MARK);
      expect(((await attempts.get(g.me, g.id)).attempt as View).items[g.at]!.prompt).toContain(MARK);
    });

    it('when nobody can say, it gives way; a game without one is asked nothing', async () => {
      await made(1); await allOn();
      const g = await upTo(await player('GE'));
      await sql`ALTER FUNCTION harness.local_plays(uuid, text, uuid, text) RENAME TO local_plays_gone`;
      try { expect((await g.open()).items[g.at]!.prompt).not.toContain(MARK); } finally { await sql`ALTER FUNCTION harness.local_plays_gone(uuid, text, uuid, text) RENAME TO local_plays`; }

      const local_ = await import('../../src/modules/daily-challenges/local-questions.js');
      const user = await player('ES');
      const me = { kind: 'member' as const, userId: user };
      const { attempt } = await attempts.start(me, 'moneyDrop', 'ka') as { attempt: View };
      expect((await kept(attempt.id)).some((x) => x.desk || x.spare)).toBe(false);
      const { items } = (await sql<Array<{ items: unknown[] }>>`SELECT items FROM daily_challenge_attempts WHERE id = ${attempt.id}`)[0]!;
      expect(items.some(local_.isDeskItem)).toBe(false);
      // Nothing the database would be asked is even there to be asked.
      await sql`ALTER FUNCTION harness.local_plays(uuid, text, uuid, text) RENAME TO local_plays_gone`;
      const { logger } = await import('../../src/core/logger.js');
      const warn = vi.spyOn(logger, 'warn');
      try { expect(((await attempts.open(me, attempt.id, 0)).attempt as View).items[0]).not.toBeNull(); expect(warn).not.toHaveBeenCalled(); } finally { warn.mockRestore(); await sql`ALTER FUNCTION harness.local_plays_gone(uuid, text, uuid, text) RENAME TO local_plays`; }
    });
  });

  it('with its country on and the question approved, no other way a player has shows it', async () => {
    const [id] = await made(1);
    await allOn();
    const user = await player('GE');
    expect(local(await play(user))).toHaveLength(1);
    const { routes } = await import('../../src/http/routes/index.js');
    const { errorHandler } = await import('../../src/http/middleware/error-handler.js');
    const auth = await import('../../src/modules/auth/index.js');
    const { usersService } = await import('../../src/modules/users/index.js');
    const spies = [
      vi.spyOn(auth, 'getAuthProvider').mockReturnValue({ verifyToken: async (token: string) => ({ provider: 'supabase', subject: token }) } as never),
      vi.spyOn(usersService, 'getOrCreateFromIdentity').mockResolvedValue({ id: user, email: 'p@example.invalid', role: 'user', nickname: 'P', country: 'GE', preferred_language: 'ka', onboarding_complete: true, total_xp: 0, created_at: new Date().toISOString(), partner_slug: null } as never),
    ];
    const server = await startGuardedTestServer(routes, errorHandler);
    try {
      const seen: string[] = [];
      let answered = 0;
      for (const r of discoverAdminRoutes(routes).playerRoutes.filter((x) => x.method === 'GET' && x.template.startsWith('/api/v1') && !/\/(stream|events)$/.test(x.template))) {
        const path = r.template.replace(/:[A-Za-z0-9_]*id[A-Za-z0-9_]*(\([^)]*\))?/gi, id!).replace(/:([A-Za-z0-9_]+)(\([^)]*\))?/g, 'moneyDrop');
        const res = await server.send({ method: 'GET', path, token: 'p' });
        if (res.status === 200) answered += 1;
        if (res.text.includes(MARK)) seen.push(path);
      }
      expect(seen).toEqual([]);
      expect(answered).toBeGreaterThan(50);
      expect((await server.send({ method: 'POST', path: '/api/v1/daily-challenges/moneyDrop/session', token: 'p', body: { locale: 'ka' } })).status).toBe(200);
    } finally { await server.close(); for (const x of spies) x.mockRestore(); }
  }, 60_000);

  it('in the question bank it is of its country alone, also while that is on', async () => {
    const [id] = await made(1);
    await allOn();
    await play(await player('GE'));
    expect(await sql`SELECT visibility, ranked_eligible FROM public.questions WHERE id = ${id!}`).toEqual([{ visibility: 'local', ranked_eligible: false }]);
    expect((await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM public.questions t WHERE visibility <> 'local' AND to_jsonb(t)::text LIKE ${`%${MARK}%`}`)[0]!.n).toBe(0);
  });
});
