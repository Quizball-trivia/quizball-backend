import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { LANGS, line, noIdeasToday, oldOrder, open, order, question, throwaway, wipe, seenOf } from './desk-line.js';

// The one draw of the solo games: the country's own questions in Money Drop, Career Path, Missing XI and Countdown, and the
// world's set wherever they may not or cannot come.

const TEST_DB = process.env.LOCAL_DRAW_TEST_DATABASE_URL;
if (TEST_DB) process.env.DATABASE_URL = throwaway(TEST_DB);

const MARK = 'zorpquax';
const TATO = { id: '00000000-0000-4000-8000-00000000d001', name: 'Tarn Editor', isAdmin: false };
const GAMES = {
  moneyDrop: { type: 'mcq_single', places: 'money-drop', list: 'questions', settings: { categoryIds: [], questionCount: 5, startingMoney: 1000, secondsPerQuestion: 40 } },
  careerPath: { type: 'career_path', places: 'career-path', list: 'questions', settings: { categoryIds: [], questionCount: 3, secondsPerQuestion: 30 } },
  missingXi: { type: 'missing_xi', places: 'missing-xi', list: 'squads', settings: { categoryIds: [], squadCount: 3, secondsPerSquad: 60 } },
  countdown: { type: 'countdown_list', places: 'countdown', list: 'rounds', settings: { categoryIds: [], roundCount: 4, secondsPerRound: 30 } },
} as const;
type Game = keyof typeof GAMES;
const ALL = Object.keys(GAMES) as Game[];
const said = (en: string) => Object.fromEntries(LANGS.map((l) => [l, l === 'en' ? en : `${l} ${en}`]));
const payloadOf = (game: Game, mark: string): Record<string, unknown> => ({
  moneyDrop: { type: 'mcq_single', options: ['Arlan Moss', 'Teo Varga', 'Ilan Bruck', 'Mato Selik'].map((n, i) => ({ id: String(i), text: said(`${n} ${mark}`), is_correct: i === 1 })) },
  careerPath: { type: 'career_path', clubs: [said(`Tarnwick ${mark}`), said('Orvel')], display_answer: said(`Moss ${mark}`), accepted_answers: [`moss ${mark}`] },
  missingXi: { type: 'missing_xi', team: said(`Tarnwick ${mark}`), opponent: said('Orvel'), match_label: said('Cup final'), formation: '4-3-3', verified: { source: 'x', checkedAt: '2026-12-01' }, layout_version: 2,
    slots: Array.from({ length: 11 }, (_, i) => ({ id: `s${i}`, position: i ? 'MF' : 'GK', number: i + 1, x: 50, y: i * 9, name: said(`Player ${i} ${mark}`), accepted_answers: [`player ${i}`] })) },
  countdown: { type: 'countdown_list', prompt: said(`Clubs of ${mark}`), answer_groups: [{ id: 'a', display: said('Orvel'), accepted_answers: ['orvel'] }, { id: 'b', display: said('Tarnwick'), accepted_answers: ['tarnwick'] }] },
}[game]);

