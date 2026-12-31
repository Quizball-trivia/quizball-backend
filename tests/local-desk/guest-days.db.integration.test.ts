import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { LANGS, open, throwaway, wipe } from './desk-line.js';

// The solo games of a country for players without an account: one set for all of them, which no member is dealt.

const TEST_DB = process.env.GUEST_DAYS_TEST_DATABASE_URL;
if (TEST_DB) process.env.DATABASE_URL = throwaway(TEST_DB);

const GAMES = {
  moneyDrop: { type: 'mcq_single', places: 'money-drop', list: 'questions', count: 5, settings: { categoryIds: [], questionCount: 5, startingMoney: 1000, secondsPerQuestion: 40 } },
  careerPath: { type: 'career_path', places: 'career-path', list: 'questions', count: 3, settings: { categoryIds: [], questionCount: 3, secondsPerQuestion: 30 } },
  missingXi: { type: 'missing_xi', places: 'missing-xi', list: 'squads', count: 3, settings: { categoryIds: [], squadCount: 3, secondsPerSquad: 60 } },
  countdown: { type: 'countdown_list', places: 'countdown', list: 'rounds', count: 2, settings: { categoryIds: [], roundCount: 2, secondsPerRound: 30 } },
} as const;
type Game = keyof typeof GAMES;
const ALL = Object.keys(GAMES) as Game[];
const NOTHING = { country: null, games: { moneyDrop: 0, careerPath: 0, missingXi: 0, countdown: 0 } };
const said = (en: string) => Object.fromEntries(LANGS.map((l) => [l, l === 'en' ? en : `${l} ${en}`]));
const payloadOf = (game: Game, mark: string): Record<string, unknown> => ({
  moneyDrop: { type: 'mcq_single', options: ['Arlan Moss', 'Teo Varga', 'Ilan Bruck', 'Mato Selik'].map((n, i) => ({ id: String(i), text: said(`${n} ${mark}`), is_correct: i === 1 })) },
  careerPath: { type: 'career_path', clubs: [said(`Tarnwick ${mark}`), said('Orvel')], display_answer: said(`Moss ${mark}`), accepted_answers: [`moss ${mark}`] },
  missingXi: { type: 'missing_xi', team: said(`Tarnwick ${mark}`), opponent: said('Orvel'), match_label: said('Cup final'), formation: '4-3-3', verified: { source: 'x', checkedAt: '2026-12-01' }, layout_version: 2,
    slots: Array.from({ length: 11 }, (_, i) => ({ id: `s${i}`, position: i ? 'MF' : 'GK', number: i + 1, x: 50, y: i * 9, name: said(`Player ${i} ${mark}`), accepted_answers: [`player ${i}`] })) },
  countdown: { type: 'countdown_list', prompt: said(`Clubs of ${mark}`), answer_groups: [{ id: 'a', display: said('Orvel'), accepted_answers: ['orvel'] }, { id: 'b', display: said('Tarnwick'), accepted_answers: ['tarnwick'] }] },
}[game]);
const DAY = 86_400_000;

