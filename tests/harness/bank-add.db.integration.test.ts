import { createHash, randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

/**
 * The bulk load of bank questions into Kick Off on real Postgres. Invented questions only.
 *   CONTENT_CARE_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_care
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
const url = process.env.CONTENT_CARE_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');
db.sql = postgres(url ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 4, onnotice: () => undefined });
const { addFromBank, addNumbers, takeBack } = await import('../../src/modules/harness/harness.bank-add.js');
const { contentHash, englishHash } = await import('../../src/modules/room/content-checks.js');

const LANGS = ['en', 'ka', 'es', 'tr', 'ru', 'pt', 'de', 'fr', 'el', 'it', 'id', 'ar'];
const OWN: Record<string, string> = { ka: 'მთვარე', ru: 'Луна', el: 'Φεγγάρι', ar: 'القمر' };
const L = (en: string) => Object.fromEntries(LANGS.map((l) => [l, OWN[l] ? `${OWN[l]} “${en}”` : en]));
const CAT = '77777777-7777-4777-8777-777777777778';
const OTHER = '77777777-7777-4777-8777-777777777779';
const category = { id: CAT, name: L('Moon League'), imageUrl: null, icon: null };
const OPTIONS = ['Crater City', 'Dust United', 'Orbit Town', 'Rover FC'];
const RUN = '20261224-test';
const poolId = (id: string) => `zq-${createHash('sha256').update(id).digest('hex').slice(0, 16)}`;

describe.skipIf(!url)('bank questions put into Kick Off in bulk', () => {
  afterAll(async () => { await db.sql?.end(); });
  beforeEach(async () => {
    await db.sql`DELETE FROM content_checks`; await db.sql`DELETE FROM content_quality`; await db.sql`DELETE FROM room_pool WHERE game = 'zone_match'`;
    await db.sql`DELETE FROM content_changes`; await db.sql`DELETE FROM questions WHERE category_id = ANY(${[CAT, OTHER]}::uuid[])`;
    for (const [id, slug] of [[CAT, 'moon-league-add'], [OTHER, 'mars-league-add']]) await db.sql`INSERT INTO categories (id, slug, name, is_active) VALUES (${id!}::uuid, ${slug!}, ${db.sql.json(L(slug!))}, true) ON CONFLICT DO NOTHING`;
    const payload = { id: 'live-0', category, prompt: L('Which moon club won the invented Tin Cup?'), options: OPTIONS.map(L), correctIndex: 1 };
    await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) VALUES ('zone_match', 'live-0', 'easy', 'fp-0', ${db.sql.json(payload)}, ARRAY['mcq'])`;
  });

  type Given = { verdict?: string; checkers?: Array<[string, string]>; practice?: boolean; cat?: string; judgedAs?: string };
  /** A published bank question, judged and checked as it reads. */
  async function add(prompt: string, { verdict = 'good', checkers = [['fable', 'ok'], ['gpt-pages', 'ok']], practice = false, cat = CAT, judgedAs = prompt }: Given = {}): Promise<string> {
    let id = randomUUID();
    while (/^[0-3]/.test(createHash('md5').update(id).digest('hex')) !== practice) id = randomUUID();
    await db.sql`INSERT INTO questions (id, category_id, type, difficulty, status, prompt) VALUES (${id}::uuid, ${cat}::uuid, 'mcq_single', 'hard', 'published', ${db.sql.json(L(prompt))})`;
    await db.sql`INSERT INTO question_payloads (question_id, payload) VALUES (${id}::uuid, ${db.sql.json({ type: 'mcq_single', options: OPTIONS.map((en, i) => ({ id: String(i), text: L(en), is_correct: i === 2 })) })})`;
    const of = (text: string) => ({ id: poolId(id), category: { ...category, id: cat }, prompt: L(text), options: OPTIONS.map(L), correctIndex: 2 });
    await db.sql`INSERT INTO content_quality (game, item_id, text_hash, verdict, models) VALUES ('zone_match', ${poolId(id)}, ${englishHash(of(judgedAs))}, ${verdict}, ARRAY['a', 'b'])`;
    for (const [checker, said] of checkers) await db.sql`INSERT INTO content_checks (game, item_id, checker, model, content_hash, verdict, how) VALUES ('zone_match', ${poolId(id)}, ${checker}, 'm', ${contentHash(of(prompt))}, ${said}, 'known')`;
    return poolId(id);
  }
  const load = (max = 300) => db.sql.begin((tx) => addFromBank(tx as never, { run: RUN, max }));
  const live = async () => (await db.sql<Array<{ item_id: string }>>`SELECT item_id FROM room_pool WHERE game = 'zone_match' AND enabled AND item_id <> 'live-0' ORDER BY item_id`).map((r) => r.item_id);

  it('adds what is judged good and agreed by two makers, and says why the rest stays out', async () => {
    const good = [await add('Which quartz keeper saved the invented Nebula Shield?'), await add('Who lifted the zephyr trophy after beating Nova Rangers?')];
    await add('Which dull club won the invented Dust Vase?', { verdict: 'medium' });
    await add('Which reworded winger wore the invented Comet Boots?', { judgedAs: 'Which winger wore the invented Comet Boots before?' });
    await add('Which captain missed the invented Halo Final?', { checkers: [['fable', 'ok']] });
    await add('Which referee stopped the invented Ember Derby?', { checkers: [['fable', 'ok'], ['opus-blind', 'ok']] });
    await add('Which scout found the invented Marble Twins?', { checkers: [['fable', 'ok'], ['gpt-pages', 'ok'], ['neon', 'wrong']] });
    await add('Which striker broke the gravity record in the Saturn derby?', { practice: true });
    await add('Which moon club won the invented Tin Cup?');
    await add('Who is currently captain of the invented Vapour Town?');
    await add('Which mars club won the invented Rust Plate?', { cat: OTHER });
    const { categories: done, notThere } = await load();
    expect(await live()).toEqual([...good].sort());
    expect(notThere).toBe(1);
    expect(done).toEqual([{ category: 'Moon League', before: 1, added: 2, left: { notAllowed: 1, cannotBeAsked: 1, rewordedSince: 1, notChecked: 3, asksTheSame: 1 } }]);
    const [row] = await db.sql`SELECT difficulty, tags, payload->'category'->>'id' AS cat, payload->>'id' AS id FROM room_pool WHERE item_id = ${good[0]!}`;
    expect(row).toEqual({ difficulty: 'hard', tags: ['mcq'], cat: CAT, id: good[0] });
    const log = await db.sql<Array<{ actor: string; reason: string }>>`SELECT DISTINCT actor, reason FROM content_changes WHERE action = 'added' AND item_id = ANY(${good}::text[])`;
    expect(log).toEqual([{ actor: 'bank add', reason: expect.stringContaining(RUN) }]);
    // Running it again adds nothing.
    expect((await load()).categories.reduce((n, d) => n + d.added, 0)).toBe(0);
  });

  it('asks nothing twice in other words, in this load or in another category', async () => {
    await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) VALUES ('zone_match', 'live-1', 'easy', 'fp-1', ${db.sql.json({ id: 'live-1', category: { ...category, id: OTHER }, prompt: L('Which amber goalkeeper stopped five shots in the Basalt Final?'), options: OPTIONS.map(L), correctIndex: 0 })}, ARRAY['mcq'])`;
    await add('In the Basalt Final, which amber goalkeeper stopped five shots?');
    await add('Which tiny forward scored for Pebble Rovers in the Granite Cup?');
    await add('Which tiny forward scored in the Granite Cup for Pebble Rovers?', { cat: OTHER });
    // The same words about another year are another question.
    await add('Which tall captain lifted the 2031 Moss Shield for Slate United?');
    await add('Which tall captain lifted the 2032 Moss Shield for Slate United?');
    const { categories: done } = await load();
    expect(done.reduce((n, d) => n + d.added, 0)).toBe(3);
    expect(done.reduce((n, d) => n + (d.left.asksTheSame ?? 0), 0)).toBe(2);
  });

  it('asks one of two that ask the same, and stops where it was told', async () => {
    await add('Which copper goalkeeper saved three invented quasar penalties on Titan?');
    await add('Which copper goalkeeper saved three invented quasar penalties at Titan?');
    await add('Who lifted the zephyr trophy after beating Nova Rangers?');
    expect((await load(1)).categories[0]).toMatchObject({ added: 1 });
    expect((await load()).categories[0]).toMatchObject({ added: 1, left: { asksTheSame: 1 } });
  });

  it('leaves out one a show holds, and one the pool has switched off', async () => {
    const held = 'Which velvet boss won the invented Opal League?';
    await add(held);
    const off = await add('Which ivory winger scored in the invented Basalt Final?');
    await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags, enabled) VALUES ('zone_match', ${off}, 'easy', 'fp-off', ${db.sql.json({ id: off })}, ARRAY['mcq'], false)`;
    await db.sql`INSERT INTO wl_show_packs (slug, event_date, pack) VALUES ('orshabatoba', '2026-12-28', ${db.sql.json({ rounds: [{ prompt: L(held) }] })}) ON CONFLICT DO NOTHING`;
    try {
      expect((await load()).categories).toEqual([{ category: 'Moon League', before: 1, added: 0, left: { heldElsewhere: 1 } }]);
      expect(await live()).toEqual([]);
    } finally { await db.sql`DELETE FROM wl_show_packs WHERE event_date = '2026-12-28'`; }
  });

  it('takes a run back whole and leaves everything else, one a person kept since included', async () => {
    await add('Which quartz keeper saved the invented Nebula Shield?');
    const kept = await add('Who lifted the zephyr trophy after beating Nova Rangers?');
    await load();
    expect(await live()).toHaveLength(2);
    await db.sql`INSERT INTO content_checks (game, item_id, checker, model, content_hash, verdict, how) VALUES ('zone_match', ${kept}, 'person', NULL, 'x', 'ok', 'known')`;
    expect(await db.sql.begin((tx) => takeBack(tx as never, '20261224-another'))).toBe(0);
    expect(await db.sql.begin((tx) => takeBack(tx as never, RUN))).toBe(1);
    expect(await live()).toEqual([kept]);
    expect((await db.sql`SELECT enabled FROM room_pool WHERE item_id = 'live-0'`)[0]).toEqual({ enabled: true });
  });

  it('adds number questions written outside by the same tests, and takes them back', async () => {
    const make = async (n: number, prompt: string, value: number, { checkers = ['claude-number', 'gemini-number'], cat = CAT, unit = 'caps' }: { checkers?: string[]; cat?: string; unit?: string } = {}) => {
      const item_id = `zs-${String(n).padStart(16, '0')}`;
      const payload = { id: item_id, kind: 'caps', unit: L(unit), value, precision: 0, prompt: L(prompt), source: 'Invented', category: { id: cat } };
      await db.sql`INSERT INTO content_quality (game, item_id, text_hash, verdict, models) VALUES ('zone_match', ${item_id}, ${englishHash(payload)}, 'good', ARRAY['a', 'b'])`;
      for (const checker of checkers) await db.sql`INSERT INTO content_checks (game, item_id, checker, model, content_hash, verdict, how) VALUES ('zone_match', ${item_id}, ${checker}, 'm', ${contentHash(payload)}, 'ok', 'known')`;
      return { item_id, difficulty: 'medium' as const, fingerprint: `number-${n}-of-the-moon`, payload };
    };
    const items = [
      await make(1, 'How many times did Orbo Tarn play for the Moon?', 86),
      // The same words but for the man, and another number: another question.
      await make(2, 'How many times did Vesk Tarn play for the Moon?', 71),
      // The same number too: the same question in other words.
      await make(3, 'How many times did Vesk Tarn play for the whole Moon?', 71),
      await make(4, 'How many moons did Orbo Tarn score on?', 9, { checkers: ['claude-number'] }),
      await make(5, 'How many craters did Orbo Tarn fall in?', 4, { checkers: ['claude-number', 'fable'] }),
      await make(6, 'How many rings did Saturn Rovers win?', 3, { cat: OTHER }),
      // Neither names nor years tell it from number 1, so another number does not make it another question.
      await make(7, 'How many times did Orbo Tarn play for the whole Moon?', 87),
      await make(8, 'How many trophies has Orbo Tarn currently won?', 5),
      await make(9, 'How many comets did Orbo Tarn catch?', 12),
    ];
    // Somebody switched the same question off before, under another id.
    await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags, enabled) VALUES ('zone_match', 'zs-old', 'easy', 'fp-old-number', ${db.sql.json({ ...items[8]!.payload, id: 'zs-old' })}, ARRAY['stat'], false)`;
    await db.sql`UPDATE content_quality SET verdict = 'bad' WHERE item_id = ${items[3]!.item_id}`;
    const put = () => db.sql.begin((tx) => addNumbers(tx as never, { run: RUN, items }));
    expect(await put()).toEqual({ categories: [{ category: 'Moon League', before: 0, added: 2, left: { asksTheSame: 3, notChecked: 1, notJudgedGood: 1, cannotBeAsked: 1 } }], notThere: 1, hadAlready: 0 });
    expect(await live()).toEqual([items[0]!.item_id, items[1]!.item_id]);
    expect((await db.sql`SELECT tags, difficulty FROM room_pool WHERE item_id = ${items[0]!.item_id}`)[0]).toEqual({ tags: ['stat'], difficulty: 'medium' });
    expect(await put()).toMatchObject({ categories: [{ before: 2, added: 0 }], hadAlready: 2 });
    expect(await db.sql.begin((tx) => takeBack(tx as never, RUN))).toBe(2);
    expect(await live()).toEqual([]);
  });
});
