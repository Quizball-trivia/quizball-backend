import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import '../setup.js';

/**
 * Opt-in, real PostgreSQL with every migration applied, filled with invented cards:
 *   DAILY_MAKERS_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_room_test_<name>
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', async (original) => ({ ...(await original<object>()), get sql() { return db.sql; }, withStatementTimeout: (read: (tx: unknown) => Promise<unknown>) => db.sql.begin(read) }));
const url = process.env.DAILY_MAKERS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:5432\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');

const { drawnDays } = await import('../../src/modules/harness/harness.days.drawn.js');
const { CARD_DETECTIVE, cardPool, idsOf } = await import('../../src/modules/harness/harness.days.cards.js');
const { contentMap } = await import('../../src/modules/harness/harness.content-map.js');
const { loadDays, planDays, undoPlan } = await import('../../src/modules/harness/harness.days.remake.js');
const { opening } = await import('../../src/modules/harness/harness.doubts.record.js');
const { numbersOf } = await import('../../src/modules/harness/harness.days.remake-numbers.js');
const { dailyChallengesRepo } = await import('../../src/modules/daily-challenges/daily-challenges.repo.js');

const NOW = new Date('2027-03-01T15:00:00Z');
const LANGS = ['en', 'es', 'ka', 'tr', 'ru', 'pt', 'de', 'fr', 'el', 'it', 'id', 'ar'];
const switchTo = (key: string, value: unknown) => db.sql`INSERT INTO harness.policies (key, value, note) VALUES (${key}, ${db.sql.json(value as never)}, 'test') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
const LETTERS = 'abcdefghijklmnopqrstuvwxyz';
/** No two of them a slip or two apart. */
const word = (n: number) => LETTERS[Math.floor(n / 26) % 26]!.repeat(6) + LETTERS[n % 26]!.repeat(6);
/** A name of its own for every card, in each alphabet. */
const spelt = (n: number, letters: string) => [Math.floor(n / 100), Math.floor(n / 10) % 10, n % 10].map((d) => letters[d]).join('') + letters[0];
const setOf = async (day: string) => (await db.sql<Array<{ ids: string[] }>>`SELECT card_ids::text[] AS ids FROM daily_card_detective_sets WHERE challenge_day = ${day}`)[0]?.ids;
const dayOf = async (day: string) => (await db.sql<Array<{ cards: { cards: Array<{ id: string; level: string }> }; number: number }>>`SELECT cards, number FROM card_detective_days WHERE day = ${day}`)[0];

