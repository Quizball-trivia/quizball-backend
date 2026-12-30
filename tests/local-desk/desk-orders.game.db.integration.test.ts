import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { discoverAdminRoutes, startGuardedTestServer } from './local-desk.test-server.js';
import { LANGS, line, noIdeasToday, open, order, question, throwaway, wipe } from './desk-line.js';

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
    await desk.createOrder(order(n, { market, difficulty }), TATO);
    const write = (await w.claim())!;
    await w.run(write);
    await w.done(write, { questions: Array.from({ length: n }, (_, i) => question(`${mark}${i}`, { difficulty })) });
    await w.all(mark);
    const ids = (await sql<Array<{ id: string }>>`SELECT id FROM harness.local_desk_questions WHERE state = 'ready' AND id <> ALL(${sql.array(before)}::uuid[])`).map((q) => q.id);
    expect(ids).toHaveLength(n);
    if (good) for (const id of ids) await desk.review(id, { game: 'moneyDrop', market, action: 'good', note: '' }, TATO);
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
    // Its history of the bank has the others, not this one.
    const history = await sql`SELECT question_id FROM daily_challenge_served_questions WHERE user_id = ${user}`;
    expect([history.length, history.some((h) => h.question_id === id)]).toEqual([s.questionCount - 1, false]);
  });

  it('in all twelve languages', async () => {
    await made(4);
    await allOn();
    for (const lang of LANGS) {
      const [q] = local(await play(await player('GE'), lang));
      expect(q, lang).toBeDefined();
      if (lang !== 'en') expect([q!.prompt.startsWith(`${lang} `), q!.options.every((o) => o.startsWith(`${lang} `))], lang).toEqual([true, true]);
    }
    const { localMoneyDrop } = await import('../../src/modules/daily-challenges/local-questions.js');
    const [one] = await localMoneyDrop(await player('GE'));
    for (const part of [one!.row.prompt, one!.row.category_name, ...one!.payload.options.map((o) => o.text)]) expect(Object.keys(part as object).sort()).toEqual([...LANGS].sort());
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
    await made(5);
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

  it('only what a person called good, nobody called bad and nobody took out', async () => {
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
    expect([switches.localQuestionsOn(), switches.localQuestionsOn(Date.now() + 4 * 60_000), switches.localQuestionsOn(Date.now() + 6 * 60_000)]).toEqual([true, true, false]);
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
    const local_ = await import('../../src/modules/daily-challenges/local-questions.js');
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
      expect(await local_.localMoneyDrop(user), off).toEqual([]);
      // The database says no by itself, whatever a server believes.
      expect(await sql`SELECT * FROM harness.local_desk_draw(${user})`, off).toHaveLength(0);
    }
    expect(await sql`SELECT 1 FROM harness.local_desk_served`).toHaveLength(0);
    await allOn();
    expect(await answer()).not.toBe(before);
    bank.mockRestore();
  });

  it('when the desk cannot be read the daily is the world\'s', async () => {
    await made(1);
    await allOn();
    await sql`ALTER FUNCTION harness.local_desk_draw(uuid) RENAME TO local_desk_draw_gone`;
    try {
      const s = await play(await player('GE'));
      expect([s.questions.length, local(s).length]).toEqual([s.questionCount, 0]);
    } finally { await sql`ALTER FUNCTION harness.local_desk_draw_gone(uuid) RENAME TO local_desk_draw`; }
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

  it('it stays out of the question bank also while its country is on', async () => {
    const [id] = await made(1);
    await allOn();
    await play(await player('GE'));
    expect(await sql`SELECT 1 FROM public.questions WHERE id = ${id!}`).toHaveLength(0);
    expect((await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM public.questions t WHERE to_jsonb(t)::text LIKE ${`%${MARK}%`}`)[0]!.n).toBe(0);
  });
});