(TEST_DB ? describe : describe.skip)('players without an account in the solo games of their country', () => {
  let sql: typeof import('../../src/db/index.js').sql;
  let daily: typeof import('../../src/modules/daily-challenges/daily-challenges.service.js').dailyChallengesService;
  let attempts: typeof import('../../src/modules/daily-challenges/verified/attempt.service.js').dailyChallengeAttempts;
  let switches: typeof import('../../src/modules/daily-challenges/local-questions.js');
  let days: typeof import('../../src/modules/daily-challenges/guest-days.js');
  let maker: typeof import('../../src/modules/daily-challenges/guest-days.maker.js');
  let rewards: typeof import('../../src/modules/rewards/rewards.service.js');
  const category = randomUUID();

  const ask = async (game: Game, mark: string, visibility = 'public', difficulty = 'easy') => {
    const id = randomUUID();
    await sql`INSERT INTO questions (id, category_id, type, difficulty, status, visibility, ranked_eligible, prompt) VALUES (${id}, ${category}, ${GAMES[game].type}, ${difficulty}, 'published', ${visibility}, ${visibility === 'public'}, ${sql.json(said(`Which one, ${mark}?`))})`;
    await sql`INSERT INTO question_payloads (question_id, payload) VALUES (${id}, ${sql.json(payloadOf(game, mark) as never)})`;
    return id;
  };
  const word = (id: string, game: Game, mark: 'good' | 'bad', country = 'ge') => sql`INSERT INTO harness.content_marks (game, shelf, item_id, mark, member, member_id, text_seen) VALUES (${`local-${game}`}, ${`home:${country}`}, ${id}, ${mark}, 'x', 'x', harness.local_text_now(${id}::uuid))
    ON CONFLICT (game, shelf, item_id, member_id) DO UPDATE SET mark = EXCLUDED.mark, marked_at = now(), text_seen = EXCLUDED.text_seen`;
  const home = async (game: Game, country = 'ge', difficulty = 'easy') => {
    const id = await ask(game, `zorpquax ${randomUUID().slice(0, 8)}`, 'local', difficulty);
    await sql`INSERT INTO daily_home_items (challenge_type, market, question_id, why, ready_at) VALUES (${game}, ${country}, ${id}, 'Of Tarnwick', now())`;
    await word(id, game, 'good', country);
    return id;
  };
  const player = async (country = 'GE') => {
    const id = randomUUID();
    await sql`INSERT INTO users (id, email, nickname, role, country) VALUES (${id}, ${`${id}@example.invalid`}, ${id.slice(0, 12)}, 'user', ${country})`;
    return id;
  };
  const guest = async () => (await sql<Array<{ id: string }>>`INSERT INTO guest_sessions (token_hash) VALUES (${randomUUID()}) RETURNING id`)[0]!.id;
  const read = async () => { await switches.readLocalSwitch(); await days.readGuestDays(); };
  const set = async (key: string, value: unknown) => { await sql`INSERT INTO harness.policies (key, value) VALUES (${key}, ${sql.json(value as never)}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`; await read(); };
  const allOn = async (places = 1, games: readonly Game[] = ALL) => { for (const g of games) await set(`local-content.places.${GAMES[g].places}`, places); await set('local-content.market.ge.on', true); await set('local-content.guests', true); await set('local-content.on', true); };
  /** As if it had been written down yesterday, for today. */
  const madeYesterday = async () => { maker.forgetTried(); await maker.makeGuestDays(new Date(Date.now() - DAY)); await sql`UPDATE harness.guest_days SET made_at = now() - interval '1 day'`; await read(); };
  const row = async (game: Game, country: string, add = 0) => (await sql<Array<{ questions: string[] }>>`SELECT questions FROM harness.guest_days WHERE game = ${game} AND country = ${country} AND day = ${days.utcDay(new Date(), add)}`)[0]?.questions;
  type Kept = { id: string; desk?: boolean; country?: string; spare?: { id: string } };
  type View = { id: string; version: number; state: string; items: Array<Record<string, unknown> | null>; result: unknown; itemCount: number };
  const kept = async (id: string) => (await sql<Array<{ items: Kept[] }>>`SELECT items FROM daily_challenge_attempts WHERE id = ${id}`)[0]!.items;
  const start = async (game: Game, guestId: string, code: string | null = 'GE', locale = 'ka') => {
    const country = days.guestCountryFor(game, code);
    return ((await attempts.start({ kind: 'guest', guestId, ...(country && { country }) }, game, locale)) as { attempt: View }).attempt;
  };
  const idsOf = async (view: View) => (await kept(view.id)).map((x) => x.id);

  beforeAll(async () => {
    ({ sql } = await import('../../src/db/index.js'));
    ({ dailyChallengesService: daily } = await import('../../src/modules/daily-challenges/daily-challenges.service.js'));
    ({ dailyChallengeAttempts: attempts } = await import('../../src/modules/daily-challenges/verified/attempt.service.js'));
    switches = await import('../../src/modules/daily-challenges/local-questions.js');
    days = await import('../../src/modules/daily-challenges/guest-days.js');
    maker = await import('../../src/modules/daily-challenges/guest-days.maker.js');
    rewards = await import('../../src/modules/rewards/rewards.service.js');
    await sql`INSERT INTO categories (id, slug, name, is_active) VALUES (${category}, 'tarnwick-guests', '{"en": "Tarnwick"}', true)`;
    for (const g of ALL) await sql`INSERT INTO daily_challenge_configs (challenge_type, is_active, settings) VALUES (${g}, true, ${sql.json(GAMES[g].settings as never)}) ON CONFLICT (challenge_type) DO UPDATE SET is_active = true, settings = EXCLUDED.settings`;
  });
  beforeEach(async () => {
    await sql`DELETE FROM harness.guest_days`; await sql`DELETE FROM daily_challenge_attempts`; await sql`DELETE FROM daily_home_items`; await sql`DELETE FROM daily_challenge_served_questions`; await sql`DELETE FROM question_payloads`; await sql`DELETE FROM questions`;
    await wipe(sql); await open(sql);
    await sql`DELETE FROM harness.policies WHERE key LIKE 'local-content.%'`;
    await sql`UPDATE harness.policies SET value = '"wait_for_good"' WHERE key LIKE 'local_desk.gate.%'`;
    switches.forgetLocalSwitch(); days.forgetGuestDays(); maker.forgetTried(); daily.forgetGuestCountrySets();
  });
  afterAll(async () => { rewards.setRewardsEnabledForTests(null); await (await import('../../src/db/index.js')).disconnectDb(); });
  const world = async (game: Game, n = 40) => { for (let i = 0; i < n; i += 1) await ask(game, `plain${i}`, 'public', i % 2 ? 'medium' : 'easy'); };

  describe.each(ALL)('%s', (game) => {
    beforeEach(async () => { await world(game); });

    it('one set for all guests of the country, with its own question in it; nobody learns which one that is', async () => {
      const own = await home(game);
      await allOn(1, [game]); await madeYesterday();
      expect(days.guestToday('GE')).toEqual({ country: 'ge', games: { ...NOTHING.games, [game]: 1 } });
      const [a, b] = [await start(game, await guest()), await start(game, await guest())];
      expect(a.itemCount).toBe(GAMES[game].count);
      expect(await idsOf(a)).toEqual(await idsOf(b));
      expect((await kept(a.id)).filter((x) => x.desk)).toMatchObject([{ id: own, country: 'ge', spare: { id: expect.any(String) } }]);
      expect(JSON.stringify(a)).not.toMatch(/"desk"|"spare"|"country"|zorpquax/);
      // In another language the same question of the country, and the world's out of the same few.
      const en = await start(game, await guest(), 'GE', 'en');
      const all = [own, ...(await row(game, ''))!];
      for (const id of [...await idsOf(a), ...await idsOf(en)]) expect(all).toContain(id);
      expect(await idsOf(en)).toContain(own);
    });

    it('no member is dealt a question of it: not that day, not the day before, not three days after, neither from the bank nor as one of their country', async () => {
      const own = [await home(game), await home(game)];
      await allOn(1, [game]); await madeYesterday();
      const today = [...(await row(game, ''))!, ...(await row(game, 'ge'))!];
      expect(today.length).toBeGreaterThan(GAMES[game].count);
      const dealt = async () => { const ids = new Set<string>(); for (let i = 0; i < 25; i += 1) for (const q of ((await daily.getChallengeSession(await player(), game, 'ka')) as unknown as Record<string, Array<{ id: string }>>)[GAMES[game].list]!) ids.add(q.id); return ids; };
      const free = own.find((id) => !today.includes(id))!;
      for (const shift of ['0 days', '-3 days', '1 day']) {
        await sql`UPDATE harness.guest_days SET day = day + ${shift}::interval`; await read();
        const got = await dealt();
        expect(today.filter((id) => got.has(id)), shift).toEqual([]);
        expect(got.has(free), shift).toBe(true);
        await sql`UPDATE harness.guest_days SET day = day - ${shift}::interval`;
      }
      // Four days after they are questions like any other.
      await sql`UPDATE harness.guest_days SET day = day - 4`; await read();
      expect(days.heldFromMembers(game).size).toBe(0);
    });

    it('is played to its end without coins, a rank, a streak or a record of a member', async () => {
      await home(game);
      rewards.setRewardsEnabledForTests(true);
      await allOn(1, [game]); await madeYesterday();
      const me = await guest();
      let view = await start(game, me);
      const id = view.id;
      const before = (await kept(id)).length;
      // Money Drop is over when nothing is left to stake.
      for (let i = 0; i < before && view.state === 'playing'; i += 1) {
        view = (await attempts.open({ kind: 'guest', guestId: me }, id, i)).attempt as unknown as View;
        expect(view.items[i]).not.toBeNull();
        expect(JSON.stringify(view)).not.toMatch(/"desk"|"spare"|"country"/);
        view = (await attempts.act({ kind: 'guest', guestId: me }, id, { index: i, version: view.version, action: { type: 'timeout' } })).attempt as unknown as View;
      }
      expect(view).toMatchObject({ state: 'finished', result: { completion: null, rewards: null } });
      expect(await sql`SELECT 1 FROM guest_daily_completions WHERE guest_id = ${me} AND challenge_type = ${game}`).toHaveLength(1);
      expect(await sql`SELECT 1 FROM reward_guest_finishes WHERE guest_id = ${me} AND coins > 0`).toHaveLength(0);
      for (const table of ['daily_challenge_served_questions', 'harness.local_desk_served']) expect(await sql.unsafe(`SELECT 1 FROM ${table}`), table).toHaveLength(0);
    });

    it.each([
      ['taken out', true, (id: string) => word(id, game, 'bad')],
      ['changed', true, (id: string) => sql`UPDATE questions SET prompt = prompt || '{"fr": "autre"}', explanation = '{"en": "Another clue"}' WHERE id = ${id}`],
      ['deleted', true, (id: string) => sql`DELETE FROM questions WHERE id = ${id}`],
      ['no longer to be had, because everything is switched off', true, () => set('local-content.on', false)],
      ['of a country that is switched off', false, () => set('local-content.market.ge.on', false)],
      ['of a day after guests were switched off', false, () => set('local-content.guests', false)],
    ] as Array<[string, boolean, (id: string) => Promise<unknown>]>)('begun, and then its question is %s: another one comes %s', async (_what, gives, change) => {
      const own = await home(game);
      await allOn(1, [game]); await madeYesterday();
      const me = await guest();
      const { id } = await start(game, me);
      const items = await kept(id);
      const at = items.findIndex((x) => x.desk);
      await change(own);
      let view: View | undefined;
      for (let i = 0; i <= at; i += 1) {
        view = (await attempts.open({ kind: 'guest', guestId: me }, id, i)).attempt as unknown as View;
        if (i < at) await attempts.act({ kind: 'guest', guestId: me }, id, { index: i, version: view.version, action: { type: 'timeout' } });
      }
      expect((await kept(id))[at]!.id).toBe(gives ? items[at]!.spare!.id : own);
      expect(JSON.stringify(view)).not.toMatch(/"desk"|"spare"|"country"/);
      expect(await attempts.underWay(me, game)).toBe(true);
    });
  });

  it('is closed, as today, without every switch, in another country, without a known address, and with no question of the country', async () => {
    const own = await home('moneyDrop');
    await world('moneyDrop');
    const closed = async (what: string, code: string | null = 'GE') => {
      expect(days.guestCountryFor('moneyDrop', code), what).toBeUndefined();
      expect(days.guestToday(code).games.moneyDrop, what).toBe(0);
      await expect(start('moneyDrop', await guest(), code), what).rejects.toMatchObject({ statusCode: 404, message: 'Daily challenge not available' });
    };
    await closed('nothing is on');
    await allOn(1, ['moneyDrop']);
    await closed('no set yet');
    await madeYesterday();
    expect(days.guestCountryFor('moneyDrop', 'GE')).toBe('ge');
    for (const code of ['TR', 'AT', '', null]) { await closed(String(code), code); expect(days.guestToday(code)).toEqual(NOTHING); }
    for (const [key, off, on] of [['local-content.guests', false, true], ['local-content.guests', 'yes', true], ['local-content.on', false, true], ['local-content.market.ge.on', false, true], ['local-content.places.money-drop', 0, 1]] as const) {
      await set(key, off); await closed(`${key} ${String(off)}`);
      await set(key, on); expect(days.guestCountryFor('moneyDrop', 'GE'), key).toBe('ge');
    }
    // Its only question of the country is taken out: the day is the world's, and closed for guests.
    await word(own, 'moneyDrop', 'bad'); await read();
    await closed('taken out');
    expect(days.guestToday('GE')).toEqual({ ...NOTHING, country: 'ge' });
    await word(own, 'moneyDrop', 'good'); await read();
    expect(days.guestCountryFor('moneyDrop', 'GE')).toBe('ge');
    // A server that could not read it for a while closes it too.
    expect(days.guestCountryFor('moneyDrop', 'GE', new Date(Date.now() + 6 * 60_000))).toBeUndefined();
  });

  it('switched on today, it begins tomorrow: a set of today could hold what members have already', async () => {
    await home('countdown'); await world('countdown');
    await allOn(1, ['countdown']);
    await maker.guestDaysRound();
    expect([await row('countdown', ''), await row('countdown', 'ge'), await row('countdown', 'ge', 1)]).toEqual([undefined, undefined, [expect.any(String)]]);
    expect(days.guestCountryFor('countdown', 'GE')).toBeUndefined();
    // Held from the members at once.
    expect(days.heldFromMembers('countdown').size).toBeGreaterThan(2);
    // One written down in the last minutes of the day before is too late as well: not every server knows of it.
    await sql`UPDATE harness.guest_days SET day = day - 1, made_at = (day - 1)::timestamp AT TIME ZONE 'UTC' - interval '4 minutes'`; await read();
    expect(days.guestCountryFor('countdown', 'GE')).toBeUndefined();
    await sql`UPDATE harness.guest_days SET made_at = made_at - interval '2 minutes'`; await read();
    expect(days.guestCountryFor('countdown', 'GE')).toBe('ge');
  });

  it('many servers make one set; a question comes back only after the others; each country has its own, beside the same of the world', async () => {
    const own = [await home('careerPath'), await home('careerPath'), await home('careerPath')];
    await home('careerPath', 'tr'); await world('careerPath');
    await allOn(1, ['careerPath']); await set('local-content.market.tr.on', true);
    await Promise.all([maker.makeGuestDays(), maker.makeGuestDays(), maker.makeGuestDays()]);
    expect((await sql`SELECT country FROM harness.guest_days ORDER BY 1`).map((r) => r.country)).toEqual(['', 'ge', 'tr']);
    const [had, worlds]: [string[], string[]] = [[], []];
    for (let day = 0; day < 4; day += 1) {
      had.push(...(await row('careerPath', 'ge', 1))!); worlds.push(...(await row('careerPath', '', 1))!);
      // In two steps: no two days may meet on the way.
      await sql`UPDATE harness.guest_days SET day = day - 1000`; await sql`UPDATE harness.guest_days SET day = day + 999`; await read(); maker.forgetTried();
      await maker.guestDaysRound();
    }
    expect(new Set(had.slice(0, 3))).toEqual(new Set(own));
    expect(had[3]).toBe(had[0]);
    expect(new Set(worlds).size).toBe(worlds.length);
  });

  it('a hard one of the country only every third day, as for the members', async () => {
    await home('moneyDrop', 'ge', 'hard'); await world('moneyDrop');
    await allOn(1, ['moneyDrop']);
    const got: boolean[] = [];
    for (let add = 0; add < 6; add += 1) {
      maker.forgetTried(); await maker.makeGuestDays(new Date(Date.now() + add * DAY));
      got.push((await sql`SELECT 1 FROM harness.guest_days WHERE country = 'ge' AND day = ${days.utcDay(new Date(), add + 1)}`).length === 1);
    }
    expect(got.filter(Boolean)).toHaveLength(2);
    expect(got.lastIndexOf(true) - got.indexOf(true)).toBe(3);
  });

  it('a set is made once for all who come at the same moment, and says nothing of anybody in the log', async () => {
    const { logger } = await import('../../src/core/logger.js');
    const warned = vi.spyOn(logger, 'warn');
    await home('missingXi'); await world('missingXi');
    await allOn(1, ['missingXi']); await madeYesterday();
    const making = vi.spyOn(daily, 'guestSession');
    const guests = await Promise.all(Array.from({ length: 20 }, () => guest()));
    const views = await Promise.all(guests.map((g) => start('missingXi', g)));
    expect(making).toHaveBeenCalledTimes(1);
    expect(new Set(await Promise.all(views.map(async (v) => (await idsOf(v)).join())))).toHaveProperty('size', 1);
    expect(warned).not.toHaveBeenCalled();
    making.mockRestore(); warned.mockRestore();
  });

  it('a member of another day, and one whose server has never heard of a guest, is dealt as before', async () => {
    await world('moneyDrop', 12);
    expect(days.heldFromMembers('moneyDrop').size).toBe(0);
    const got = new Set<string>();
    for (let i = 0; i < 20; i += 1) for (const q of ((await daily.getChallengeSession(await player(), 'moneyDrop', 'ka')) as unknown as { questions: Array<{ id: string }> }).questions) got.add(q.id);
    expect(got.size).toBe(12);
  });

  it('the migration passes the release runner\'s rules and touches no table players use', async () => {
    const { classifyMigration } = await import('../../scripts/migration-safety.mjs' as string) as { classifyMigration: (body: string) => { nonTransactional: boolean } };
    const body = await readFile(new URL('../../supabase/migrations/20261231390700_guests_of_a_country.sql', import.meta.url), 'utf8');
    expect(classifyMigration(body).nonTransactional).toBe(false);
    expect(body).not.toMatch(/ALTER TABLE public\.|UPDATE public\./);
    expect(body).toContain("lock_timeout = '3s'");
  });
});
