import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { LANGS, open, throwaway, wipe } from './desk-line.js';

// The solo games of a country for players without an account: one set for all of them, which no member is dealt.

const fleet = vi.hoisted(() => ({ servers: ['me'] as string[] | null, copy: null as unknown }));
vi.mock('../../src/core/json-cache.js', async (orig) => ({ ...(await orig<object>()), readJsonCache: async (key: string) => (key.startsWith('local-content:held') ? fleet.copy : null) }));
vi.mock('../../src/realtime/serving-servers.js', async (orig) => ({ ...(await orig<object>()), serverId: 'me', servingServers: async () => fleet.servers }));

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
  let reserve: typeof import('../../src/modules/daily-challenges/guest-reserve.js');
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
  /** What the two timers do, but for making new sets. */
  const read = async () => { await switches.readLocalSwitch(); if (switches.guestsOn()) await maker.agreeOnGuestDays(); else days.everyServerKnows(null); };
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
    reserve = await import('../../src/modules/daily-challenges/guest-reserve.js');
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
    await sql`DELETE FROM harness.guest_day_servers`;
    switches.forgetLocalSwitch(); days.everyServerKnows(null); maker.forgetTried(); daily.forgetGuestCountrySets(); fleet.servers = ['me']; fleet.copy = null;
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
      // Written down, question by question: the same in every language, and from a server that has to put it together anew.
      const written = (await row(game, 'ge'))!;
      expect(await idsOf(a)).toEqual(written);
      for (const locale of ['en', 'tr', 'ar']) { daily.forgetGuestCountrySets(); expect(await idsOf(await start(game, await guest(), 'GE', locale)), locale).toEqual(written); }
    });

    it('no member is dealt a question of it: not that day, not the day before, not three days after, neither from the bank nor as one of their country', async () => {
      const own = [await home(game), await home(game)];
      await allOn(1, [game]); await madeYesterday();
      const today = [...reserve.reservedNow(game)];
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
      // A server that has just started and has not read its switches yet asks with the player's history, and deals nothing local.
      switches.forgetLocalSwitch();
      const fresh = await dealt();
      expect(today.filter((id) => fresh.has(id))).toEqual([]);
      expect(own.filter((id) => fresh.has(id))).toEqual([]);
      await read();
      // Four days after they are questions like any other.
      await sql`UPDATE harness.guest_days SET day = day - 4`; await read();
      expect(reserve.reservedNow(game).size).toBe(0);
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

  it('is open only while every server that takes players says that it knows the sets', async () => {
    await home('countdown'); await world('countdown');
    await allOn(1, ['countdown']); await madeYesterday();
    const isOpen = async () => { days.everyServerKnows(null); await maker.agreeOnGuestDays(); return days.guestCountryFor('countdown', 'GE') !== undefined; };
    const says = (server: string, knows: number, ago = '0 minutes') => sql`INSERT INTO harness.guest_day_servers (server, knows, seen_at) VALUES (${server}, ${days.utcDay(new Date(), knows)}, now() - ${ago}::interval) ON CONFLICT (server) DO UPDATE SET knows = EXCLUDED.knows, seen_at = EXCLUDED.seen_at`;
    expect(await isOpen()).toBe(true);
    // One of a version from before this says nothing.
    fleet.servers = ['me', 'other'];
    expect(await isOpen()).toBe(false);
    await says('other', -1); expect(await isOpen()).toBe(false);
    await says('other', 0); expect(await isOpen()).toBe(true);
    await says('other', 1, '4 minutes'); expect(await isOpen()).toBe(false);
    await says('other', 1); expect(await isOpen()).toBe(true);
    for (const nobody of [[], null]) { fleet.servers = nobody; expect(await isOpen()).toBe(false); }
    fleet.servers = ['me'];
    // What was agreed on holds for three minutes, not for longer.
    await isOpen();
    expect(days.guestCountryFor('countdown', 'GE', new Date(Date.now() + 2 * 60_000))).toBe('ge');
    expect(days.guestCountryFor('countdown', 'GE', new Date(Date.now() + 4 * 60_000))).toBeUndefined();
  });

  it('what guests have never comes back to a member, however little is left to choose from', async () => {
    for (let i = 0; i < 60; i += 1) await ask('moneyDrop', `plain${i}`, 'public', i % 2 ? 'medium' : 'easy');
    const all = (await sql<Array<{ id: string }>>`SELECT id FROM questions ORDER BY id`).map((q) => q.id);
    const held = all.slice(0, 54);
    await sql`INSERT INTO harness.guest_days (day, game, country, questions, spares) VALUES (${days.utcDay(new Date())}, 'moneyDrop', '', ${sql.array(held.slice(0, 5))}::uuid[], ${sql.array(held.slice(5))}::uuid[])`;
    const deals = async () => { for (let i = 0; i < 12; i += 1) { const ids = ((await daily.getChallengeSession(await player(), 'moneyDrop', 'ka')) as unknown as { questions: Array<{ id: string }> }).questions.map((q) => q.id); expect(ids).toHaveLength(5); expect(ids.filter((id) => held.includes(id))).toEqual([]); } };
    await read(); await deals();
    // Before the first reading, and when that fails too: the last list any server read.
    switches.forgetLocalSwitch(); await deals();
    fleet.copy = { moneyDrop: held };
    await sql`ALTER FUNCTION harness.guest_held(text) RENAME TO guest_held_gone`;
    try { await deals(); } finally { await sql`ALTER FUNCTION harness.guest_held_gone(text) RENAME TO guest_held`; }
    // One who has had all others gets one of those again, and none of these.
    const user = await player();
    await sql`INSERT INTO daily_challenge_served_questions (user_id, question_id) SELECT ${user}, x FROM unnest(${sql.array(all.slice(54))}::uuid[]) x`;
    await read();
    const again = ((await daily.getChallengeSession(user, 'moneyDrop', 'ka')) as unknown as { questions: Array<{ id: string }> }).questions.map((q) => q.id);
    expect(again.every((id) => all.slice(54).includes(id))).toBe(true);
  });

  it('no set is made that would leave the members too little', async () => {
    await home('moneyDrop'); await world('moneyDrop', 29);
    await allOn(1, ['moneyDrop']);
    expect(await maker.makeGuestDays()).toBe(false);
    await ask('moneyDrop', 'one more'); maker.forgetTried();
    expect(await maker.makeGuestDays()).toBe(true);
  });

  it('one of the world\'s that is taken out: the same spare comes for everybody, in every language', async () => {
    await home('careerPath'); await world('careerPath');
    await allOn(1, ['careerPath']); await madeYesterday();
    const [set] = await sql<Array<{ questions: string[]; own: string[]; instead: string[]; spares: string[] }>>`SELECT questions, own, instead, spares FROM harness.guest_days WHERE country = 'ge'`;
    const [gone, other] = set!.questions.filter((id) => !set!.own.includes(id));
    await sql`UPDATE questions SET status = 'archived' WHERE id = ANY(${sql.array([gone!, set!.spares[0]!])}::uuid[])`;
    const wanted = set!.questions.map((id) => (id === gone ? set!.spares[1] : id));
    for (const locale of ['ka', 'en', 'ar']) { daily.forgetGuestCountrySets(); expect(await idsOf(await start('careerPath', await guest(), 'GE', locale)), locale).toEqual(wanted); }
    // None is left to come: the game is closed rather than short.
    await sql`UPDATE questions SET status = 'archived' WHERE id = ANY(${sql.array([other!, ...set!.spares])}::uuid[])`; daily.forgetGuestCountrySets();
    await expect(start('careerPath', await guest())).rejects.toMatchObject({ statusCode: 404 });
  });

  it('a set that loses its own question before its day is made again; in its last hour, and on its day, it is not', async () => {
    const own = [await home('countdown'), await home('countdown')];
    await world('countdown');
    await allOn(1, ['countdown']);
    const noon = new Date(`${days.utcDay(new Date())}T12:00:00Z`); const late = new Date(`${days.utcDay(new Date())}T23:00:00Z`);
    await maker.makeGuestDays(noon); await read();
    const first = (await row('countdown', 'ge', 1))!;
    const [mine, other] = own.includes(first[0]!) ? [first[0]!, own.find((x) => x !== first[0])!] : [first.find((x) => own.includes(x))!, own.find((x) => !first.includes(x))!];
    await word(mine, 'countdown', 'bad'); await read(); maker.forgetTried();
    expect(await maker.makeGuestDays(late)).toBe(false);
    expect(await row('countdown', 'ge', 1)).toEqual(first);
    // Two servers at once: one of them does it.
    await Promise.all([maker.makeGuestDays(noon), maker.makeGuestDays(noon)]);
    maker.forgetTried(); await Promise.all([maker.makeGuestDays(noon), maker.makeGuestDays(noon)]);
    const second = (await row('countdown', 'ge', 1))!;
    expect([second.includes(other), second.includes(mine)]).toEqual([true, false]);
    await read(); maker.forgetTried();
    expect(await maker.makeGuestDays(noon)).toBe(false);
    // The other one gone as well: nothing better is to be had, and it stays as it is.
    await word(other, 'countdown', 'bad'); await read(); maker.forgetTried();
    expect(await maker.makeGuestDays(noon)).toBe(false);
  });

  it('the home page promises a member none of what is kept for guests', async () => {
    const own = await home('missingXi'); await world('missingXi');
    await allOn(1, ['missingXi']);
    const told = async () => { const id = await player(); return (await switches.localToday({ id, country: 'GE' })).games.missingXi; };
    expect(await told()).toBe(1);
    await madeYesterday();
    expect(await row('missingXi', 'ge')).toContain(own);
    expect(await told()).toBe(0);
    await home('missingXi'); switches.forgetLocalSwitch(); await read();
    expect(await told()).toBe(1);
  });

  it('switched off, the reservation goes on for three days, and then nothing is left of it', async () => {
    await home('countdown'); await world('countdown');
    await allOn(1, ['countdown']); await madeYesterday();
    await set('local-content.guests', false);
    expect(await maker.makeGuestDays()).toBe(false);
    expect(reserve.reservedNow('countdown').size).toBeGreaterThan(2);
    await sql`UPDATE harness.guest_days SET day = day - 3`; await read();
    expect(reserve.reservedNow('countdown').size).toBeGreaterThan(2);
    await sql`UPDATE harness.guest_days SET day = day - 1`; await read();
    expect(reserve.reservedNow('countdown').size).toBe(0);
    expect((await sql`SELECT harness.guest_days_now() AS n`)[0]!.n).toBeNull();
  });

  it('switched on today, it begins tomorrow: a set of today could hold what members have already', async () => {
    await home('countdown'); await world('countdown');
    await allOn(1, ['countdown']);
    await maker.guestDaysRound();
    expect([await row('countdown', ''), await row('countdown', 'ge'), await row('countdown', 'ge', 1)]).toEqual([undefined, undefined, [expect.any(String), expect.any(String)]]);
    expect(days.guestCountryFor('countdown', 'GE')).toBeUndefined();
    // Held from the members at once.
    expect(reserve.reservedNow('countdown').size).toBeGreaterThan(2);
    // One written down in the last hour of the day before is too late as well.
    await sql`UPDATE harness.guest_days SET day = day - 1, made_at = (day - 1)::timestamp AT TIME ZONE 'UTC' - interval '59 minutes'`; await read();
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
      const [w] = await sql<Array<{ questions: string[]; spares: string[] }>>`SELECT questions, spares FROM harness.guest_days WHERE country = '' AND day = ${days.utcDay(new Date(), 1)}`;
      had.push(...(await row('careerPath', 'ge', 1))!.filter((id) => own.includes(id))); worlds.push(...w!.questions, ...w!.spares);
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
    expect(reserve.reservedNow('moneyDrop').size).toBe(0);
    const got = new Set<string>();
    for (let i = 0; i < 20; i += 1) for (const q of ((await daily.getChallengeSession(await player(), 'moneyDrop', 'ka')) as unknown as { questions: Array<{ id: string }> }).questions) got.add(q.id);
    expect(got.size).toBe(12);
  });

  it('the rollback waits until the last set a guest may have seen is three days old, and then leaves nothing', async () => {
    const back = await readFile(new URL('../../supabase/rollbacks/20261231390700_guests_of_a_country_rollback.sql', import.meta.url), 'utf8');
    const db = postgres(TEST_DB!, { max: 1, onnotice: () => undefined });
    const undo = async () => { try { await db.unsafe(back); } catch (error) { await db.unsafe('ROLLBACK'); throw error; } };
    try {
      await home('countdown'); await world('countdown');
      await allOn(1, ['countdown']); await madeYesterday();
      await expect(undo()).rejects.toThrow(/switched on/);
      await set('local-content.guests', false);
      await expect(undo()).rejects.toThrow(/Not before/);
      await sql`UPDATE harness.guest_days SET day = day - 3, made_at = made_at - interval '3 days'`;
      await expect(undo()).rejects.toThrow(/Not before/);
      await sql`UPDATE harness.guest_days SET day = day - 1`;
      await undo();
      expect((await sql`SELECT to_regclass('harness.guest_days') AS t, (SELECT count(*)::int FROM pg_proc WHERE proname LIKE 'guest_%' AND pronamespace = 'harness'::regnamespace) AS n`)[0]).toEqual({ t: null, n: 0 });
    } finally {
      await db.end();
      if (!(await sql`SELECT to_regclass('harness.guest_days') AS t`)[0]!.t) await sql.unsafe(await readFile(new URL('../../supabase/migrations/20261231390700_guests_of_a_country.sql', import.meta.url), 'utf8'));
    }
  });

  it('the migration passes the release runner\'s rules and touches no table players use', async () => {
    const { classifyMigration } = await import('../../scripts/migration-safety.mjs' as string) as { classifyMigration: (body: string) => { nonTransactional: boolean } };
    const body = await readFile(new URL('../../supabase/migrations/20261231390700_guests_of_a_country.sql', import.meta.url), 'utf8');
    expect(classifyMigration(body).nonTransactional).toBe(false);
    expect(body).not.toMatch(/ALTER TABLE public\.|UPDATE public\./);
    expect(body).toContain("lock_timeout = '3s'");
  });
});