describe.skipIf(!url)('Card Detective days on real Postgres', { timeout: 60_000 }, () => {
  beforeAll(async () => {
    db.sql = postgres(url!, { max: 3, onnotice: () => undefined, connection: { session_replication_role: 'replica' } as never });
  });
  afterAll(async () => {
    if (!db.sql) return;
    await switchTo('days.card-detective.store', false);
    await db.sql.end();
  });
  beforeEach(async () => {
    await db.sql`TRUNCATE card_detective_days, daily_card_detective_sets, daily_fifa_card_sets, fifa_card_words, daily_challenge_card_outcomes, fifa_cards CASCADE`;
    await db.sql`DELETE FROM harness.day_readings WHERE game = 'card-detective'`;
    await db.sql`DELETE FROM harness.replaced_days WHERE game = 'card-detective'`;
    await db.sql`DELETE FROM harness.content_marks WHERE game = 'card-detective'`;
    await db.sql`DELETE FROM harness.jobs WHERE kind = 'day_judge'`;
    const rows = Array.from({ length: 300 }, (_, i) => ({
      source_key: `s:E${i % 6}:${1000 + i}`, edition: `E${i % 6}`, edition_label: `E ${i % 6}`, name: `Moon ${word(i)}`, name_ka: spelt(i, 'აბგდევზთიკ'), accepted: [word(i), spelt(i, 'абвгдежзик'), spelt(i, 'αβγδεζηθικ'), spelt(i, 'بتثجحخدذرز')],
      overall: 80, position: 'ST', nation: 'Moonland', nation_code: 'xx', league: 'Moon League', club: 'Moon FC', pac: 1, sho: 2, pas: 3, dri: 4, def: 5, phy: 6, difficulty: ['easy', 'medium', 'hard', 'veryHard', 'veryHard'][i % 5]!,
    }));
    await db.sql`INSERT INTO fifa_cards ${db.sql(rows as never)}`;
    for (const [kind, w] of [['nation', 'Moonland'], ['league', 'Moon League'], ['club', 'Moon FC']]) await db.sql`INSERT INTO fifa_card_words (kind, word, labels) VALUES (${kind!}, ${w!}, ${db.sql.json(Object.fromEntries(LANGS.map((l) => [l, `${w} ${l}`])))})`;
    await switchTo('days.card-detective.store', true);
    await switchTo('days.card-detective.ahead', 12);
    await switchTo('days.card-detective.judge', false);
    contentMap.clearCache();
  });

  it('stores nothing while its switch is off, and the game deals for itself', async () => {
    await switchTo('days.card-detective.store', false);
    expect(await drawnDays.build('card-detective', 'test', NOW)).toEqual([]);
    expect((await dailyChallengesRepo.allocateDailyCardDetectiveSet('2027-03-01', 10, 'salt')).card_ids).toHaveLength(10);
    expect(await db.sql`SELECT count(*)::int AS n FROM card_detective_days`).toMatchObject([{ n: 0 }]);
  });

  it('writes down the days the game dealt itself as they are, stores the others, and the game plays exactly those', async () => {
    const own = (await dailyChallengesRepo.allocateDailyCardDetectiveSet('2027-03-01', 10, 'salt')).card_ids;
    expect(await drawnDays.build('card-detective', 'test', NOW)).toHaveLength(10);
    expect(await drawnDays.build('card-detective', 'test', NOW)).toHaveLength(2);
    expect(await drawnDays.build('card-detective', 'test', NOW)).toEqual([]);
    expect(await setOf('2027-03-01')).toEqual(own);
    expect((await dayOf('2027-03-01'))!.cards.cards.map((c) => c.id)).toEqual(own);
    const sets = await db.sql<Array<{ day: string; ids: string[] }>>`SELECT challenge_day::text AS day, card_ids::text[] AS ids FROM daily_card_detective_sets ORDER BY 1`;
    expect(sets).toHaveLength(13);
    expect(new Set(sets.flatMap((s) => s.ids)).size).toBe(130);
    for (const s of sets) expect((await dayOf(s.day))!.cards.cards.map((c) => c.id)).toEqual(s.ids);
    // Asked for a day HQ stored, the game takes it.
    expect((await dailyChallengesRepo.allocateDailyCardDetectiveSet('2027-03-05', 10, 'salt')).card_ids).toEqual(sets[4]!.ids);
    expect((await dayOf('2027-03-05'))!.number).toBe((await dayOf('2027-03-04'))!.number + 1);
  });

  it('deals no card some language cannot show, and none that was switched off', async () => {
    await db.sql`UPDATE fifa_cards SET accepted = accepted[1:3] WHERE difficulty = 'easy' AND edition <> 'E0'`;
    await db.sql`UPDATE fifa_cards SET is_active = false WHERE edition = 'E1'`;
    const out = new Set((await db.sql<Array<{ id: string }>>`SELECT id::text AS id FROM fifa_cards WHERE NOT is_active OR cardinality(accepted) = 3`).map((r) => r.id));
    await drawnDays.build('card-detective', 'test', NOW);
    const dealt = (await db.sql<Array<{ ids: string[] }>>`SELECT card_ids::text[] AS ids FROM daily_card_detective_sets`).flatMap((r) => r.ids);
    expect(dealt).toHaveLength(100);
    expect(dealt.filter((id) => out.has(id))).toEqual([]);
    await db.sql`DELETE FROM fifa_card_words WHERE kind = 'club'`;
    expect(await drawnDays.build('card-detective', 'test', new Date('2027-05-01T15:00:00Z'))).toEqual([]);
  });

  it('goes by what players did once enough of them had a card', async () => {
    const [card] = await db.sql<Array<{ id: string }>>`SELECT id::text AS id FROM fifa_cards WHERE difficulty = 'veryHard' LIMIT 1`;
    await db.sql`INSERT INTO daily_challenge_card_outcomes (completion_id, card_id, solved, clues_revealed, coins_left) SELECT gen_random_uuid(), ${card!.id}::uuid, true, 1, 80 FROM generate_series(1, 60)`;
    const rows = await CARD_DETECTIVE.rows(db.sql, Array.from({ length: 28 }, (_, i) => `2027-03-${String(i + 1).padStart(2, '0')}`), '2027-03-01', () => 7);
    expect(rows.flatMap((r) => (r.content as { cards: Array<{ id: string; level: string }> }).cards).find((c) => c.id === card!.id)?.level).toBe('easy');
  });

  it('gives a day to the judge first, and makes it again without the card he sent back, the others staying', async () => {
    await switchTo('days.card-detective.judge', true);
    await switchTo('days.card-detective.ahead', 0);
    expect(await drawnDays.build('card-detective', 'test', NOW)).toEqual([]);
    const [job] = await db.sql<Array<{ input: { reading: string; items: Array<{ id: string; text: string }> } }>>`SELECT input FROM harness.jobs WHERE kind = 'day_judge'`;
    expect(job!.input.items).toHaveLength(10);
    expect(job!.input.items[0]!.text).toContain('Moonland en, Moon FC en');
    const answer = (items: Array<{ id: string }>, weak: string | null) => db.sql.json(items.map((i) => ({ id: i.id, verdict: i.id === weak ? 'weak' : 'good', reasons: i.id === weak ? ['nobody known'] : [], right: 60, doubt: '', why: '' })) as never);
    await db.sql`UPDATE harness.day_readings SET answer = ${answer(job!.input.items, job!.input.items[3]!.id)} WHERE id = ${job!.input.reading}`;
    const [first] = await db.sql<Array<{ made: Array<{ items: Array<{ key: string }> }> }>>`SELECT made FROM harness.day_readings WHERE id = ${job!.input.reading}`;
    const keys = first!.made[0]!.items.map((i) => i.key);
    expect(await drawnDays.build('card-detective', 'test', NOW)).toEqual([]);
    expect(await drawnDays.build('card-detective', 'test', NOW)).toEqual([]);
    const [again] = await db.sql<Array<{ input: { reading: string; items: Array<{ id: string }> } }>>`SELECT input FROM harness.jobs WHERE kind = 'day_judge' AND input->>'reading' <> ${job!.input.reading}`;
    expect(again!.input.items).toHaveLength(1);
    await db.sql`UPDATE harness.day_readings SET answer = ${answer(again!.input.items, null)} WHERE id = ${again!.input.reading}`;
    expect(await drawnDays.build('card-detective', 'test', NOW)).toEqual(['2027-03-01']);
    const stored = (await setOf('2027-03-01'))!;
    expect(stored.filter((id) => keys.includes(id))).toHaveLength(9);
    expect(stored).not.toContain(keys[3]);
  });

  it('makes a stored day again without the card a person called bad, and puts the old one back', async () => {
    await drawnDays.build('card-detective', 'test', NOW);
    const day = '2027-03-06';
    const before = (await setOf(day))!;
    const [bad] = await db.sql<Array<{ name: string; label: string }>>`SELECT name, edition_label AS label FROM fifa_cards WHERE id = ${before[4]!}`;
    // Marked on another day's copy it would hold that day back, so the mark here stands for a card already taken out of the pool.
    await db.sql`UPDATE fifa_cards SET is_active = false WHERE id = ${before[4]!}`;
    const { plan } = await planDays('card-detective', { from: day, to: day, now: NOW });
    expect(idsOf(plan.days[0]!.after.content).filter((id) => before.includes(id))).toEqual(before.filter((id) => id !== before[4]));
    const { before: was, after: is } = await numbersOf(plan);
    expect([was['fewest easy cards in a day'], is['cards twice in these days']]).toEqual([expect.any(Number), 0]);
    plan.days[0]!.state = 'good';
    expect(await loadDays(plan, 5, NOW)).toMatchObject([{ day, done: true }]);
    const after = (await setOf(day))!;
    expect(after).toHaveLength(10);
    expect(after).not.toContain(before[4]);
    expect((await dayOf(day))!.cards.cards.map((c) => c.id)).toEqual(after);
    expect(bad!.name).toContain('Moon');
    expect(await undoPlan('card-detective', plan.id, true, NOW)).toMatchObject([{ day, done: true }]);
    expect(await setOf(day)).toEqual(before);
    expect((await dayOf(day))!.cards.cards.map((c) => c.id)).toEqual(before);
  });

  it('does not store a day whose card was switched off, or played, while it was read', async () => {
    const [row] = await CARD_DETECTIVE.rows(db.sql, ['2027-03-01'], '2027-03-01', () => 3);
    expect([...(await CARD_DETECTIVE.spoilt!(db.sql, [row!]))]).toEqual([]);
    expect([...(await CARD_DETECTIVE.spoilt!(db.sql, []))]).toEqual([]);
    // The same card twice in what is about to be stored, or on a day somebody else filled since.
    expect([...(await CARD_DETECTIVE.spoilt!(db.sql, [row!, { ...row!, day: '2027-03-02' }]))]).toEqual(['2027-03-02']);
    await db.sql`INSERT INTO daily_card_detective_sets (challenge_day, card_ids) VALUES ('2027-02-20', ${idsOf(row!.content)}::uuid[])`;
    expect([...(await CARD_DETECTIVE.spoilt!(db.sql, [row!]))]).toEqual(['2027-03-01']);
    await db.sql`DELETE FROM daily_card_detective_sets`;
    await db.sql`UPDATE fifa_cards SET is_active = false WHERE id = ${idsOf(row!.content)[0]!}`;
    expect([...(await CARD_DETECTIVE.spoilt!(db.sql, [row!]))]).toEqual(['2027-03-01']);
  });

  it('never writes over a day the game has, and gives no card twice when two days of a round lose one', async () => {
    const [row] = await CARD_DETECTIVE.rows(db.sql, ['2027-03-01'], '2027-03-01', () => 3);
    await dailyChallengesRepo.allocateDailyCardDetectiveSet('2027-03-01', 10, 'salt');
    await expect(db.sql.begin((tx) => CARD_DETECTIVE.stored!(tx as never, row!))).rejects.toThrow(/duplicate key/);
    await db.sql`DELETE FROM daily_card_detective_sets`;
    await db.sql`UPDATE fifa_cards SET is_active = false WHERE id NOT IN (SELECT id FROM fifa_cards ORDER BY source_key LIMIT 24)`;
    for (let seed = 1; seed <= 12; seed += 1) {
      const two = await CARD_DETECTIVE.rows(db.sql, ['2027-03-01', '2027-03-02'], '2027-03-01', () => seed);
      const bad = new Set(two.map((r) => idsOf(r.content)[0]!));
      const kept = new Map(two.map((r) => [r.day, { row: r, keys: new Set(idsOf(r.content).slice(1)), said: new Map() }]));
      const again = await CARD_DETECTIVE.rows(db.sql, two.map((r) => r.day), '2027-03-01', () => seed, bad, kept as never);
      expect(new Set(again.flatMap((r) => idsOf(r.content))).size).toBe(again.length * 10);
    }
  });

  it('leaves a remade day alone when the cards of the game were changed by hand since', async () => {
    await drawnDays.build('card-detective', 'test', NOW);
    const day = '2027-03-06';
    const cards = (await setOf(day))!;
    await db.sql`UPDATE fifa_cards SET is_active = false WHERE id = ${cards[0]!}`;
    const { plan } = await planDays('card-detective', { from: day, to: day, now: NOW });
    plan.days[0]!.state = 'good';
    const turn = [...cards].reverse();
    await db.sql`UPDATE daily_card_detective_sets SET card_ids = ${turn}::uuid[] WHERE challenge_day = ${day}`;
    expect(await loadDays(plan, 5, NOW)).toMatchObject([{ day, done: false, why: expect.stringContaining('by hand') }]);
    await db.sql`UPDATE daily_card_detective_sets SET card_ids = ${cards}::uuid[] WHERE challenge_day = ${day}`;
    // The Doubt Checker's record of a change knows the days of this game.
    let rows = '';
    expect(await loadDays(plan, 5, NOW, { guard: async (tx) => { const close = await opening(tx, [{ table: 'card_detective_days', key: [day] }]); rows = await close(); return null; } })).toMatchObject([{ day, done: true }]);
    expect(JSON.parse(rows)).toMatchObject([{ table: 'card_detective_days', key: [day] }]);
    await db.sql`UPDATE daily_card_detective_sets SET card_ids = ${turn}::uuid[] WHERE challenge_day = ${day}`;
    expect(await undoPlan('card-detective', plan.id, true, NOW)).toMatchObject([{ day, done: false, why: expect.stringContaining('by hand') }]);
    expect(await setOf(day)).toEqual(turn);
  });

  it('does not load a remade day whose new card another day got meanwhile', async () => {
    await drawnDays.build('card-detective', 'test', NOW);
    const day = '2027-03-06';
    const old = (await setOf(day))!;
    await db.sql`UPDATE fifa_cards SET is_active = false WHERE id = ${old[0]!}`;
    const { plan } = await planDays('card-detective', { from: day, to: day, now: NOW });
    plan.days[0]!.state = 'good';
    const fresh = idsOf(plan.days[0]!.after.content).find((id) => !old.includes(id))!;
    await db.sql`UPDATE daily_card_detective_sets SET card_ids = array_append(card_ids[1:9], ${fresh}::uuid) WHERE challenge_day = '2027-03-08'`;
    expect(await loadDays(plan, 5, NOW)).toMatchObject([{ day, done: false, why: expect.stringContaining('given to another day') }]);
  });

  it('does not put an old day back when another day got one of its cards, nor load one once HQ is switched off', async () => {
    await drawnDays.build('card-detective', 'test', NOW);
    const [day, other] = ['2027-03-06', '2027-03-08'];
    const old = (await setOf(day))!;
    const { plan } = await planDays('card-detective', { from: day, to: day, now: NOW });
    plan.days[0]!.state = 'good';
    await switchTo('days.card-detective.store', false);
    expect(await loadDays(plan, 5, NOW)).toMatchObject([{ day, done: false, why: expect.stringContaining('switched off') }]);
    expect(await setOf(day)).toEqual(old);
    await switchTo('days.card-detective.store', true);
    expect(await loadDays(plan, 5, NOW)).toMatchObject([{ day, done: true }]);
    const now = (await setOf(day))!;
    const there = (await setOf(other))!;
    await db.sql`UPDATE daily_card_detective_sets SET card_ids = array_append(card_ids[1:9], ${old[0]!}::uuid), created_at = now() WHERE challenge_day = ${other}`;
    expect(await undoPlan('card-detective', plan.id, true, NOW)).toMatchObject([{ day, done: false, why: expect.stringContaining('given to another day') }]);
    expect(await setOf(day)).toEqual(now);
    await db.sql`UPDATE daily_card_detective_sets SET card_ids = ${there}::uuid[] WHERE challenge_day = ${other}`;
    expect(await undoPlan('card-detective', plan.id, true, NOW)).toMatchObject([{ day, done: true }]);
    expect(await setOf(day)).toEqual(old);
  });

  it('puts no card back into two coming days, whichever undo comes first', async () => {
    await drawnDays.build('card-detective', 'test', NOW);
    const [a, b] = ['2027-03-06', '2027-03-08'];
    const oldA = (await setOf(a))!;
    const x = oldA[0]!;
    const remake = async (day: string) => { const { plan } = await planDays('card-detective', { from: day, to: day, now: NOW }); plan.days[0]!.state = 'good'; return plan; };
    const first = await remake(a);
    expect(await loadDays(first, 5, NOW)).toMatchObject([{ done: true }]);
    expect(await setOf(a)).not.toContain(x);
    // Keep a's other old cards out of b's replacement so only x is shared between first and second (older created_at does not block first's undo).
    await db.sql`INSERT INTO daily_card_detective_sets (challenge_day, card_ids, created_at) VALUES ('2027-02-01', ${oldA.slice(1)}::uuid[], '2020-01-01T00:00:00Z')`;
    // The other day gets the card that became free, and is made again without it.
    const there = (await setOf(b))!;
    await db.sql`UPDATE daily_card_detective_sets SET card_ids = ${[x, ...there.slice(1)]}::uuid[] WHERE challenge_day = ${b}`;
    await db.sql`UPDATE card_detective_days d SET cards = jsonb_set(d.cards, '{cards,0}', (SELECT r.content->'cards'->0 FROM harness.replaced_days r WHERE r.plan = ${first.id})) WHERE day = ${b}`;
    const second = await remake(b);
    expect(await loadDays(second, 5, NOW)).toMatchObject([{ done: true }]);
    expect(await setOf(b)).not.toContain(x);
    const u1 = await undoPlan('card-detective', first.id, true, NOW);
    expect(u1).toEqual([{ day: a, done: true, why: 'its old self is back' }]);
    expect(await undoPlan('card-detective', second.id, true, NOW)).toMatchObject([{ day: b, done: false, why: expect.stringContaining('given to another day') }]);
    expect([(await setOf(a))!.includes(x), (await setOf(b))!.includes(x)]).toEqual([true, false]);
  });

  it('sees a card another day got since, however far away that day is and whoever has it already', async () => {
    const [row] = await CARD_DETECTIVE.rows(db.sql, ['2027-03-05'], '2027-03-01', () => 3);
    const id = idsOf(row!.content)[0]!;
    const give = (day: string) => db.sql`INSERT INTO daily_card_detective_sets (challenge_day, card_ids) VALUES (${day}, ${[id]}::uuid[])`;
    await give('2027-03-03');
    const again = { ...row!, content: { cards: (row!.content as { cards: Array<{ id: string }> }).cards.map((c) => (c.id === id ? { ...c, on: ['2027-03-03'] } : c)) } };
    expect([...(await CARD_DETECTIVE.spoilt!(db.sql, [again]))]).toEqual([]);
    await give('2027-05-20');
    expect([...(await CARD_DETECTIVE.spoilt!(db.sql, [again]))]).toEqual(['2027-03-05']);
  });

  it('makes no day again that somebody has played', async () => {
    await drawnDays.build('card-detective', 'test', NOW);
    const day = '2027-03-06';
    const old = await setOf(day);
    const { plan } = await planDays('card-detective', { from: day, to: day, now: NOW });
    plan.days[0]!.state = 'good';
    const [user] = await db.sql<Array<{ id: string }>>`INSERT INTO users (id, email) VALUES (gen_random_uuid(), 'zorb@example.invalid') RETURNING id`;
    await db.sql`INSERT INTO daily_challenge_completions (user_id, challenge_type, challenge_day) VALUES (${user!.id}, 'cardDetective', ${day})`;
    expect(await loadDays(plan, 5, NOW)).toMatchObject([{ day, done: false, why: expect.stringContaining('played it already') }]);
    expect(await setOf(day)).toEqual(old);
    await db.sql`UPDATE daily_challenge_completions SET challenge_type = 'fifaCards'`;
    expect(await loadDays(plan, 5, NOW)).toMatchObject([{ day, done: true }]);
  });

  it('keeps no card of a read day that another day got meanwhile', async () => {
    const [row] = await CARD_DETECTIVE.rows(db.sql, ['2027-03-02'], '2027-03-01', () => 3);
    const ids = idsOf(row!.content);
    await db.sql`INSERT INTO daily_card_detective_sets (challenge_day, card_ids) VALUES ('2027-03-01', ${[ids[0]!]}::uuid[])`;
    const kept = new Map([[row!.day, { row: row!, keys: new Set(ids), said: new Map() }]]);
    const [again] = await CARD_DETECTIVE.rows(db.sql, ['2027-03-02'], '2027-03-01', () => 4, new Set(), kept as never);
    expect(idsOf(again!.content).filter((id) => ids.includes(id))).toEqual(ids.slice(1));
    expect([...(await CARD_DETECTIVE.spoilt!(db.sql, [again!]))]).toEqual([]);
  });

  it('goes on when every card was played near the day, and still sees one that another day got since', async () => {
    await db.sql`UPDATE fifa_cards SET is_active = false WHERE id NOT IN (SELECT id FROM fifa_cards ORDER BY source_key LIMIT 30)`;
    const ids = (await db.sql<Array<{ id: string }>>`SELECT id::text AS id FROM fifa_cards WHERE is_active ORDER BY source_key`).map((r) => r.id);
    const at = (day: string, from: number) => db.sql`INSERT INTO daily_card_detective_sets (challenge_day, card_ids) VALUES (${day}, ${ids.slice(from, from + 10)}::uuid[])`;
    await at('2027-02-26', 0); await at('2027-02-27', 10); await at('2027-03-02', 20);
    const rows = await CARD_DETECTIVE.rows(db.sql, ['2027-03-01', '2027-03-03'], '2027-03-01', () => 5);
    expect(rows).toHaveLength(2);
    expect([...(await CARD_DETECTIVE.spoilt!(db.sql, rows))]).toEqual([]);
    await db.sql`INSERT INTO daily_card_detective_sets (challenge_day, card_ids) VALUES ('2027-02-28', ${idsOf(rows[0]!.content).slice(0, 1)}::uuid[])`;
    expect([...(await CARD_DETECTIVE.spoilt!(db.sql, rows))]).toContain('2027-03-01');
  });

  it('loads the words and names of a file, and puts everything back but what somebody touched since', async () => {
    await db.sql`TRUNCATE fifa_card_words`;
    const [one, two, three] = await db.sql<Array<{ id: string; name: string }>>`SELECT id::text AS id, name FROM fifa_cards ORDER BY source_key LIMIT 3`;
    const state = async () => JSON.stringify([await db.sql`SELECT id, name, accepted, is_active FROM fifa_cards ORDER BY id`, await db.sql`SELECT kind, word, labels FROM fifa_card_words ORDER BY 1, 2`]);
    const before = await state();
    const dir = mkdtempSync(join(tmpdir(), 'card-words-'));
    // The triggers have to run: they keep the time of a change.
    const load = (...args: string[]) => execFileSync('npx', ['tsx', 'scripts/card-words-load.ts', '--target', 'local', ...args], { env: { ...process.env, DATABASE_URL: url }, encoding: 'utf8' });
    try {
      writeFileSync(join(dir, 'in.json'), JSON.stringify({ words: [{ kind: 'club', word: 'Moon FC', labels: Object.fromEntries(LANGS.map((l) => [l, `M ${l}`])) }], names: { [one!.id]: { add: ['Zorbine'], first: ['زورب'], name: 'Zorb Quill' } }, off: [two!.id, three!.id] }));
      load('--file', join(dir, 'in.json'));
      expect(await state()).toBe(before);
      load('--file', join(dir, 'in.json'), '--write', '--undo', join(dir, 'a.json'));
      expect((await db.sql`SELECT name, accepted[1] AS first FROM fifa_cards WHERE id = ${one!.id}`)[0]).toMatchObject({ name: 'Zorb Quill', first: 'زورب' });
      expect((await db.sql`SELECT count(*)::int AS n FROM fifa_cards WHERE NOT is_active`)[0]).toMatchObject({ n: 2 });
      load('--back', join(dir, 'a.json'), '--write');
      expect(await state()).toBe(before);
      load('--file', join(dir, 'in.json'), '--write', '--undo', join(dir, 'b.json'));
      await db.sql`UPDATE fifa_cards SET updated_at = now() + interval '1 second' WHERE id = ${two!.id}`;
      expect(load('--back', join(dir, 'b.json'), '--write')).toContain(two!.id);
      expect(await db.sql`SELECT id::text AS id FROM fifa_cards WHERE NOT is_active`).toMatchObject([{ id: two!.id }]);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it('gives the game its words only while HQ deals the days', async () => {
    vi.resetModules();
    const { gameWords } = await import('../../src/modules/daily-challenges/card-detective.words.js');
    const later = (n: number) => Date.now() + n * 3_600_000;
    await switchTo('days.card-detective.store', false);
    expect(await gameWords(later(1))).toBeNull();
    await switchTo('days.card-detective.store', true);
    expect((await gameWords(later(2)))!.say('club', 'Moon FC', 'en')).toBe('Moon FC en');
    await db.sql`DELETE FROM harness.policies WHERE key = 'days.card-detective.store'`;
    expect(await gameWords(later(3))).toBeNull();
    await switchTo('days.card-detective.store', true);
    expect(await gameWords(later(4))).not.toBeNull();
    // Nobody can say whether it is still on: the card as it always was.
    const real = db.sql;
    db.sql = (() => Promise.reject(new Error('no database'))) as never;
    try { expect(await gameWords(later(5))).toBeNull(); } finally { db.sql = real; }
    expect(await gameWords(later(6))).not.toBeNull();
  });

  it('makes a guest’s day with the words its name in the cache was given for', async () => {
    vi.resetModules();
    const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
    const asked = vi.spyOn(dailyChallengesService, 'getChallengeSession').mockResolvedValue({ cards: [] } as never);
    await dailyChallengesService.getGuestChallengeSession('cardDetective', 'ka');
    expect(asked.mock.calls[0]![3]).toMatchObject({ guest: true, words: { say: expect.any(Function) } });
    asked.mockRestore();
  });

  it('shows the day in HQ, and says how long the pool lasts', async () => {
    await drawnDays.build('card-detective', 'test', NOW);
    const day = await contentMap.day('card-detective', '2027-03-02');
    expect(day).toMatchObject({ stored: true, languages: [...LANGS].sort() });
    expect(day.sections).toHaveLength(10);
    expect(day.sections[0]!.lines[0]).toBe('ST, Moonland en, Moon FC en, Moon League en');
    // 300 cards for ten a day: 30 days, today among them.
    expect(await cardPool(db.sql, '2027-03-01')).toMatchObject({ days: 29, unused: 200, comesBack: 30, cards: 300, unwritten: 0 });
    await db.sql`UPDATE fifa_cards SET accepted = accepted[1:3] WHERE edition = 'E1' AND id NOT IN (SELECT unnest(card_ids) FROM daily_card_detective_sets)`;
    const fewer = await cardPool(db.sql, '2027-03-01');
    expect(fewer.unwritten).toBeGreaterThan(20);
    expect(fewer.unused).toBe(200 - fewer.unwritten);
    await db.sql`UPDATE fifa_cards SET accepted = accepted || 'زرب'::text WHERE cardinality(accepted) = 3`;
    const game = (await contentMap.overview(14, NOW)).games.find((g) => g.key === 'card-detective');
    expect(game).toMatchObject({ canBuildDays: true, madeIn: 'hq', lasts: { days: 29, says: expect.stringContaining('No new cards') } });
  });
});
