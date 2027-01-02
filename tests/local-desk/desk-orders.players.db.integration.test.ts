import { readdir, readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { byHand, line, noIdeasToday, oldOrder, open, order, question, throwaway, ALL_PASSED, seenOf } from './desk-line.js';
import { ordinaryLine, written } from './local-line.js';
import { discoverAdminRoutes, startGuardedTestServer, type GuardedTestServer } from './local-desk.test-server.js';

// Players see nothing of a desk question while its country is off: asked of every route that is not the admins', of what
// deals questions, of the caches, and of every table a player's request can reach.

const TEST_DB = process.env.DESK_PLAYERS_TEST_DATABASE_URL;
if (TEST_DB) process.env.DATABASE_URL = throwaway(TEST_DB);

/** Stands in every text and every language of the desk's questions, and nowhere else. */
const MARK = 'zorpquax';
/** The same of ordinary questions: a route that shows none of these proves nothing. */
const KNOWN = 'glimtharn';
const JOURNEYS = ['/api/v1/questions', '/api/v1/questions/:id', '/api/v1/categories', '/api/v1/daily-challenges', '/api/v1/daily-challenges/recommendations', '/api/v1/lobbies/public', '/api/v1/campaign-quizzes', '/api/v1/guest/zone-match/categories', '/api/v1/zone-match/categories/me', '/api/v1/users/me'];
const PLAYER = '00000000-0000-4000-8000-00000000b001';
const TATO = { id: '00000000-0000-4000-8000-00000000d001', name: 'Tarn Editor', isAdmin: false };

(TEST_DB ? describe : describe.skip)('players and the questions of a country that is not switched on', () => {
  let sql: typeof import('../../src/db/index.js').sql;
  let server: GuardedTestServer;
  let routes: typeof import('../../src/http/routes/index.js').routes;
  const spies: Array<{ mockRestore(): void }> = [];
  /** Of the desk: one in each state, two of them ready. */
  let hidden: string[] = [];
  /** Of the ordinary line, in the question bank: for this player's country and for one that is switched on. */
  let inBank: string[] = [];
  let ordinary = '';
  const category = randomUUID();
  /** Categories of Kick Off topics: one of this player's country that is being filled, one of another country that is open. */
  const topicIn: Record<string, string> = { ge: randomUUID(), fr: randomUUID() };

  beforeAll(async () => {
    const db = await import('../../src/db/index.js');
    sql = db.sql;
    ({ routes } = await import('../../src/http/routes/index.js'));
    const { errorHandler } = await import('../../src/http/middleware/error-handler.js');
    const auth = await import('../../src/modules/auth/index.js');
    const users = await import('../../src/modules/users/index.js');
    spies.push(vi.spyOn(auth, 'getAuthProvider').mockReturnValue({ verifyToken: async (token: string) => ({ provider: 'supabase', subject: token }) } as never));
    spies.push(vi.spyOn(users.usersService, 'getOrCreateFromIdentity').mockResolvedValue({
      id: PLAYER, email: 'player@example.invalid', role: 'user', nickname: 'Player', phone_number: null, phone_verified_at: null, country: 'GE', avatar_url: null, avatar_customization: null,
      favorite_club: null, preferred_language: 'ka', onboarding_complete: true, total_xp: 0, created_at: new Date().toISOString(), partner_slug: null,
    } as never));
    server = await startGuardedTestServer(routes, errorHandler);
    await sql`INSERT INTO users (id, email, nickname, role, country) VALUES (${PLAYER}, 'player@example.invalid', 'Player', 'user', 'GE') ON CONFLICT (id) DO NOTHING`;

    // Ordinary questions, in a category at home in the same country.
    await sql`INSERT INTO categories (id, slug, name, is_active, market) VALUES (${category}, 'tarnwick-ordinary', ${sql.json({ en: `Tarnwick ${KNOWN}` })}, true, 'ge')`;
    for (let i = 0; i < 30; i += 1) {
      const q = question(`${KNOWN} ${i}`);
      const [{ id }] = await sql<Array<{ id: string }>>`INSERT INTO questions (category_id, type, difficulty, status, prompt) VALUES (${category}, 'mcq_single', ${['easy', 'medium', 'hard'][i % 3]!}, 'published', ${sql.json(q.prompt)}) RETURNING id`;
      await sql`INSERT INTO question_payloads (question_id, payload) VALUES (${id}, ${sql.json({ type: 'mcq_single', options: q.options.map((o) => ({ id: randomUUID(), ...o })) } as never)})`;
      ordinary = id;
    }

    // Orders through the real line, stopped at every step on the way.
    await open(sql);
    await noIdeasToday(sql);
    const { localDesk } = await import('../../src/modules/harness/harness.local-desk.js');
    const w = line(sql);
    await oldOrder(sql, order(2, { topic: MARK }), TATO);
    await w.all(MARK, 2);
    for (const steps of [1, 4, 5]) {
      await oldOrder(sql, order(1, { topic: MARK, market: ['tr', 'es', 'it'][[1, 4, 5].indexOf(steps)] }), TATO);
      for (let i = 0; i < steps; i += 1) await w.step(`${MARK} ${steps}`);
      await sql`UPDATE harness.local_desk_jobs SET status = 'cancelled' WHERE status = 'queued'`;
    }
    const rows = await sql<Array<{ id: string; state: string }>>`SELECT id, state FROM harness.local_desk_questions`;
    expect(rows.map((r) => r.state).sort()).toEqual(['checked', 'ready', 'ready', 'translated', 'written']);
    // Made by hand, checked and not, and called good: nothing but the country's switch is missing.
    const { importQuestions, readChecks, readQuestions } = await import('../../scripts/desk-questions-import.lib.js');
    const hand = [byHand(`${MARK} hand`, 'g1'), byHand(`${MARK} hand two`, 'g2')];
    await importQuestions(sql as never, readQuestions(hand), readChecks({ [hand[0]!.id]: ALL_PASSED, [hand[1]!.id]: { ...ALL_PASSED, blind: 'not done' } }, readQuestions(hand)), { write: true, target: 'local' });
    await localDesk.review(hand[0]!.id, { game: 'moneyDrop', market: 'ge', action: 'good', note: '', seen: await seenOf(sql, hand[0]!.id) }, TATO);
    // The ordinary line's, called good: for this country, whose switch is missing, and for one that is on.
    await sql`INSERT INTO harness.contracts (mode, version, body, active, created_by) VALUES ('classic', 1, '{}', true, 'test') ON CONFLICT DO NOTHING`.catch(() => undefined);
    for (const market of ['ge', 'fr']) {
      const made = await localDesk.createOrder(order(3, { topic: MARK, market, difficulty: 'mixed' }), TATO);
      const ids = await ordinaryLine(sql).all(made.id, `${MARK} ${market}`);
      for (const id of ids) await localDesk.review(id, { game: 'moneyDrop', market, action: 'good', note: '', seen: await seenOf(sql, id, market) }, TATO);
      inBank.push(...ids);
    }
    // What stands ready on the desk's own shelf is in the bank too, for its country alone.
    await sql`SELECT harness.local_shelf_joins()`;
    inBank.push(...(await sql<Array<{ id: string }>>`SELECT q.id FROM questions q JOIN harness.local_desk_questions d ON d.id = q.id`).map((r) => r.id));
    expect(inBank).toHaveLength(9);
    // And those of Kick Off topics of one country, by the same line, with their copies and numbers in Kick Off's own pool.
    for (const market of ['ge', 'fr']) {
      const id = topicIn[market]!;
      await sql`INSERT INTO categories (id, slug, name, is_active, market, market_only) VALUES (${id}, ${`topic-${market}`}, ${sql.json({ en: `Topic ${MARK}` })}, ${market === 'fr'}, ${market}, true)`;
      await sql`INSERT INTO harness.local_topics (country, slug, category_id, names, why, state, idea_id, editor_id, editor_name, started_at) VALUES (${market}, ${`topic-${market}`}, ${id}, '{"en": "Topic"}', '{"en": "x", "ka": "x"}', ${market === 'fr' ? 'open' : 'filling'}, ${randomUUID()}, ${TATO.id}, 'Tarn Editor', now())`;
      const [brief] = await sql<Array<{ id: string; category_id: string; difficulty: string }>>`INSERT INTO harness.briefs (mode, contract_version, category_id, difficulty, count, reason, source, topic, requested_by) VALUES ('classic', 1, ${id}, 'easy', 3, 'short', 'health', 'x', 'health') RETURNING id, category_id, difficulty`;
      const made = ordinaryLine(sql);
      for (let n = 0; n < 3; n += 1) {
        const item = await made.write(brief!);
        expect(await made.publish(item, `${MARK} topic ${market} ${n}`)).toBe('live');
        inBank.push(item.id);
        const q = written(`${MARK} topic ${market} ${n}`);
        await sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) VALUES ('zone_match', ${`zq-${item.id.slice(0, 8)}`}, 'easy', ${item.id}, ${sql.json({ id: `zq-${item.id.slice(0, 8)}`, category: { id, name: { en: `Topic ${MARK}` }, imageUrl: null, icon: null }, prompt: q.prompt, options: q.payload.options.map((o) => o.text), correctIndex: 1 } as never)}, ARRAY['mcq'])`;
        await sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) VALUES ('zone_match', ${`zs-${item.id.slice(0, 8)}`}, 'easy', ${`n${item.id}`}, ${sql.json({ id: `zs-${item.id.slice(0, 8)}`, category: { id }, prompt: { en: `How many ${MARK} cups ${market} ${n}?` }, unit: { en: 'cups' }, value: n + 3, precision: 0, kind: 'cups', source: 'x' } as never)}, ARRAY['stat'])`;
      }
    }
    hidden = [...new Set([...hand.map((q) => q.id), ...rows.map((r) => r.id), ...inBank])];
    // Local content is on for the world and for another country: only this one's switch is missing.
    await sql`INSERT INTO harness.policies (key, value) VALUES ('local-content.on', 'true'), ('local-content.market.fr.on', 'true'), ('local-content.places.money-drop', '1') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    for (const s of spies) s.mockRestore();
    await (await import('../../src/db/index.js')).disconnectDb();
  });

  const clean = (text: string) => !text.includes(MARK) && !hidden.some((id) => text.includes(id)) && !/local-football|Local football|ადგილობრივი ფეხბურთი/.test(text);

  it('the two ways to read the bank show ordinary questions and never one of the desk', async () => {
    const list = await server.send({ method: 'GET', path: '/api/v1/questions?limit=100&type=mcq_single', token: 'player' });
    expect(list.status).toBe(200);
    expect(list.text).toContain(KNOWN);
    expect(clean(list.text)).toBe(true);
    expect((await server.send({ method: 'GET', path: `/api/v1/questions/${ordinary}`, token: 'player' })).text).toContain(KNOWN);
    for (const id of hidden) expect((await server.send({ method: 'GET', path: `/api/v1/questions/${id}`, token: 'player' })).status).toBe(404);
  });

  it('no route but the desk itself shows one, asked twice, by a player, a guest and with the id of a desk question', async () => {
    const { playerRoutes } = discoverAdminRoutes(routes);
    const gets = playerRoutes.filter((r) => r.method === 'GET' && r.template.startsWith('/api/v1') && !/\/(stream|events)$/.test(r.template));
    expect(gets.length).toBeGreaterThan(100);
    const leaks: string[] = [];
    const answered = new Set<string>();
    const shown: string[] = [];
    for (let time = 0; time < 2; time += 1) {
      for (const route of gets) {
        for (const id of [undefined, hidden[0]!, ordinary]) {
          const path = id ? route.template.replace(/:[A-Za-z0-9_]*id[A-Za-z0-9_]*(\([^)]*\))?/gi, id).replace(/:([A-Za-z0-9_]+)(\([^)]*\))?/g, 'moneyDrop') : route.samplePath;
          if (id && path === route.template) continue;
          for (const token of ['player', undefined]) {
            const res = await server.send({ method: 'GET', path, token });
            if (res.status === 200) answered.add(route.template);
            if (res.text.includes(KNOWN)) shown.push(route.template);
            if (res.text.includes(MARK) || (res.status === 200 && !clean(res.text))) leaks.push(`${route.template} (${res.status})`);
          }
        }
      }
    }
    expect(leaks).toEqual([]);
    // A sweep of refusals would prove nothing: these are the ways a player really goes.
    for (const way of JOURNEYS) expect(answered, way).toContain(way);
    expect(answered.size).toBeGreaterThan(60);
    expect([...new Set(shown)]).toEqual(expect.arrayContaining(['/api/v1/questions', '/api/v1/categories']));
  }, 240_000);

  it('the category they stand in is not there for a player who asks for it by id; an ordinary one is', async () => {
    const [own] = await sql<Array<{ id: string }>>`SELECT id FROM categories WHERE slug = 'local-football-ge'`;
    for (const token of ['player', undefined]) {
      const res = await server.send({ method: 'GET', path: `/api/v1/categories/${own!.id}`, token });
      expect(res.status).toBe(404);
      expect(res.text).not.toMatch(/local-football|Local football/);
      expect((await server.send({ method: 'GET', path: `/api/v1/categories/${category}`, token })).status).toBe(200);
    }
    // Nor the category of a topic, being filled at home or open in another country.
    for (const id of Object.values(topicIn)) for (const token of ['player', undefined]) expect((await server.send({ method: 'GET', path: `/api/v1/categories/${id}`, token })).status).toBe(404);
    const { categoriesService } = await import('../../src/modules/categories/index.js');
    for (const [market, sees] of [['fr', true], ['ge', false], [null, false]] as const) expect(await categoriesService.getById(topicIn.fr!, { all: false, market }).then(() => true, () => false)).toBe(sees);
    expect((await categoriesService.getById(own!.id, { all: true })).id).toBe(own!.id);
  });

  it('Money Drop and the other games that deal from the bank deal none of them', async () => {
    const dealt: string[] = [];
    const deal = async (path: string, body: Record<string, unknown> = {}) => { const r = await server.send({ method: 'POST', path, token: 'player', body }); dealt.push(`${path} ${r.status}`); expect(clean(r.text), path).toBe(true); return r; };
    const { playerRoutes } = discoverAdminRoutes(routes);
    expect((await deal('/api/v1/daily-challenges/moneyDrop/session', { locale: 'ka' })).text).toContain(KNOWN);
    for (const type of ['trueFalse', 'footballJeopardy', 'countdown', 'clues', 'putInOrder', 'imposter', 'careerPath', 'highLow', 'footballLogic', 'missingXi']) await deal(`/api/v1/daily-challenges/${type}/session`, { locale: 'ka' });
    for (const route of playerRoutes.filter((r) => r.method === 'POST' && /round|question|session|practice|start|pack|board/i.test(r.template))) await deal(route.samplePath, { categoryId: category, category_id: category, locale: 'ka', bet: 10 });
    expect(dealt.length).toBeGreaterThan(20);
    expect((await sql<Array<{ id: string }>>`SELECT id FROM questions WHERE id = ANY(${hidden}::uuid[]) AND status = 'published'`).map((r) => r.id).sort()).toEqual([...inBank].sort());
  }, 120_000);

  it('Closest Wins takes no number question of a topic, and Kick Off deals one only at home and only once it is open', async () => {
    await sql`INSERT INTO harness.policies (key, value) VALUES ('closest_wins.kick_off', 'true') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    await (await import('../../src/modules/harness/harness.closest-wins.js')).closestWins.sync();
    expect(await sql`SELECT 1 FROM room_pool WHERE game = 'aproximado' AND payload::text LIKE ${`%${MARK}%`}`).toHaveLength(0);
    const { roomRepo } = await import('../../src/modules/room/room.repo.js');
    const from = async (market: string | null) => new Set((await roomRepo.pickPool('zone_match', [PLAYER], { easy: 50 }, 'mcq', null, null, 'pool', false, market)).map((r) => (r.payload as { category: { id: string } }).category.id));
    expect([await from('ge'), await from('fr'), await from(null)]).toEqual([new Set(), new Set([topicIn.fr]), new Set()]);
  });

  it('matches and lobbies: the categories, also from their five-minute memory, and the questions drawn for a match', async () => {
    const { lobbiesService } = await import('../../src/modules/lobbies/lobbies.service.js');
    const { questionsRepo } = await import('../../src/modules/questions/questions.repo.js');
    for (let time = 0; time < 2; time += 1) {
      const shown = JSON.stringify([
        await lobbiesService.selectRandomCategories(50, 1, 'mcq', [PLAYER]), await lobbiesService.selectRandomRankedCategories(50, [PLAYER]),
        await lobbiesService.selectRankedCategoriesForDraft({ count: 50, userIds: [PLAYER] }), await lobbiesService.listOfferedCategoryIds(),
      ]);
      expect(shown).toContain(category);
      expect(clean(shown)).toBe(true);
    }
    expect([...(await questionsRepo.getByIds(hidden)).keys()].sort()).toEqual([...inBank].sort());
  });

  it('no table, view or function of the public schema holds or reads one', async () => {
    const tables = await sql<Array<{ name: string }>>`SELECT c.oid::regclass::text AS name FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'm', 'v')`;
    expect(tables.length).toBeGreaterThan(150);
    const holding: string[] = [];
    for (const { name } of tables) {
      const [{ n }] = await sql.unsafe(`SELECT count(*)::int AS n FROM ${name} AS t WHERE to_jsonb(t)::text LIKE '%${MARK}%' OR to_jsonb(t)::text ~ '${hidden.join('|')}'`) as unknown as Array<{ n: number }>;
      if (n > 0) holding.push(name);
    }
    // The bank holds those of the ordinary line, and the row that says whose they are; both are asked for `visibility` by every game above.
    expect(holding.sort()).toEqual(['categories', 'daily_home_items', 'question_payloads', 'questions', 'room_pool']);
    expect(await sql`SELECT DISTINCT visibility, ranked_eligible FROM questions WHERE to_jsonb(questions)::text LIKE ${`%${MARK}%`}`).toEqual([{ visibility: 'local', ranked_eligible: false }]);
    const inBank = await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM public.questions t WHERE to_jsonb(t)::text LIKE ${`%${KNOWN}%`}`;
    expect(inBank[0]!.n).toBe(30);
    const readers = await sql`
      SELECT p.oid::regprocedure::text AS name FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.prosrc LIKE '%local_desk%'
      UNION ALL SELECT viewname::text FROM pg_views WHERE schemaname = 'public' AND definition LIKE '%local_desk%'`;
    expect(readers).toHaveLength(0);
    // Straight at the database, as somebody with the public key could try.
    for (const role of ['anon', 'authenticated']) {
      expect((await sql`SELECT has_table_privilege(${role}, 'harness.local_desk_questions', 'SELECT') OR has_schema_privilege(${role}, 'harness', 'USAGE') AS can`)[0]!.can).toBe(false);
    }
  }, 60_000);

  it('in the code only the desk of HQ knows these tables', async () => {
    const files = (await readdir('src', { recursive: true })).filter((f) => f.endsWith('.ts'));
    const knowing: string[] = [];
    for (const f of files) if (/local_desk_(questions|cards|briefs|jobs|orders)/.test(await readFile(join('src', f), 'utf8'))) knowing.push(f);
    expect(knowing.sort()).toEqual(['daily-types', 'home-checks', 'home-days', 'local-desk-orders', 'local-desk', 'refill'].map((f) => `modules/harness/harness.${f}.ts`));
  });
});
