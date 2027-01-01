import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { beginMorning, GAMES, idea, line, noIdeasToday, open, throwaway, wipe, type Job } from './desk-line.js';

const TEST_DB = process.env.LOCAL_IDEAS_TEST_DATABASE_URL;
if (TEST_DB) process.env.DATABASE_URL = throwaway(TEST_DB);

const TATO = { id: '00000000-0000-4000-8000-00000000d001', name: 'Tarn Editor', isAdmin: false };
const KNOWS = [...GAMES, 'ideas:country'];

(TEST_DB ? describe : describe.skip)('the ideas of one country, on Postgres', () => {
  let sql: typeof import('../../src/db/index.js').sql;
  let desk: typeof import('../../src/modules/harness/harness.local-desk.js').localDesk;
  let w: ReturnType<typeof line>;
  const set = (key: string, value: unknown) => sql`INSERT INTO harness.policies (key, value) VALUES (${key}, ${sql.json(value as never)}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  const morning = (...countries: string[]) => beginMorning(sql, 'country', countries);
  const answer = async (job: Job, ideas: unknown[]) => { await w.run(job); return w.done(job, { ideas }); };
  const news = () => sql<Array<{ country: string; place: number; status: string }>>`SELECT country, place, status FROM harness.local_desk_ideas ORDER BY country, created_at, place`;

  beforeAll(async () => {
    ({ sql } = await import('../../src/db/index.js'));
    ({ localDesk: desk } = await import('../../src/modules/harness/harness.local-desk.js'));
    w = line(sql);
  });
  beforeEach(async () => {
    await wipe(sql); await open(sql);
    await set('local_desk.ideas.by_country', true); await set('local_desk.ideas.every_day', ['ge', 'tr']); await set('local-content.countries', ['uk', 'es', 'it', 'fr', 'de', 'br', 'tr', 'ge']);
  });
  afterAll(async () => (await import('../../src/db/index.js')).disconnectDb());

  it('every country has its turn on one of two mornings, two of them on each', async () => {
    const on = async (day: string) => (await sql<Array<{ c: string[] }>>`SELECT harness.local_idea_countries(${day}::date) AS c`)[0]!.c;
    const [one, two] = [await on('2027-01-02'), await on('2027-01-03')];
    expect([one, two].map((x) => x.slice(0, 2))).toEqual([['tr', 'ge'], ['tr', 'ge']]);
    expect([...one.slice(2), ...two.slice(2)].sort()).toEqual(['br', 'de', 'es', 'fr', 'it', 'uk']);
    expect(one).toHaveLength(5);
    expect(await on('2027-01-04')).toEqual(one);
    await set('local-content.countries', []);
    expect(await on('2027-01-02')).toEqual([]);
  });

  it('only a worker that knows how gets such a job, and each country is asked once a morning', async () => {
    await morning('ge', 'es');
    expect(await w.claim()).toBeUndefined();
    const jobs: Job[] = [];
    for (let j = await w.claim(KNOWS); j; j = await w.claim(KNOWS)) jobs.push(j);
    expect(jobs.map((j) => [j.kind, j.country]).sort()).toEqual([['local_ideas', 'es'], ['local_ideas', 'ge']]);
  });

  describe('a morning has one way', () => {
    const at = '2027-01-05T07:30:00+04:00';
    const begun = async (when = at) => { await sql`SELECT harness.local_ideas_begin(${when}::timestamptz)`; return sql<Array<{ mode: string; countries: string[] }>>`SELECT mode, countries FROM harness.local_idea_mornings WHERE day = (${when}::timestamptz AT TIME ZONE 'Asia/Tbilisi')::date`; };
    const jobs = async () => (await sql<Array<{ country: string | null }>>`SELECT country FROM harness.local_desk_jobs WHERE idea_day = '2027-01-05' ORDER BY country`).map((j) => j.country);

    it('written down when it begins, from seven on and only while orders are open; the switch counts for the next one', async () => {
      expect(await begun('2027-01-05T06:59:00+04:00')).toHaveLength(0);
      await set('local_desk.orders_on', 'off');
      expect(await begun()).toHaveLength(0);
      await open(sql);
      await set('local_desk.ideas.by_country', false); await set('local_desk.idea_countries', ['ge', 'tr']);
      expect(await begun()).toEqual([{ mode: 'all', countries: ['ge', 'tr'] }]);
      await set('local_desk.ideas.by_country', true);
      expect(await begun()).toEqual([{ mode: 'all', countries: ['ge', 'tr'] }]);
      expect(await jobs()).toEqual([null]);
      expect((await begun('2027-01-06T08:00:00+04:00'))[0]!.mode).toBe('country');
    });

    it('a job of the other way is not handed out, and what one brings that runs already changes nothing', async () => {
      const add = (country: string | null, status = 'queued') => sql`INSERT INTO harness.local_desk_jobs (kind, agent_slug, game, idea_day, country, status) VALUES ('local_ideas', 'local-helper', 'moneyDrop', (now() AT TIME ZONE 'Asia/Tbilisi')::date, ${country}, ${status})`;
      const keep = () => sql`INSERT INTO harness.local_desk_ideas (status, day, country, prompt, plan) SELECT 'new', current_date, c, 'Tarnwick', ${sql.json({ ...idea(9), game: 'moneyDrop' } as never)} FROM unnest(ARRAY['ge', 'es']) AS c`;
      await morning('ge');
      const old = (await w.claim(KNOWS))!;
      expect(old.country).toBe('ge');
      await add(null);
      expect(await w.claim(KNOWS)).toBeUndefined();
      await keep();
      // The morning is one for all by now: what the job of a country brings is late.
      await sql`UPDATE harness.local_idea_mornings SET mode = 'all'`;
      expect(await answer(old, [idea(1)])).toBe('stale');
      expect((await news()).map((n) => n.status)).toEqual(['new', 'new']);
      // And the other way round, and a day later.
      const all = (await w.claim(KNOWS))!;
      expect(all.country).toBeNull();
      await sql`UPDATE harness.local_idea_mornings SET mode = 'country'`;
      expect(await answer(all, [idea(1), idea(2), idea(3, 'tr')])).toBe('stale');
      expect(await news()).toHaveLength(2);
      expect((await sql`SELECT DISTINCT status FROM harness.local_desk_jobs`)[0]!.status).toBe('cancelled');
    });

    it('one run for all ends only ideas of the countries it was asked about, and brings none of another', async () => {
      await sql`INSERT INTO harness.local_desk_ideas (status, day, country, prompt, plan) SELECT 'new', current_date, c, 'Tarnwick', ${sql.json({ ...idea(9), game: 'moneyDrop' } as never)} FROM unnest(ARRAY['ge', 'es']) AS c`;
      await beginMorning(sql, 'all', ['ge', 'tr']);
      expect(await answer((await w.claim(KNOWS))!, [idea(1), idea(2, 'uk'), idea(3, 'tr')])).toBe('ok');
      expect((await news()).map((n) => `${n.country} ${n.status}`)).toEqual(['es new', 'ge expired', 'ge new', 'tr new']);
    });

    it('one run for all that brings nothing for a country leaves its ideas open and does not call it done', async () => {
      await sql`INSERT INTO harness.local_desk_ideas (status, day, country, prompt, plan) SELECT 'new', current_date - 1, c, 'Tarnwick', ${sql.json({ ...idea(9), game: 'moneyDrop' } as never)} FROM unnest(ARRAY['ge', 'tr']) AS c`;
      await beginMorning(sql, 'all', ['ge', 'tr']);
      expect(await answer((await w.claim(KNOWS))!, [1, 2, 3, 4, 5].map((n) => idea(n)))).toBe('ok');
      expect((await news()).map((n) => `${n.country} ${n.status}`)).toEqual(['ge expired', ...Array(5).fill('ge new'), 'tr new']);
      const evening = sql`(((now() AT TIME ZONE 'Asia/Tbilisi')::date + 1)::timestamp AT TIME ZONE 'Asia/Tbilisi') - interval '1 minute'`;
      await sql`UPDATE harness.local_idea_mornings SET began_at = now() - interval '1 day'`;
      expect((await sql`SELECT country, why FROM harness.local_ideas_missing(${evening})`).map((m) => ({ ...m }))).toEqual([{ country: 'tr', why: 'none' }]);
    });

    it('from noon on it says whose ideas did not come, and why', async () => {
      const { ideasMissing } = await import('../../src/modules/harness/harness.local-desk-orders.js');
      const missing = async (when: string) => Object.fromEntries((await sql<Array<{ country: string; why: string }>>`SELECT country, why FROM harness.local_ideas_missing(${when}::timestamptz)`).map((m) => [m.country, m.why]));
      await set('local-content.countries', ['uk', 'es', 'it', 'tr', 'ge']); await set('local_desk.ideas.every_day', ['uk', 'es', 'it', 'tr', 'ge']);
      await begun();
      const noon = '2027-01-05T12:00:00+04:00';
      expect(await missing('2027-01-05T11:59:00+04:00')).toEqual({});
      // Nobody that runs can do it: the word of a worker is half an hour old at most.
      await sql`DELETE FROM harness.worker_skills WHERE skill = 'ideas:country'`;
      expect(await missing(noon)).toEqual({ uk: 'no_worker', es: 'no_worker', it: 'no_worker', tr: 'no_worker', ge: 'no_worker' });
      await sql`INSERT INTO harness.worker_skills (skill, seen_at) VALUES ('ideas:country', ${noon}::timestamptz)`;
      const job = (country: string, status: string, error: string | null) => sql`UPDATE harness.local_desk_jobs SET status = ${status}, error = ${error} WHERE country = ${country}`;
      await job('uk', 'done', null); await job('es', 'failed', 'no usable idea: none came'); await job('it', 'queued', 'waiting for an account: x'); await job('tr', 'queued', 'no proof of a subscription: x');
      expect(await missing(noon)).toEqual({ es: 'tries', it: 'accounts', tr: 'login', ge: 'waiting' });
      await sql`UPDATE harness.settings SET paused = true`;
      expect((await missing(noon)).ge).toBe('shut');
      await sql`UPDATE harness.settings SET paused = false`;
      // Orders opened in the afternoon: two hours are left for it.
      await sql`UPDATE harness.local_idea_mornings SET began_at = '2027-01-05T15:00:00+04:00'`;
      expect(await missing('2027-01-05T16:59:00+04:00')).toEqual({});
      expect(Object.keys(await missing('2027-01-05T17:00:00+04:00'))).toHaveLength(4);
      await sql`DELETE FROM harness.worker_skills WHERE skill = 'ideas:country'`;
      expect(await ideasMissing()).toEqual(expect.any(Array));
    });
  });

  it('new ideas of a country put out its own and nobody else\'s; none of another country and never more than three', async () => {
    const jobFor = async (country: string) => { await sql`DELETE FROM harness.local_desk_jobs`; await morning(country); return (await w.claim(KNOWS))!; };
    const first = await jobFor('ge');
    await w.run(first);
    await w.done(first, { ideas: [idea(1), idea(2)], dropped: { forbidden: 2 } });
    expect((await sql`SELECT dropped FROM harness.local_desk_jobs WHERE id = ${first.id}`)[0]!.dropped).toEqual({ forbidden: 2 });
    await answer(await jobFor('es'), [idea(3, 'es')]);
    await answer(await jobFor('ge'), [idea(4)]);
    expect(await news()).toEqual([
      { country: 'es', place: 1, status: 'new' }, { country: 'ge', place: 1, status: 'expired' }, { country: 'ge', place: 2, status: 'expired' }, { country: 'ge', place: 1, status: 'new' },
    ]);
    const job = await jobFor('ge');
    await expect(answer(job, [idea(5, 'tr')])).rejects.toThrow(/another country/);
    await expect(answer(job, [5, 6, 7, 8].map((n) => idea(n)))).rejects.toThrow(/1 to 3/);
    await expect(answer(job, [])).rejects.toThrow(/1 to 3/);
  });

  it('the page shows eight, the best of each country before anybody\'s second, and an idea of two days ago is gone', async () => {
    await noIdeasToday(sql);
    const add = (country: string, place: number, old = 0) => sql`INSERT INTO harness.local_desk_ideas (status, day, country, prompt, plan, place, created_at) VALUES ('new', current_date, ${country}, 'Tarnwick', ${sql.json({ ...idea(place, country), game: 'moneyDrop' } as never)}, ${place}, now() - make_interval(hours => ${old}))`;
    for (const c of ['es', 'ge', 'uk', 'tr']) for (const place of [1, 2, 3]) await add(c, place);
    await add('br', 1, 49);
    await w.claim(KNOWS);
    const shown = (await desk.read(TATO)).ideas;
    expect(shown.map((i) => i.topic.slice(-1)).join('')).toBe('11112222');
    expect(shown.slice(0, 2).map((i) => i.country).sort()).toEqual(['ge', 'tr']);
    expect((await sql`SELECT status FROM harness.local_desk_ideas WHERE country = 'br'`)[0]!.status).toBe('expired');
  });

  it('the night has the limits HQ set, and an idea can be declined for one club too many', async () => {
    await set('local_desk.per_night', 4); await set('local_desk.per_country_night', 9);
    const add = async (n: number) => (await sql<Array<{ id: string }>>`INSERT INTO harness.local_desk_ideas (status, day, country, prompt, plan) VALUES ('new', current_date, 'ge', 'Tarnwick', ${sql.json({ ...idea(n), game: 'moneyDrop' } as never)}) RETURNING id`)[0]!.id;
    await desk.confirmIdea(await add(1), {}, TATO);
    await expect(desk.confirmIdea(await add(2), {}, TATO)).rejects.toThrow(/At most 4 .*1 left/);
    expect((await desk.read(TATO)).nightlyCap).toMatchObject({ maxTotal: 4, usedTotal: 3, remainingTotal: 1 });
    const id = await add(3);
    await desk.declineIdea(id, { reason: 'one_club' }, TATO);
    expect((await sql`SELECT decline_reason FROM harness.local_desk_ideas WHERE id = ${id}`)[0]!.decline_reason).toBe('one_club');
    await sql`DELETE FROM harness.policies WHERE key LIKE 'local_desk.per_%'`;
  });

  it('tells what players did with the questions of an order: half of the money on the right answer is right', async () => {
    const [q, plain, order] = [randomUUID(), randomUUID(), randomUUID()];
    await sql`INSERT INTO harness.local_desk_orders (id, name, game, market, wanted, difficulty, topic, state, night_day, editor_id, editor_name, request_key) VALUES (${order}, 'x', 'moneyDrop', 'ge', 1, 'easy', 'Tarnwick finals', 'line', current_date, ${TATO.id}, ${TATO.name}, ${randomUUID()})`;
    for (const [id, of] of [[q, order], [plain, null]] as const) await sql`INSERT INTO harness.local_desk_cards (challenge_type, market, question_id, order_id, difficulty, all_passed, preview_en, preview_ka, proof, checks) VALUES ('moneyDrop', 'ge', ${id}, ${of}, 'easy', true, '{}', '{}', '[]', '[]')`;
    for (const [i, kept] of [1000, 500, 100].entries()) {
      const [u] = await sql<Array<{ id: string }>>`INSERT INTO public.users (nickname, country) VALUES (${`tarn-${i}-${q.slice(0, 6)}`}, 'GE') RETURNING id`;
      await sql`INSERT INTO harness.local_desk_served (user_id, question_id, day, game) VALUES (${u!.id}, ${q}, current_date, 'moneyDrop')`;
      await sql`INSERT INTO public.daily_challenge_attempts (user_id, challenge_type, challenge_day, locale, header, items, item_states) VALUES (${u!.id}, 'moneyDrop', current_date, 'en', '{}', ${sql.json([{ id: 'other' }, { id: q }] as never)}, ${sql.json([{}, { cause: 'answered', kept, allocations: [kept, 1000 - kept, 0, 0] }] as never)})`;
      if (i === 2) await sql`INSERT INTO public.game_reports (game, place, context, shelf, item_id, kind, locale, user_id) VALUES ('daily-challenges', 'daily', '2099-01-01', 'bank', ${q}, 'question_wrong', 'en', ${u!.id})`;
    }
    const played = async (country: string) => (await sql<Array<{ p: unknown }>>`SELECT harness.local_ideas_played(${country}) AS p`)[0]!.p;
    expect(await played('ge')).toEqual([{ topic: 'Tarnwick finals', questions: 1, answered: 3, good: 2, reports: 1 }]);
    expect(await played('tr')).toEqual([]);
  });
});