(TEST_DB ? describe : describe.skip)('the country\'s own questions in the solo games', () => {
  let sql: typeof import('../../src/db/index.js').sql;
  let daily: typeof import('../../src/modules/daily-challenges/daily-challenges.service.js').dailyChallengesService;
  let attempts: typeof import('../../src/modules/daily-challenges/verified/attempt.service.js').dailyChallengeAttempts;
  let switches: typeof import('../../src/modules/daily-challenges/local-questions.js');
  const category = randomUUID();

  const ask = async (game: Game, mark: string, { visibility = 'public', difficulty = 'easy', over = {} }: { visibility?: string; difficulty?: string; over?: Record<string, unknown> } = {}) => {
    const id = randomUUID();
    const where = visibility === 'local' ? sql`(SELECT id FROM categories WHERE slug = 'local-football-ge')` : sql`${category}::uuid`;
    await sql`INSERT INTO questions (id, category_id, type, difficulty, status, visibility, ranked_eligible, prompt) VALUES (${id}, ${where}, ${GAMES[game].type}, ${difficulty}, 'published', ${visibility}, ${visibility === 'public'}, ${sql.json(said(`Which one, ${mark}?`))})`;
    await sql`INSERT INTO question_payloads (question_id, payload) VALUES (${id}, ${sql.json({ ...payloadOf(game, mark), ...over } as never)})`;
    return id;
  };
  const word = (id: string, game: Game, mark: 'good' | 'bad', country = 'ge') => sql`INSERT INTO harness.content_marks (game, shelf, item_id, mark, member, member_id, text_seen) VALUES (${`local-${game}`}, ${`home:${country}`}, ${id}, ${mark}, 'x', 'x', harness.local_text_now(${id}::uuid))
    ON CONFLICT (game, shelf, item_id, member_id) DO UPDATE SET mark = EXCLUDED.mark, marked_at = now(), text_seen = EXCLUDED.text_seen`;
  /** One of the country's own: ready, in the bank, and called good by a person. */
  const home = async (game: Game, over: Parameters<typeof ask>[2] & { good?: boolean; country?: string; mark?: string } = {}) => {
    const id = await ask(game, `${over.mark ?? MARK} ${randomUUID().slice(0, 8)}`, { visibility: 'local', ...over });
    await sql`INSERT INTO daily_home_items (challenge_type, market, question_id, why, ready_at) VALUES (${game}, ${over.country ?? 'ge'}, ${id}, 'Of Tarnwick', now())`;
    if (over.good !== false) await word(id, game, 'good', over.country);
    return id;
  };
  const player = async (country: string | null) => {
    const id = randomUUID();
    await sql`INSERT INTO users (id, email, nickname, role, country) VALUES (${id}, ${`${id}@example.invalid`}, ${id.slice(0, 12)}, 'user', ${country})`;
    return id;
  };
  const set = async (key: string, value: unknown) => {
    await sql`INSERT INTO harness.policies (key, value) VALUES (${key}, ${sql.json(value as never)}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    await switches.readLocalSwitch();
  };
  const allOn = async (places = 1) => { await set('local-content.on', true); await set('local-content.market.ge.on', true); for (const g of ALL) await set(`local-content.places.${GAMES[g].places}`, places); };
  type Item = { id: string; difficulty?: string };
  const play = async (user: string, game: Game) => ((await daily.getChallengeSession(user, game, 'ka')) as unknown as Record<string, Item[]>)[GAMES[game].list]!;
  const hits = async (user: string, game: Game, ids: string[]) => (await play(user, game)).filter((q) => ids.includes(q.id)).map((q) => q.id);
  const third = async () => (await sql<Array<{ yes: boolean }>>`SELECT ((now() AT TIME ZONE 'UTC')::date - date '2026-01-01') % 3 = 0 AS yes`)[0]!.yes;

  const world = async (game: Game, levels = ['easy', 'medium']) => { for (let i = 0; i < 12; i += 1) await ask(game, `plain${game}${i}`, { difficulty: levels[i % levels.length] }); };
  beforeAll(async () => {
    ({ sql } = await import('../../src/db/index.js'));
    ({ dailyChallengesService: daily } = await import('../../src/modules/daily-challenges/daily-challenges.service.js'));
    ({ dailyChallengeAttempts: attempts } = await import('../../src/modules/daily-challenges/verified/attempt.service.js'));
    switches = await import('../../src/modules/daily-challenges/local-questions.js');
    await sql`INSERT INTO categories (id, slug, name, is_active) VALUES (${category}, 'tarnwick-draw', '{"en": "Tarnwick"}', true)`;
    for (const g of ALL) await sql`INSERT INTO daily_challenge_configs (challenge_type, is_active, settings) VALUES (${g}, true, ${sql.json(GAMES[g].settings as never)}) ON CONFLICT (challenge_type) DO UPDATE SET is_active = true, settings = EXCLUDED.settings`;
  });
  beforeEach(async () => {
    await sql`DELETE FROM daily_challenge_attempts`; await sql`DELETE FROM daily_home_items`; await sql`DELETE FROM daily_challenge_served_questions`; await sql`DELETE FROM question_payloads`; await sql`DELETE FROM questions`;
    await wipe(sql); await open(sql);
    await sql`DELETE FROM harness.policies WHERE key LIKE 'local-content.%' OR key = 'dailies.forgotten_to'`;
    await sql`UPDATE harness.policies SET value = '"wait_for_good"' WHERE key LIKE 'local_desk.gate.%'`;
    switches.forgetLocalSwitch();
  });
  afterAll(async () => { await (await import('../../src/db/index.js')).disconnectDb(); });

  describe.each(ALL)('%s', (game) => {
    beforeEach(async () => { await world(game); });

    it('gives a player of the country one, and nobody else: no other country, no player without one, no guest', async () => {
      const id = await home(game);
      const abroad = await home(game, { country: 'tr' });
      await allOn();
      const items = await play(await player('GE'), game);
      expect(items.filter((q) => q.id === id)).toHaveLength(1);
      expect(items.some((q) => q.id === abroad)).toBe(false);
      expect(new Set(items.map((q) => q.id)).size).toBe(items.length);
      expect(JSON.stringify(items)).not.toMatch(/"desk"|"spare"|"version":"/);
      // Turkey has one, and is not switched on.
      for (const country of ['TR', 'AT', 'DE', 'GB', null]) expect(await hits(await player(country), game, [id, abroad]), String(country)).toEqual([]);
      expect(JSON.stringify(await daily.getGuestChallengeSession(game, 'ka'))).not.toContain(MARK);
    });

    it('never one this player had, on whatever day and in whatever way; and nothing left is the world\'s set, whole', async () => {
      const ids = [await home(game), await home(game)];
      await allOn();
      const user = await player('GE');
      const seen: string[] = [];
      for (let day = 0; day < 5; day += 1) {
        const tabs = await Promise.all([hits(user, game, ids), hits(user, game, ids)]);
        expect(tabs.flat().length).toBe(day < 2 ? 1 : 0);
        seen.push(...tabs.flat());
        await sql`UPDATE harness.local_desk_served SET day = day - 1`;
      }
      expect([...seen].sort()).toEqual([...ids].sort());
      const wanted = { moneyDrop: 5, careerPath: 3, missingXi: 3, countdown: 4 }[game];
      expect(await play(user, game)).toHaveLength(wanted);
      // Had in the daily before any of this was there.
      const other = await player('GE');
      await sql`INSERT INTO daily_challenge_served_questions (user_id, question_id, served_at) SELECT ${other}, x, now() - interval '300 days' FROM unnest(${sql.array(ids)}::uuid[]) x`;
      expect(await hits(other, game, ids)).toEqual([]);
    });

    it('none without a person\'s good, none taken out, none before it is ready, none out of the bank', async () => {
      const id = await home(game, { good: false });
      await allOn();
      const got = async () => (await hits(await player('GE'), game, [id])).length;
      expect(await got()).toBe(0);
      await word(id, game, 'good');
      expect(await got()).toBe(1);
      for (const [off, on] of [[sql`UPDATE daily_home_items SET out_at = now()`, sql`UPDATE daily_home_items SET out_at = NULL`], [sql`UPDATE daily_home_items SET ready_at = NULL`, sql`UPDATE daily_home_items SET ready_at = now()`], [sql`UPDATE questions SET status = 'archived' WHERE id = ${id}`, sql`UPDATE questions SET status = 'published' WHERE id = ${id}`]] as const) {
        await off; expect(await got()).toBe(0);
        await on; expect(await got()).toBe(1);
      }
      await set('local_desk.gate.ge', 'anything');
      expect(await got()).toBe(1);
      await word(id, game, 'bad');
      expect(await got()).toBe(0);
    });

    it('by spot_check without a person\'s word, until somebody doubts it', async () => {
      const id = await home(game, { good: false });
      await allOn();
      await set('local_desk.gate.ge', 'spot_check');
      expect(await hits(await player('GE'), game, [id])).toEqual([id]);
      await word(id, game, 'bad');
      expect(await hits(await player('GE'), game, [id])).toEqual([]);
    });

    it('with one switch off, none; of another game\'s places it takes nothing', async () => {
      const id = await home(game);
      const got = async () => (await hits(await player('GE'), game, [id])).length;
      expect(await got()).toBe(0);
      for (const [key, off] of [['local-content.on', false], ['local-content.market.ge.on', false], [`local-content.places.${GAMES[game].places}`, 0]] as const) {
        await allOn(); await set(key, off);
        expect(await got(), key).toBe(0);
        expect(await sql`SELECT * FROM harness.local_draw(${await player('GE')}, ${game})`, key).toHaveLength(0);
      }
      await allOn();
      expect(await got()).toBe(1);
    });

    it('one of everybody\'s bank that is about the country too, and never twice in one set', async () => {
      await sql`INSERT INTO daily_home_items (challenge_type, market, question_id, why, ready_at) SELECT ${game}, 'ge', id, 'About Tarnwick', now() FROM questions`;
      for (const q of await sql<Array<{ id: string }>>`SELECT id FROM questions`) await word(q.id, game, 'good');
      await allOn(5);
      for (let i = 0; i < 6; i += 1) {
        const items = await play(await player('GE'), game);
        expect(new Set(items.map((q) => q.id)).size).toBe(items.length);
      }
      expect((await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM harness.local_desk_served WHERE game = ${game}`)[0]!.n).toBeGreaterThan(6);
    });

    type View = { id: string; version: number; items: Array<Record<string, unknown> | null> };
    type Kept = { id: string; desk?: boolean; version?: string; spare?: { id: string } };
    const kept = async (id: string) => (await sql<Array<{ items: Kept[] }>>`SELECT items FROM daily_challenge_attempts WHERE id = ${id}`)[0]!.items;
    /** Started, and all before the country's own played. */
    const upTo = async (user: string) => {
      const me = { kind: 'member' as const, userId: user };
      const started = await attempts.start(me, game, 'ka') as { attempt: View };
      const at = (await kept(started.attempt.id)).findIndex((x) => x.desk);
      let view = started.attempt;
      for (let i = 0; i < at; i += 1) {
        view = (await attempts.open(me, view.id, i)).attempt as unknown as View;
        view = (await attempts.act(me, view.id, { index: i, version: view.version, action: { type: 'timeout' } })).attempt as unknown as View;
      }
      return { id: started.attempt.id, at, started, open: async () => (await attempts.open(me, started.attempt.id, at)).attempt as unknown as View };
    };

    it('in a game kept for the day: shown when opened, and a browser is never told which it is nor what would stand in', async () => {
      const id = await home(game);
      await allOn();
      const g = await upTo(await player('GE'));
      expect(g.at).toBeGreaterThanOrEqual(0);
      expect(JSON.stringify(g.started)).not.toMatch(/"desk"|"spare"|zorpquax/);
      const before = (await kept(g.id))[g.at]!;
      expect(before).toMatchObject({ id, desk: true, version: (await sql`SELECT harness.local_parts(${id}) ->> 'v' AS v`)[0]!.v, spare: expect.anything() });
      const view = await g.open();
      expect(JSON.stringify(view)).not.toMatch(/"desk"|"spare"|"version":"/);
      expect(view.items[g.at]).not.toBeNull();
      // From here on it is a question like any other, for a server from before this too.
      const after = (await kept(g.id))[g.at]!;
      expect([after.id, 'desk' in after, 'spare' in after, 'version' in after]).toEqual([id, false, false, false]);
      // Open, it stays.
      await sql`UPDATE daily_home_items SET out_at = now()`;
      await g.open();
      expect((await kept(g.id))[g.at]!.id).toBe(id);
    });

    it.each([
      ['it is taken out for the country', () => sql`UPDATE daily_home_items SET out_at = now()`],
      ['its country is switched off', () => set('local-content.market.ge.on', false)],
      ['a person says no', async () => { for (const h of await sql<Array<{ question_id: string }>>`SELECT question_id FROM daily_home_items`) await word(h.question_id, game, 'bad'); }],
      ['its text is another one', () => sql`UPDATE question_payloads SET payload = replace(payload::text, 'Orvel', 'Dunmere')::jsonb || jsonb_build_object('options', replace(coalesce(payload->'options', '[]')::text, 'Mato', 'Bruno')::jsonb) WHERE question_id IN (SELECT question_id FROM daily_home_items)`],
      ['it was corrected, and the correction is approved', async () => { await sql`UPDATE question_payloads SET payload = replace(payload::text, 'Orvel', 'Dunmere')::jsonb || jsonb_build_object('options', replace(coalesce(payload->'options', '[]')::text, 'Mato', 'Bruno')::jsonb) WHERE question_id IN (SELECT question_id FROM daily_home_items)`; for (const h of await sql<Array<{ question_id: string }>>`SELECT question_id FROM daily_home_items`) await word(h.question_id, game, 'good'); }],
      ['its clue is another one', () => sql`UPDATE questions SET explanation = '{"en": "He was born in Orvel"}' WHERE id IN (SELECT question_id FROM daily_home_items)`],
      ['only its French is another one, which no card shows', () => sql`UPDATE questions SET prompt = prompt || '{"fr": "autre"}' WHERE id IN (SELECT question_id FROM daily_home_items)`],
      ['it is deleted in the bank', () => sql`DELETE FROM questions WHERE id IN (SELECT question_id FROM daily_home_items)`],
      ['the player has moved', () => sql`UPDATE users SET country = 'TR'`],
      ['nobody can say, as on a server beside an older database', () => sql`ALTER FUNCTION harness.local_plays(uuid, text, uuid, text) RENAME TO local_plays_gone`],
    ] as Array<[string, () => Promise<unknown>]>)('prepared but not opened, and %s: the world\'s question it had displaced comes', async (_what, change) => {
      const id = await home(game);
      await allOn();
      const user = await player('GE');
      const g = await upTo(user);
      const spare = (await kept(g.id))[g.at]!.spare!.id;
      try {
        await change();
        const view = await g.open();
        expect(JSON.stringify(view)).not.toMatch(/"desk"|"spare"|zorpquax/);
        expect((await kept(g.id))[g.at]!.id).toBe(spare);
        expect(spare).not.toBe(id);
        expect(await sql`SELECT 1 FROM daily_challenge_served_questions WHERE user_id = ${user} AND question_id = ${spare}`).toHaveLength(1);
      } finally {
        if ((await sql`SELECT 1 FROM pg_proc WHERE proname = 'local_plays_gone'`).length) await sql`ALTER FUNCTION harness.local_plays_gone(uuid, text, uuid, text) RENAME TO local_plays`;
      }
    });

    it.each([
      ['taken out', false, (id: string) => word(id, game, 'bad')],
      ['taken out everywhere', false, () => sql`UPDATE daily_home_items SET out_at = now()`],
      ['doubted', false, (id: string) => sql`INSERT INTO harness.question_watch (question_id, asked_at, seen_at, doubts) VALUES (${id}, now(), now(), 1)`],
      ['changed after its checks', false, (id: string) => sql`UPDATE questions SET prompt = prompt || '{"fr": "autre"}' WHERE id = ${id}`],
      ['left alone', true, async () => undefined],
    ] as Array<[string, boolean, (id: string) => Promise<unknown>]>)('on spot_check, read by nobody, prepared and then %s: it stays %s', async (_what, stays, change) => {
      const id = await home(game, { good: false });
      await allOn(); await set('local_desk.gate.ge', 'spot_check');
      const g = await upTo(await player('GE'));
      expect((await kept(g.id))[g.at]).toMatchObject({ id, desk: true });
      await change(id);
      await g.open();
      expect((await kept(g.id))[g.at]!.id === id).toBe(stays);
      await sql`DELETE FROM harness.question_watch`;
    });

    it('a server from before this gives way to the world\'s question', async () => {
      const id = await home(game);
      await allOn();
      expect((await sql<Array<{ yes: boolean }>>`SELECT harness.local_desk_plays(${await player('GE')}, ${id}) AS yes`)[0]!.yes).toBe(false);
      expect(await sql`SELECT id FROM harness.local_desk_draw(${await player('GE')})`).toHaveLength(0);
    });
  });

  it('what stands on the desk\'s own shelf joins the bank for its country: the same id, reported and taken out like any other, and never for everybody', async () => {
    const [w, { localDesk: desk }] = [line(sql), await import('../../src/modules/harness/harness.local-desk.js')];
    await noIdeasToday(sql);
    await oldOrder(sql, order(1), TATO);
    const write = (await w.claim())!; await w.run(write);
    await w.done(write, { questions: [question(`${MARK} shelf`, { difficulty: 'easy' })] }); await w.all(MARK);
    const [{ id }] = await sql<Array<{ id: string }>>`SELECT id FROM harness.local_desk_questions WHERE state = 'ready'`;
    await world('moneyDrop'); await allOn();
    // Said before it joined, and still said of it.
    await desk.review(id, { game: 'moneyDrop', market: 'ge', action: 'good', note: '', seen: await seenOf(sql, id) }, TATO);
    // On the shelf nobody gets it, by whatever way: what is dealt stands in the bank, with what was checked written beside it.
    expect(await hits(await player('GE'), 'moneyDrop', [id])).toEqual([]);
    expect((await sql<Array<{ n: number }>>`SELECT harness.local_shelf_joins() AS n`)[0]!.n).toBe(1);
    expect((await sql`SELECT checked = harness.local_parts(question_id) AS same FROM daily_home_items WHERE question_id = ${id}`)[0]!.same).toBe(true);
    expect((await sql<Array<{ n: number }>>`SELECT harness.local_shelf_joins() AS n`)[0]!.n).toBe(0);
    expect((await sql`SELECT status, visibility, ranked_eligible FROM questions WHERE id = ${id}`)[0]).toEqual({ status: 'published', visibility: 'local', ranked_eligible: false });
    const user = await player('GE');
    expect(await hits(user, 'moneyDrop', [id])).toEqual([id]);
    expect(await sql`SELECT 1 FROM daily_challenge_served_questions WHERE user_id = ${user} AND question_id = ${id}`).toHaveLength(1);
    // A server from before draws from the shelf, with the words it had there: none any more.
    expect(await sql`SELECT id FROM harness.local_desk_draw(${await player('GE')})`).toHaveLength(0);
    // Taken out of the bank by the Question Checker, or changed: the shelf does not bring it back.
    await sql`UPDATE questions SET status = 'archived' WHERE id = ${id}`;
    expect(await hits(await player('GE'), 'moneyDrop', [id])).toEqual([]);
    expect(await sql`SELECT 1 FROM harness.local_desk_draw(${await player('GE')})`).toHaveLength(0);
    await sql`UPDATE questions SET status = 'published' WHERE id = ${id}`;
    expect(await hits(await player('GE'), 'moneyDrop', [id])).toEqual([id]);
    await sql`UPDATE questions SET prompt = prompt || '{"en": "Another one?"}' WHERE id = ${id}`;
    expect(await hits(await player('GE'), 'moneyDrop', [id])).toEqual([]);
    await expect(sql`UPDATE questions SET visibility = 'public', status = 'published' WHERE id = ${id}`).rejects.toThrow(/stays out of the question bank/);
    // Deleted in the bank, it is gone: the shelf neither deals it nor puts it in again.
    await sql`DELETE FROM questions WHERE id = ${id}`;
    await word(id, 'moneyDrop', 'good');
    expect((await sql<Array<{ n: number }>>`SELECT harness.local_shelf_joins() AS n`)[0]!.n).toBe(0);
    expect(await hits(await player('GE'), 'moneyDrop', [id])).toEqual([]);
    expect(await sql`SELECT 1 FROM harness.local_desk_draw(${await player('GE')})`).toHaveLength(0);
    await expect(sql`INSERT INTO questions (id, category_id, type, difficulty, prompt) VALUES (${id}, ${category}, 'mcq_single', 'easy', '{"en": "x"}')`).rejects.toThrow(/stays out of the question bank/);
  });

  describe('what the home page is told', () => {
    const NOTHING = { country: null, games: { moneyDrop: 0, careerPath: 0, missingXi: 0, countdown: 0 } };
    /** As on a server that has not been asked yet. */
    const told = async (id: string, country: string | null = 'GE') => { switches.forgetLocalSwitch(); await switches.readLocalSwitch(); return switches.localToday({ id, country }); };
    beforeEach(async () => { for (const g of ALL) await world(g); });

    it('the number of today\'s places that are the country\'s own: before the set is made, once it is, and when all are used up', async () => {
      const ids = [await home('moneyDrop'), await home('moneyDrop')];
      await home('careerPath');
      await home('countdown', { good: false });
      await home('missingXi', { country: 'tr' });
      await allOn();
      const user = await player('GE');
      const games = { moneyDrop: 1, careerPath: 1, missingXi: 0, countdown: 0 };
      expect(await told(user)).toEqual({ country: 'ge', games });
      // Asking takes nothing.
      expect(await sql`SELECT 1 FROM harness.local_desk_served`).toHaveLength(0);
      expect(await hits(user, 'moneyDrop', ids)).toHaveLength(1);
      expect(await told(user)).toEqual({ country: 'ge', games });
      await set('local-content.places.money-drop', 3);
      expect((await told(user)).games.moneyDrop).toBe(2);
      // Both were had on days before.
      await set('local-content.places.money-drop', 1);
      await sql`DELETE FROM harness.local_desk_served`;
      for (const id of ids) await sql`INSERT INTO harness.local_desk_served (user_id, question_id, day, game) VALUES (${user}, ${id}, (now() AT TIME ZONE 'UTC')::date - 1, 'moneyDrop')`;
      expect((await told(user)).games).toEqual({ ...games, moneyDrop: 0 });
    });

    it('a set made today says what is in it: made before the switch it has none, and one that was taken out is not counted', async () => {
      const user = await player('GE');
      await attempts.start({ kind: 'member', userId: user }, 'careerPath', 'ka');
      const id = await home('careerPath');
      await allOn();
      expect((await told(user)).games.careerPath).toBe(0);
      const other = await player('GE');
      await attempts.start({ kind: 'member', userId: other }, 'careerPath', 'ka');
      expect((await told(other)).games.careerPath).toBe(1);
      await sql`UPDATE daily_challenge_attempts SET items = jsonb_path_query_array(items, '$[*] ? (@.id != $id)', ${sql.json({ id })}) WHERE user_id = ${other}`;
      expect((await told(other)).games.careerPath).toBe(0);
    });

    it('knows the country of a player as the database does', async () => {
      for (const code of ['GE', 'TR', 'GB', 'DE', 'ES', 'IT', 'FR', 'BR', 'PT', 'AR', 'NL', 'AT', 'UK', 'US']) {
        const [{ country }] = await sql<Array<{ country: string | null }>>`SELECT harness.local_desk_country(${code}) AS country`;
        expect(switches.deskCountry(code) ?? null, code).toBe(country);
      }
    });

    it('never more than the game plays, and nothing it would leave out', async () => {
      for (let i = 0; i < 5; i += 1) { await home('countdown'); await home('careerPath'); }
      const id = await home('missingXi');
      await allOn(5);
      const user = await player('GE');
      // A Countdown is two rounds, though four are dealt; a Career Path here is three questions.
      expect((await told(user)).games).toEqual({ moneyDrop: 0, careerPath: 3, missingXi: 1, countdown: 2 });
      await sql`UPDATE question_payloads SET payload = payload - 'verified' WHERE question_id = ${id}`;
      await sql`UPDATE daily_challenge_configs SET is_active = false WHERE challenge_type = 'countdown'`;
      try { expect((await told(user)).games).toEqual({ moneyDrop: 0, careerPath: 3, missingXi: 0, countdown: 0 }); } finally { await sql`UPDATE daily_challenge_configs SET is_active = true WHERE challenge_type = 'countdown'`; }
    });

    it('once the day\'s set is made it says so at once, also on a server that had looked before', async () => {
      await home('careerPath');
      await allOn();
      const user = await player('GE');
      expect((await switches.localToday({ id: user, country: 'GE' })).games.careerPath).toBe(1);
      await word((await sql<Array<{ question_id: string }>>`SELECT question_id FROM daily_home_items`)[0]!.question_id, 'careerPath', 'bad');
      // Looked up a moment ago: known for a minute.
      expect((await switches.localToday({ id: user, country: 'GE' })).games.careerPath).toBe(1);
      expect((await told(user)).games.careerPath).toBe(0);
    });

    it('nothing for a guest, another country, a hard one on the wrong day, a switch that is off or a database that does not know the question', async () => {
      await home('moneyDrop', { difficulty: 'hard' });
      const user = await player('GE');
      expect(await told(user)).toEqual(NOTHING);
      await allOn();
      expect((await told(user)).games.moneyDrop).toBe((await third()) ? 1 : 0);
      await home('careerPath');
      expect(await switches.localToday(undefined)).toEqual(NOTHING);
      for (const country of ['TR', 'GB', null]) expect(await told(await player(country), country), String(country)).toEqual(NOTHING);
      expect((await told(user)).games.careerPath).toBe(1);
      await set('local-content.places.career-path', 0);
      expect((await told(user)).games.careerPath).toBe(0);
      await allOn();
      await sql`ALTER FUNCTION harness.local_today(uuid, jsonb) RENAME TO local_today_gone`;
      try { expect(await told(user)).toEqual(NOTHING); } finally { await sql`ALTER FUNCTION harness.local_today_gone(uuid, jsonb) RENAME TO local_today`; }
      await set('local-content.market.ge.on', false);
      expect(await told(user)).toEqual(NOTHING);
    });
  });

  it('a hard one comes in the place of a hard one, or every third day', async () => {
    for (const game of ALL) await home(game, { difficulty: 'hard' });
    await allOn();
    const hard = async (game: Game) => {
      const own = (await sql<Array<{ question_id: string }>>`SELECT question_id FROM daily_home_items WHERE challenge_type = ${game}`).map((x) => x.question_id);
      return (await hits(await player('GE'), game, own)).length;
    };
    for (const game of ALL) await world(game);
    for (const game of ALL) expect(await hard(game), game).toBe(await third() ? 1 : 0);
    await sql`UPDATE questions SET difficulty = 'hard' WHERE visibility = 'public'`;
    for (const game of ['careerPath', 'countdown'] as const) expect(await hard(game), game).toBe(1);
  });

  it('one memory: what this draw gave is not dealt by the ordinary one either, and what a country may be dealt is remembered longer than sixty days', async () => {
    const { dailyChallengesRepo } = await import('../../src/modules/daily-challenges/daily-challenges.repo.js');
    await world('careerPath');
    // One of everybody's that is about the country, dealt by the draw of the country a year ago.
    const [mine] = await sql<Array<{ id: string }>>`SELECT id FROM questions LIMIT 1`;
    await sql`INSERT INTO daily_home_items (challenge_type, market, question_id, why, ready_at) VALUES ('careerPath', 'ge', ${mine!.id}, 'x', now())`;
    await word(mine!.id, 'careerPath', 'good');
    await allOn(3);
    const user = await player('GE');
    // (By chance the ordinary draw deals it first: then it is remembered there.)
    await play(user, 'careerPath');
    await sql`UPDATE harness.local_desk_served SET day = day - 365`;
    await sql`UPDATE daily_challenge_served_questions SET served_at = now() - interval '365 days'`;
    const local = (await sql`SELECT 1 FROM harness.local_desk_served WHERE user_id = ${user}`).length > 0;
    if (local) expect(await dailyChallengesRepo.listRecentlyServedQuestions(user, 14)).toEqual([{ question_id: mine!.id, answer_keys: [], by_country: true }]);
    const seen = (await sql<Array<{ question_id: string }>>`SELECT question_id FROM daily_challenge_served_questions WHERE user_id = ${user}`).length;
    expect((await sql<Array<{ n: number }>>`SELECT harness.forget_old_dailies() AS n`)[0]!.n).toBe(seen - 1);
    expect(await sql`SELECT question_id FROM daily_challenge_served_questions WHERE user_id = ${user}`).toEqual([{ question_id: mine!.id }]);
    for (let i = 0; i < 3; i += 1) { expect(await sql`SELECT 1 FROM harness.local_draw(${user}, 'careerPath')`).toHaveLength(0); }
    // Dealt by the country's draw, the ordinary one passes it over while it has others.
    const other = await player('GE');
    await sql`INSERT INTO harness.local_desk_served (user_id, question_id, day, game) VALUES (${other}, ${mine!.id}, current_date - 300, 'careerPath')`;
    await set('local-content.on', false);
    for (let i = 0; i < 3; i += 1) expect(await hits(other, 'careerPath', [mine!.id])).toEqual([]);
  });

  it('Money Drop does not bring back a question of the country\'s draw, also when it is the only hard one', async () => {
    // As it was found: eight fresh ones, and the one the player had is the only hard question there is.
    for (let i = 0; i < 8; i += 1) await ask('moneyDrop', `fresh ${i}`, { difficulty: i % 2 ? 'easy' : 'medium' });
    const had = await ask('moneyDrop', 'had', { difficulty: 'hard' });
    const [user, other] = [await player('GE'), await player('GE')];
    await sql`INSERT INTO harness.local_desk_served (user_id, question_id, day, game) VALUES (${user}, ${had}, current_date - 300, 'moneyDrop')`;
    let ordinary = 0;
    for (let i = 0; i < 15; i += 1) {
      const items = await play(user, 'moneyDrop');
      expect([items.length, items.some((q) => q.id === had)]).toEqual([5, false]);
      await sql`DELETE FROM daily_challenge_served_questions`;
      ordinary += (await hits(other, 'moneyDrop', [had])).length;
      await sql`DELETE FROM daily_challenge_served_questions`;
    }
    // Whoever never had it gets it as ever.
    expect(ordinary).toBe(15);
    // Nothing else is left: then it comes again, and the set is whole.
    await sql`DELETE FROM questions WHERE id IN (SELECT id FROM questions WHERE id <> ${had} LIMIT 4)`;
    expect((await play(user, 'moneyDrop')).filter((q) => q.id === had)).toHaveLength(1);
  });

  it('the nightly cleaning goes a week at most, writes down how far it has come, and looks at what it keeps only once', async () => {
    const [plain, kept] = [await ask('careerPath', 'plain'), await ask('careerPath', 'kept')];
    await sql`INSERT INTO daily_home_items (challenge_type, market, question_id, why) VALUES ('careerPath', 'ge', ${kept}, 'x')`;
    for (const days of [100, 95, 80, 61, 59]) for (const q of [plain, kept]) await sql`INSERT INTO daily_challenge_served_questions (user_id, question_id, served_at) VALUES (${await player('GE')}, ${q}, now() - make_interval(days => ${days}))`;
    const night = async () => { const [{ n }] = await sql<Array<{ n: number }>>`SELECT harness.forget_old_dailies() AS n`; return n; };
    const left = async () => (await sql<Array<{ q: string; d: number }>>`SELECT question_id AS q, extract(day FROM now() - served_at)::int AS d FROM daily_challenge_served_questions ORDER BY served_at`).map((r) => `${r.q === kept ? 'kept' : 'plain'} ${r.d}`);
    expect(await night()).toBe(2);
    expect(await left()).toEqual(expect.arrayContaining(['kept 100', 'kept 95', 'plain 80', 'plain 61', 'plain 59']));
    const more: number[] = []; for (let i = 0; i < 6; i += 1) more.push(await night());
    expect(more.reduce((a, b) => a + b)).toBe(2);
    expect((await left()).sort()).toEqual(['kept 100', 'kept 59', 'kept 61', 'kept 80', 'kept 95', 'plain 59']);
    // Past them it never comes back to what it kept.
    const [{ to }] = await sql<Array<{ to: number }>>`SELECT round(extract(epoch FROM now() - (value #>> '{}')::timestamptz) / 86400)::int AS to FROM harness.policies WHERE key = 'dailies.forgotten_to'`;
    expect(to).toBe(60);
  });

  it('a line-up without its second source, and a Money Drop question with a picture, are not dealt: the game asks its own rule, and takes the next one', async () => {
    const empty = await home('missingXi', { over: { verified: null } });
    const bare = await home('missingXi', { over: { verified: null } });
    await sql`UPDATE question_payloads SET payload = payload - 'verified' WHERE question_id = ${bare}`;
    const picture = await home('moneyDrop', { over: { image: { url: 'https://orvel.example/a.png', width: 1, height: 1 } } });
    await world('missingXi'); await world('moneyDrop'); await allOn();
    expect([await hits(await player('GE'), 'missingXi', [bare, empty]), await hits(await player('GE'), 'moneyDrop', [picture])]).toEqual([[], []]);
    expect(await sql`SELECT 1 FROM harness.local_desk_served`).toHaveLength(0);
    const good = [await home('missingXi'), await home('moneyDrop')];
    expect([await hits(await player('GE'), 'missingXi', good), await hits(await player('GE'), 'moneyDrop', good)]).toEqual([[good[0]], [good[1]]]);
  });

  it('the same answer is not asked twice in one set: the country\'s own takes the place of the other', async () => {
    const id = await home('careerPath');
    const answer = (await sql<Array<{ a: unknown }>>`SELECT payload->'display_answer' AS a FROM question_payloads WHERE question_id = ${id}`)[0]!.a;
    const twin = await ask('careerPath', 'plain', { over: { display_answer: answer } });
    await ask('careerPath', 'plain2'); await ask('careerPath', 'plain3');
    await allOn();
    const items = await play(await player('GE'), 'careerPath');
    expect(items.map((q) => q.id)).toContain(id);
    expect(items.map((q) => q.id)).not.toContain(twin);
    expect(items).toHaveLength(3);
  });

  it('nor the same footballer under another of his names: a country\'s career never stands beside a career of his in one set', async () => {
    const id = await home('careerPath', { over: { display_answer: said('Zedrin Alvo Morn'), accepted_answers: ['Zedrin Alvo Morn', 'Zed Morn', 'Morn'] } });
    await allOn();
    for (let set = 0; set < 3; set += 1) {
      // All the world has: three men, and he is one of them.
      await sql`DELETE FROM questions WHERE visibility = 'public'`;
      const twin = await ask('careerPath', 'twin', { over: { display_answer: said('Zed Morn'), accepted_answers: ['Zed Morn'] } });
      const others = [await ask('careerPath', 'plain2'), await ask('careerPath', 'plain3')];
      const got = (await play(await player('GE'), 'careerPath')).map((q) => q.id);
      expect(got.sort()).toEqual([id, ...others].sort());
      expect(got).not.toContain(twin);
    }
  });

  describe('days left for somebody who plays every day', () => {
    type Line = { market: string; game: string; days_left: number | null; days_players: number | null; low: boolean; items_ready: number };
    const counted = async (country = 'ge') => (await sql<Line[]>`SELECT market, game, days_left, days_players, low_since IS NOT NULL AS low, items_ready FROM harness.local_desk_summaries WHERE market = ${country} AND game = 'careerPath'`)[0];
    const says = async () => (await sql<Array<{ message: string }>>`SELECT message FROM harness.events WHERE type = 'local_days' ORDER BY id`).map((e) => e.message);
    const played = async (user: string, ids: string[], ago = 1) => {
      await sql`INSERT INTO daily_challenge_completions (user_id, challenge_type, challenge_day, score) VALUES (${user}, 'careerPath', (now() AT TIME ZONE 'UTC')::date - ${ago}::int, 100)`;
      if (ids.length) await sql`INSERT INTO daily_challenge_served_questions (user_id, question_id) SELECT ${user}, unnest(${sql.array(ids)}::uuid[])`;
    };
    /** An hour later each time: it counts once an hour. */
    const counts = async () => { await sql`DELETE FROM harness.policies WHERE key = 'home-days.counted_at'`; return homeDays.runDue(); };
    let homeDays: typeof import('../../src/modules/harness/harness.home-days.js').homeDays;
    beforeEach(async () => {
      ({ homeDays } = await import('../../src/modules/harness/harness.home-days.js'));
      await sql`DELETE FROM daily_challenge_completions`; await sql`DELETE FROM harness.local_desk_summaries`; await sql`DELETE FROM harness.events WHERE type = 'local_days'`;
      await set('local-content.floor', 30); await set('local-content.alarm', 10);
    });

    it('counts what the keenest player of the country has not had, not what there is', async () => {
      const ids: string[] = [];
      for (let i = 0; i < 20; i += 1) ids.push(await home('careerPath'));
      await allOn();
      await counts();
      // Nobody played: it is that of somebody new.
      expect(await counted()).toMatchObject({ days_left: 20, days_players: 0, low: false });
      await played(await player('GE'), ids.slice(0, 2));
      await played(await player('GE'), ids.slice(0, 6));
      // Another country's player, and one who has not played for long, count for nothing.
      await played(await player('TR'), ids.slice(0, 15));
      await played(await player('GE'), ids.slice(0, 15), 12);
      await counts();
      expect(await counted()).toMatchObject({ days_left: 14, days_players: 2, low: false });
      expect(await counted('tr')).toBeUndefined();
      // What is closed is no stock: taken out, or called bad.
      await sql`UPDATE daily_home_items SET out_at = now() WHERE question_id = ${ids[19]!}`; await word(ids[18]!, 'careerPath', 'bad');
      await counts();
      expect((await counted())!.days_left).toBe(12);
      // Nothing left at all: they played all the same.
      await sql`UPDATE daily_home_items SET out_at = now()`;
      await counts();
      expect(await counted()).toMatchObject({ days_left: 0, days_players: 2 });
    });

    it('rings once for all that fell under the alarm together, in HQ alone, and again only after it was over it', async () => {
      const ids: string[] = [];
      for (let i = 0; i < 12; i += 1) ids.push(await home('careerPath'));
      await allOn();
      await counts();
      // Of the other three games there is nothing at all: one line for them, and it is not said a second time.
      expect(await says()).toHaveLength(1);
      expect((await says())[0]).toMatch(/Under 10 days.*Money Drop in Georgia \(0\)/);
      expect((await says())[0]).not.toMatch(/Career Path/);
      await counts();
      expect(await says()).toHaveLength(1);
      const keen = await player('GE');
      await played(keen, ids.slice(0, 4));
      await counts(); await counts();
      expect((await says()).slice(1)).toEqual([expect.stringMatching(/Career Path in Georgia \(8\)$/)]);
      expect((await counted())!.low).toBe(true);
      for (let i = 0; i < 3; i += 1) await home('careerPath');
      await counts();
      expect(await counted()).toMatchObject({ days_left: 11, low: false });
      await sql`INSERT INTO daily_challenge_served_questions (user_id, question_id) SELECT ${keen}, unnest(${sql.array(ids.slice(4, 8))}::uuid[])`;
      await counts();
      expect(await says()).toHaveLength(3);
      expect(await sql`SELECT 1 FROM harness.events WHERE type = 'local_days' AND level <> 'info'`).toHaveLength(0);
    });

    it('with an alarm above the floor a full place is not under it', async () => {
      await set('local-content.floor', 5); await set('local-content.alarm', 60);
      for (let i = 0; i < 9; i += 1) await home('careerPath');
      await allOn();
      await counts();
      expect(await counted()).toMatchObject({ days_left: 5, low: false });
    });

    it('counts once an hour, and a second server does not even begin while another one is at it', async () => {
      await home('careerPath'); await allOn();
      const at = (min: number) => new Date(Date.now() + min * 60_000);
      await sql`DELETE FROM harness.policies WHERE key = 'home-days.counted_at'`;
      const both = await Promise.all([homeDays.runDue(at(0)), homeDays.runDue(at(0))]);
      expect(both.filter((x) => x !== null)).toHaveLength(1);
      await home('careerPath');
      expect(await homeDays.runDue(at(30))).toBeNull();
      expect((await counted())!.days_left).toBe(1);
      expect(await homeDays.runDue(at(60))).not.toBeNull();
      expect((await counted())!.days_left).toBe(2);
      await sql.begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(hashtext('home-days.round'))`;
        expect(await homeDays.runDue(at(120))).toBeNull();
      });
    });

    it('a country that is switched off has no number', async () => {
      await home('careerPath'); await allOn();
      await counts();
      expect((await counted())!.days_left).toBe(1);
      await set('local-content.market.ge.on', false);
      await counts();
      expect(await counted()).toMatchObject({ days_left: null, days_players: null, low: false });
    });
  });

  describe('a level of its own in one country', () => {
    const here = (id: string, level: string, market = 'ge') => sql`INSERT INTO harness.home_levels (challenge_type, market, question_id, level, why) VALUES ('careerPath', ${market}, ${id}, ${level}, '61 caps') ON CONFLICT (market, challenge_type, question_id) DO UPDATE SET level = EXCLUDED.level, guess = true`;
    const open = async (market: string) => (await sql<Array<{ soft: string[]; hard: string[] }>>`SELECT soft, hard FROM harness.local_open_now(${market}) WHERE game = 'careerPath'`)[0]!;

    it('is the one its players get it by, in the draw, in the stock and for guests; elsewhere it stays as it was', async () => {
      await world('careerPath');
      // For the country alone: one of the bank could come out of the world's own draw too, and there it is as hard as it was.
      const id = await ask('careerPath', 'known at home', { difficulty: 'hard', visibility: 'local' });
      for (const market of ['ge', 'tr']) { await sql`INSERT INTO daily_home_items (challenge_type, market, question_id, why, ready_at) VALUES ('careerPath', ${market}, ${id}, 'Of Tarnwick', now())`; await word(id, 'careerPath', 'good', market); }
      await allOn(); await set('local-content.market.tr.on', true);
      await here(id, 'easy');
      expect(await open('ge')).toEqual({ soft: [id], hard: [] });
      expect(await open('tr')).toEqual({ soft: [], hard: [id] });
      const level = async (country: string) => (await play(await player(country), 'careerPath')).find((q) => q.id === id)?.difficulty;
      expect(await level('GE')).toBe('easy');
      // A hard one comes every third day alone: there is no hard one in the world's set here.
      expect(await level('TR')).toBe(await third() ? 'hard' : undefined);
      const guests = async (market: string) => (await sql`SELECT difficulty FROM harness.guest_questions('careerPath', ${market}, ${sql.array([id])}::uuid[])`)[0]!.difficulty;
      expect([await guests('ge'), await guests('tr')]).toEqual(['easy', 'hard']);
      await sql`DELETE FROM harness.home_levels`;
      expect(await open('ge')).toEqual({ soft: [], hard: [id] });
    });

    it('from 30 players of the country on it is counted and no guess any more; others\' answers count for nothing there', async () => {
      const { learnHomes } = await import('../../src/modules/harness/harness.labels.js');
      const on = (value: boolean) => sql`INSERT INTO harness.policies (key, value) VALUES ('labels.countries', ${sql.json(value)}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
      const [hard, same, few] = [await ask('careerPath', 'a', { difficulty: 'hard' }), await ask('careerPath', 'b', { difficulty: 'hard' }), await ask('careerPath', 'c', { difficulty: 'hard' })];
      for (const id of [hard, same, few]) await sql`INSERT INTO daily_home_items (challenge_type, market, question_id, why, ready_at) VALUES ('careerPath', 'ge', ${id}, 'Of Tarnwick', now())`;
      await here(hard, 'medium'); await here(few, 'medium');
      const answered = async (id: string, country: string, n: number, solved: number) => {
        for (let i = 0; i < n; i += 1) await sql`INSERT INTO daily_challenge_attempts (user_id, challenge_type, challenge_day, locale, header, items, item_states, state)
          VALUES (${await player(country)}, 'careerPath', (now() AT TIME ZONE 'UTC')::date, 'en', '{}', ${sql.json([{ id }])}, ${sql.json([{ answered: true, resolved: true, correct: i < solved }])}, 'finished')`;
      };
      await answered(hard, 'GE', 30, 28); await answered(same, 'GE', 30, 2); await answered(few, 'GE', 29, 29); await answered(few, 'TR', 20, 20);
      await on(false);
      expect(await learnHomes()).toBeNull();
      await on(true);
      const ran = await Promise.all([learnHomes(), learnHomes()]);
      expect(ran.filter(Boolean)).toHaveLength(1);
      expect(await learnHomes()).toBeNull();
      const now = Object.fromEntries((await sql<Array<{ id: string; level: string; guess: boolean; why: string }>>`SELECT question_id AS id, level, guess, why FROM harness.home_levels`).map(({ id, ...r }) => [id, r]));
      expect(now).toEqual({ [hard]: { level: 'easy', guess: false, why: '28 of 30 players of the country solved it' }, [same]: { level: 'hard', guess: false, why: '2 of 30 players of the country solved it' }, [few]: { level: 'medium', guess: true, why: '61 caps' } });
      expect((await sql`SELECT DISTINCT difficulty FROM questions WHERE id = ANY(${sql.array([hard, same, few])}::uuid[])`)).toEqual([{ difficulty: 'hard' }]);
      await on(false); await sql`DELETE FROM harness.policies WHERE key = 'labels.countries.day'`;
    });
  });

  it('a level that players\' answers moved does not take a career out of a country for good; one changed by hand waits for a check', async () => {
    const { homeChecks } = await import('../../src/modules/harness/harness.home-checks.js');
    const { seenOf } = await import('../../src/modules/harness/harness.home-checks.rules.js');
    const id = await ask('careerPath', 'level', { difficulty: 'hard' });
    await sql`INSERT INTO daily_home_items (challenge_type, market, question_id, why) VALUES ('careerPath', 'ge', ${id}, 'Of Tarnwick')`;
    const [q] = await sql<Array<{ id: string; difficulty: string; prompt: Record<string, string>; payload: Record<string, unknown>; whole: string }>>`SELECT q.id, q.difficulty, q.prompt, p.payload, harness.local_whole(q.id) AS whole FROM questions q JOIN question_payloads p ON p.question_id = q.id WHERE q.id = ${id}`;
    await homeChecks.save((['a', 'b', 'c', 'd', 'e'] as const).map((point) => ({ game: 'careerPath', questionId: id, point, ...(point === 'c' && { market: 'ge' }), passed: true, by: 'script: test', note: 'Seen', ...(point === 'e' && { guess: true }), seen: seenOf(point, q!)!, whole: q!.whole })));
    const ready = async () => (await sql<Array<{ yes: boolean }>>`SELECT ready_at IS NOT NULL AND checked ->> 'v' = harness.local_whole(question_id) AS yes FROM daily_home_items WHERE question_id = ${id}`)[0]!.yes;
    const e = async () => (await sql`SELECT passed, checked_by, guess, note FROM harness.home_item_checks WHERE question_id = ${id} AND point = 'e'`)[0];
    // The letters of these invented names are wrong in four languages, which is not what this is about.
    await sql`UPDATE harness.home_item_checks SET passed = true, checked_by = 'person:test' WHERE question_id = ${id} AND point IN ('f', 'g')`;
    await homeChecks.settle();
    expect(await ready()).toBe(true);
    await sql`UPDATE questions SET difficulty = 'easy' WHERE id = ${id}`;
    await homeChecks.settle();
    expect(await ready()).not.toBe(true);
    await sql`INSERT INTO harness.label_changes (game, item_id, question_id, question_was, was, now, right_count, answers) VALUES ('careerPath', ${id}, ${id}, 'hard', 'hard', 'easy', 24, 30)`;
    await homeChecks.settle();
    expect(await ready()).toBe(true);
    expect(await e()).toMatchObject({ passed: true, checked_by: 'players', guess: false, note: '24 of 30 players solved it' });
    // A person gave it a third level since: that is for the checkers.
    await sql`UPDATE questions SET difficulty = 'medium' WHERE id = ${id}`;
    await homeChecks.settle();
    expect(await ready()).not.toBe(true);
    // Taken back: ready again, and a guess again.
    await sql`UPDATE questions SET difficulty = 'hard' WHERE id = ${id}`;
    await homeChecks.settle();
    expect(await ready()).toBe(true);
    expect(await e()).toMatchObject({ passed: true, guess: true });
    await sql`DELETE FROM harness.label_changes WHERE question_id = ${id}`;
  });

  it('the days left and the refill go back out and in again, and touch no table players use', async () => {
    const { classifyMigration } = await import('../../scripts/migration-safety.mjs' as string) as { classifyMigration: (body: string) => { nonTransactional: boolean } };
    const files = ['20270103180000_country_days_left', '20270103181000_country_refill', '20270104000000_country_levels', '20270104030000_country_refill_guards'];
    const body = (path: string) => readFile(new URL(`../../supabase/${path}`, import.meta.url), 'utf8');
    for (const f of files) { const text = await body(`migrations/${f}.sql`); expect(classifyMigration(text).nonTransactional).toBe(false); expect(text).not.toMatch(/ALTER TABLE public\./); }
    const columns = async (tx: typeof sql) => (await tx<Array<{ n: number }>>`SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema = 'harness' AND (table_name LIKE 'refill_%' OR table_name = 'home_levels' OR (table_name = 'local_desk_summaries' AND column_name IN ('days_left', 'low_since', 'days_soft', 'days_hard')))`)[0]!.n;
    const all = await columns(sql);
    await expect(sql.begin(async (t) => {
      const tx = t as unknown as typeof sql;
      for (const f of [...files].reverse()) await tx.unsafe((await body(`rollbacks/${f}_rollback.sql`)).replace(/^(BEGIN|COMMIT);$/gm, ''));
      expect(await columns(tx)).toBe(0);
      for (const f of files) await tx.unsafe(await body(`migrations/${f}.sql`));
      expect(await columns(tx)).toBe(all);
      throw new Error('undone');
    })).rejects.toThrow('undone');
  });

  it('the migration passes the release runner\'s rules and touches no table players use', async () => {
    const { classifyMigration } = await import('../../scripts/migration-safety.mjs' as string) as { classifyMigration: (body: string) => { nonTransactional: boolean } };
    const body = await readFile(new URL('../../supabase/migrations/20261231390300_local_questions_in_four_dailies.sql', import.meta.url), 'utf8');
    expect(classifyMigration(body).nonTransactional).toBe(false);
    expect(body).not.toMatch(/ALTER TABLE public\./);
    expect(body).toContain("lock_timeout = '3s'");
  });
});
