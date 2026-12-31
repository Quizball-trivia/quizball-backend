import { createHash, randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

/**
 * Kick Off's copies held against the question bank (harness.kick-off-copies.ts), on real Postgres. Invented questions only.
 *   COPIES_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_copies
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
const url = process.env.COPIES_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');
db.sql = postgres(url ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 6, onnotice: () => undefined });
const { COPIES_ACTOR, copiesQuerySchema, differs, kickOffCopies, numberIn, textsApart } = await import('../../src/modules/harness/harness.kick-off-copies.js');
const { decideRepair } = await import('../../src/modules/harness/harness.question-repairs.js');
const { takeOffDoubted } = await import('../../src/modules/harness/harness.question-checker.js');
const { kickOffHq } = await import('../../src/modules/room/games/zone-match/zone-match.hq.js');
const { contentHash, isBankCopy, kickOffPoolId, kickOffStatPoolId } = await import('../../src/modules/room/content-checks.js');

const { EDITABLE_POLICIES } = await import('../../src/modules/harness/harness.schemas.js');

type Text = Record<string, string>;
const LANGS = ['en', 'ka', 'es', 'tr', 'ru', 'pt', 'de', 'fr', 'el', 'it', 'id', 'ar'];
const OWN: Text = { ka: 'მთვარე', ru: 'Луна', el: 'Φεγγάρι', ar: 'القمر' };
const L = (en: string): Text => Object.fromEntries(LANGS.map((l) => [l, OWN[l] ? `${OWN[l]} “${en}”` : en]));
const CAT = '6d6d6d6d-6666-4666-8666-66666666d6d6';
const OPTIONS = ['Crater City', 'Dust United', 'Orbit Town', 'Rover FC'];
const answers = (options = OPTIONS, right = 1) => options.map((o, i) => ({ id: String(i), text: L(o), is_correct: i === right }));

describe('how a copy differs from its question', () => {
  const bank = (over = {}) => ({ status: 'published', prompt: L('Who won?'), options: answers(), ...over });
  const copy = (over = {}) => ({ prompt: L('Who won?'), options: OPTIONS.map(L), correctIndex: 1, ...over });
  it('is told by the question being there and by the right answer, whatever the wording', () => {
    expect(differs(bank(), copy())).toBeNull();
    expect([differs(null, copy())!.found, differs(bank({ status: 'archived' }), copy())!.found, differs(bank({ status: 'draft' }), copy())!.found]).toEqual(['gone', 'off', 'off']);
    // Another option is right now, also when the copy asks in other words or has a wrong option of its own.
    const own = copy({ prompt: L('Which club took it?'), options: ['Crater City', 'Dust United', 'Orbit Town', 'Quasar FC'].map(L) });
    expect(differs(bank({ options: answers(OPTIONS, 2) }), own)).toEqual({ found: 'answer', says: 'Another option is right: the bank says “Orbit Town”, Kick Off “Dust United”', languages: ['en'] });
    // The other way round: the bank's right answer is a wrong one here, though the bank does not know ours at all.
    expect(differs(bank({ options: answers(['Nova', 'Rover FC', 'Zenith', 'Comet AC']) }), copy())!.found).toBe('answer');
    // In neither is the other's right answer wrong: it may be the same one in other words, so somebody reads it first.
    for (const says of ['Comet AC', 'Dust United FC', 'Dust Utd']) expect(differs(bank({ options: answers(['Crater City', says, 'Orbit Town', 'Rover FC']) }), copy())).toEqual({ found: 'wording', says: `The right answer reads differently: the bank says “${says}”, Kick Off “Dust United”`, languages: ['en'] });
    // The same options in another order have the same right answer.
    expect(differs(bank({ options: answers(['Dust United', 'Crater City', 'Orbit Town', 'Rover FC'], 0) }), copy())!.found).toBe('texts');
    // Spelling is no other answer; a score is not a number without its dash.
    expect(differs(bank({ options: answers(['a', 'Dúst-United.', 'c', 'd']) }), copy())!.found).toBe('texts');
    expect(differs(bank({ options: answers(['a', '1-0', 'c', 'd']) }), copy({ options: ['a', '10', 'c', 'd'].map(L) }))!.found).toBe('wording');
    expect(differs(bank({ options: answers(['a', '1,000', 'c', 'd']) }), copy({ options: ['a', '1000', 'c', 'd'].map(L) }))!.found).toBe('texts');
  });
  it('is told of number questions only where the text is a plain number', () => {
    expect(['9', '9 goals', '1,234', '2.5', ' 7 '].map(numberIn)).toEqual([9, 9, 1234, 2.5, 7]);
    expect(['2-1', '1.5 million', '7th or 8th', 'nine', '-3', '', null, '3 of 4', '2 dozen', '10%'].map(numberIn)).toEqual(Array(10).fill(null));
    const number = (value: number, over = {}) => ({ prompt: L('Who won?'), value, precision: 0, ...over });
    const nine = bank({ options: answers(['7', '9 cups', '11', '13']) });
    expect([differs(nine, number(9)), differs(nine, number(11))!.found, differs(nine, number(10))!.found, differs(bank({ options: answers(['a', '2-1', 'b', 'c']) }), number(2))!.found]).toEqual([null, 'answer', 'wording', 'unclear']);
  });
  it('names the languages that read differently, and what cannot be compared', () => {
    const es = copy({ prompt: { ...L('Who won?'), es: 'otro' }, options: OPTIONS.map((o, i) => ({ ...L(o), ...(i === 3 ? { ka: '' } : {}) })) });
    expect(differs(bank(), es)).toEqual({ found: 'texts', says: 'It reads differently: es, ka', languages: ['es', 'ka'] });
    expect(textsApart(bank(), es)).toEqual([{ language: 'es', bank: 'Who won?', copy: 'otro' }, { language: 'ka', bank: 'მთვარე “Rover FC”', copy: '' }]);
    // A language the bank does not have is none.
    expect(differs(bank({ prompt: { en: 'Who won?' } }), copy())).toBeNull();
    expect([differs(bank({ options: null }), copy())!.found, differs(bank({ options: answers().map((o) => ({ ...o, is_correct: true })) }), copy())!.found, differs(bank({ options: answers(OPTIONS.slice(0, 2)) }), copy())!.found]).toEqual(['unclear', 'unclear', 'unclear']);
  });
});

describe.skipIf(!url)('the round of Kick Off copies, on real Postgres', { timeout: 60_000 }, () => {
  afterAll(async () => { await db.sql?.end(); });
  const set = (key: string, value: unknown) => db.sql`INSERT INTO harness.policies (key, value, note) VALUES (${key}, ${db.sql.json(value as never)}, 'test') ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = now()`;
  beforeEach(async () => {
    for (const t of ['harness.kick_off_copies', 'harness.content_marks', 'harness.question_repairs', 'harness.question_watch', 'content_pending', 'content_checks', 'content_changes', "room_pool WHERE game = 'zone_match'", "harness.events WHERE type = 'content_check'", "harness.policies WHERE key = 'copies.state'"]) await db.sql.unsafe(`DELETE FROM ${t}`);
    await db.sql`DELETE FROM questions WHERE category_id = ${CAT}::uuid`;
    await db.sql`INSERT INTO categories (id, slug, name, is_active) VALUES (${CAT}::uuid, 'moon-round', ${db.sql.json(L('Moon'))}, true) ON CONFLICT (id) DO NOTHING`;
    await set('copies.mode', 'on'); await set('copies.most', 25); await set('copies.count_from', '');
  });
  /** The next server's turn has come. */
  const round = async (...args: Parameters<typeof kickOffCopies.runDue>) => { await db.sql`UPDATE harness.policies SET value = value - 'turn' WHERE key = 'copies.state'`; return kickOffCopies.runDue(...args); };
  const NIGHT = new Date('2027-03-01T23:00:00Z');
  /** The night's walk, as if none had been. */
  const walk = async () => { await db.sql`UPDATE harness.policies SET value = jsonb_set(value, '{walk,night}', '"2000-01-01"') WHERE key = 'copies.state'`; return round(NIGHT); };
  let n = 0;
  async function make({ copy = {}, value }: { copy?: object; value?: number } = {}) {
    let id = randomUUID();
    while (/^[0-3]/.test(createHash('md5').update(id).digest('hex'))) id = randomUUID();
    n += 1; const en = `Which moon club won cup ${n}?`;
    const options = value === undefined ? OPTIONS : ['7', '9', '11', '13'];
    await db.sql`INSERT INTO questions (id, category_id, type, difficulty, status, prompt) VALUES (${id}::uuid, ${CAT}::uuid, 'mcq_single', 'easy', 'published', ${db.sql.json(L(en))})`;
    await db.sql`INSERT INTO question_payloads (question_id, payload) VALUES (${id}::uuid, ${db.sql.json({ type: 'mcq_single', options: answers(options) })})`;
    const [{ item }] = await db.sql<Array<{ item: string }>>`SELECT ${value === undefined ? kickOffPoolId(db.sql`${id}::uuid`) : kickOffStatPoolId(db.sql`${id}::uuid`)} AS item`;
    const of = { id: item, category: { id: CAT, name: L('Moon'), imageUrl: null, icon: null }, prompt: L(en), ...(value === undefined ? { options: OPTIONS.map(L), correctIndex: 1 } : { value, precision: 0, unit: L('cups'), kind: 'invented', source: 'invented' }), ...copy };
    await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) VALUES ('zone_match', ${item}, 'easy', ${item}, ${db.sql.json(of as never)}, ARRAY[${value === undefined ? 'mcq' : 'stat'}])`;
    for (const c of ['fable', 'gpt-pages']) await db.sql`INSERT INTO content_checks (game, item_id, checker, model, content_hash, verdict, how) VALUES ('zone_match', ${item}, ${c}, 'm', ${contentHash(of)}, 'ok', 'known')`;
    return { id, item, en };
  }
  const status = (id: string, to: string) => db.sql`UPDATE questions SET status = ${to} WHERE id = ${id}::uuid`;
  const right = (id: string, at: number) => db.sql`UPDATE question_payloads SET payload = ${db.sql.json({ type: 'mcq_single', options: answers(OPTIONS, at) })} WHERE question_id = ${id}::uuid`;
  const on = async (...items: string[]) => { const rows = new Map((await db.sql<Array<{ item_id: string; enabled: boolean }>>`SELECT item_id, enabled FROM room_pool WHERE game = 'zone_match'`).map((r) => [r.item_id, r.enabled])); return items.map((i) => rows.get(i)); };
  const mode = async () => (await db.sql`SELECT value FROM harness.policies WHERE key = 'copies.mode'`)[0]!.value;
  const foundOf = async (item: string) => (await db.sql<Array<{ found: string | null; says: string | null; kept: boolean; languages: string[] }>>`SELECT found, says, kept, languages FROM harness.kick_off_copies WHERE item_id = ${item}`)[0];
  /** The pool, what was said of it and what waits, letter for letter. */
  const pool = async () => (await db.sql`SELECT (SELECT jsonb_agg(to_jsonb(p) ORDER BY item_id) FROM room_pool p WHERE game = 'zone_match')::text || (SELECT jsonb_agg(to_jsonb(c) ORDER BY item_id, checker) FROM content_checks c)::text || (SELECT count(*) FROM content_pending) AS all`)[0]!.all as string;
  /** As if every change until now had been looked at (the round looks back 15 minutes). */
  const markNow = () => db.sql`UPDATE harness.policies SET value = value || jsonb_build_object('mark', (clock_timestamp() + interval '15 minutes')::text) WHERE key = 'copies.state'`;
  const state = async () => (await db.sql`SELECT value FROM harness.policies WHERE key = 'copies.state'`)[0]?.value as { mark?: string; walk?: { night: string; done: boolean }; stopped?: object } | undefined;

  it('switches off the copy of a question that left the games, and of one with another right answer, and writes nothing else', async () => {
    const [archived, draft, deleted, answer, reworded, number, numberSame, same, texts] = [await make(), await make(), await make(), await make(), await make({ copy: { prompt: L('Who took it in its own words?'), options: ['Crater City', 'Dust United', 'Orbit Town', 'Quasar FC'].map(L) } }), await make({ value: 11 }), await make({ value: 9 }), await make(), await make({ copy: { options: OPTIONS.map((o, i) => (i === 0 ? { ...L(o), es: 'otra' } : L(o))) } })];
    const before = await db.sql`SELECT item_id, payload, difficulty, tags FROM room_pool ORDER BY item_id`;
    const checks = await db.sql`SELECT * FROM content_checks ORDER BY item_id, checker`;
    const bank = await db.sql`SELECT q.*, p.payload FROM questions q JOIN question_payloads p ON p.question_id = q.id WHERE q.id <> ALL(${[archived.id, draft.id, deleted.id, answer.id, reworded.id]}::uuid[]) ORDER BY q.id`;
    expect(await round()).toMatchObject({ looked: 9, off: [number.item] });
    await db.sql`UPDATE content_changes SET at = at - interval '1 hour'`;
    await status(archived.id, 'archived'); await status(draft.id, 'draft'); await db.sql`DELETE FROM questions WHERE id = ${deleted.id}::uuid`; await right(answer.id, 2); await right(reworded.id, 0);
    expect((await round()).off.sort()).toEqual([archived, draft, answer, reworded].map((q) => q.item).sort());
    // A deleted question leaves no trace to look at: the night's walk finds it.
    expect((await walk()).off).toEqual([deleted.item]);
    expect(await on(archived.item, draft.item, deleted.item, answer.item, reworded.item, number.item, numberSame.item, same.item, texts.item)).toEqual([false, false, false, false, false, false, true, true, true]);
    const log = new Map((await db.sql`SELECT item_id, actor, reason FROM content_changes WHERE action = 'switched_off'`).map((r) => [r.item_id, [r.actor, r.reason]]));
    expect([archived, draft, deleted, answer, number].map((q) => log.get(q.item))).toEqual([
      [COPIES_ACTOR, 'Its question is archived'], [COPIES_ACTOR, 'Its question is a draft'], [COPIES_ACTOR, 'Its question was deleted'],
      [COPIES_ACTOR, 'Another option is right: the bank says “Orbit Town”, Kick Off “Dust United”'], [COPIES_ACTOR, 'Another option is right: the bank says 9, Kick Off 11'],
    ]);
    // No text, no approval, nothing of the bank.
    expect(await db.sql`SELECT item_id, payload, difficulty, tags FROM room_pool ORDER BY item_id`).toEqual(before);
    expect(await db.sql`SELECT * FROM content_checks ORDER BY item_id, checker`).toEqual(checks);
    expect(await db.sql`SELECT q.*, p.payload FROM questions q JOIN question_payloads p ON p.question_id = q.id WHERE q.id <> ALL(${[archived.id, draft.id, answer.id, reworded.id]}::uuid[]) ORDER BY q.id`).toEqual(bank);
    expect(await foundOf(texts.item)).toEqual({ found: 'texts', says: 'It reads differently: es', kept: false, languages: ['es'] });
  });

  it('never brings one back: only a person does, and then it stays', async () => {
    const [a, b] = [await make(), await make()];
    await round();
    await status(a.id, 'archived'); await right(b.id, 3);
    await round();
    await status(a.id, 'published'); await right(b.id, 1);
    await round(); await round(new Date(Date.now() + 86_400_000));
    expect(await on(a.item, b.item)).toEqual([false, false]);
    expect(await db.sql`SELECT 1 FROM content_pending`).toHaveLength(0);
    // The Question Checker takes the question off and repairs it, with a list from before on which the copy stands.
    const version = (await db.sql`SELECT md5(payload::text) || '/x' AS v FROM room_pool WHERE item_id = ${a.item}`)[0]!.v as string;
    await db.sql`INSERT INTO harness.question_watch (question_id, asked_at, seen_at, off_at, off_reason, off_with) VALUES (${a.id}::uuid, now(), now(), now(), 'x', ${db.sql.json({ pool: [a.item], partner: [], copies: { [a.item]: version } })})`;
    expect(await db.sql.begin((tx) => takeOffDoubted(tx as never, a.id, 'both said wrong'))).toBe('off');
    const wording = { prompt: L(a.en), options: OPTIONS.map(L), correctIndex: 1 };
    const after = { ...wording, prompt: L(`${a.en} Again`) };
    const [r] = await db.sql<Array<{ id: string }>>`INSERT INTO harness.question_repairs (question_id, state, before, after) VALUES (${a.id}::uuid, 'proposed', ${db.sql.json(wording)}, ${db.sql.json(after)}) RETURNING id`;
    const said = ['codex', 'claude'].map((checker) => ({ checker, model: 'm', verdict: 'ok' as const, how: 'known' as const, note: null, url: null }));
    expect(await db.sql.begin((tx) => decideRepair(tx as never, r!.id, contentHash({ ...after, category: { id: CAT } }), said, randomUUID()))).toBe('failed');
    expect(await on(a.item)).toEqual([false]);

    const [row] = await db.sql<Array<{ payload: Record<string, unknown>; rev: string }>>`SELECT payload, (extract(epoch FROM updated_at) * 1000000)::bigint::text AS rev FROM room_pool WHERE item_id = ${b.item}`;
    await right(b.id, 3);
    await kickOffHq.setEnabled(b.item, true, 'Ada', contentHash(row!.payload), row!.rev);
    await round();
    expect(await on(b.item)).toEqual([true]);
    expect(await foundOf(b.item)).toMatchObject({ found: 'answer', kept: true });
  });

  it('takes off a copy whose question was gone before anybody looked, and leaves the ones that never had one', async () => {
    const [mcq, number, written, counted, scored] = [await make(), await make({ value: 9 }), await make({ copy: { source: 'Written by the moon desk' } }), await make({ value: 9 }), await make({ value: 9 })];
    await db.sql`UPDATE room_pool SET payload = payload || '{"source": "Question bank"}' WHERE item_id = ${number.item}`;
    await db.sql`UPDATE room_pool SET item_id = 'alone-1', fingerprint = 'alone-1' WHERE item_id = ${scored.item}`;
    await db.sql`DELETE FROM questions WHERE category_id = ${CAT}::uuid`;
    // The database and the daily check tell them apart alike.
    const rows = await db.sql<Array<{ item_id: string; payload: Record<string, unknown> }>>`SELECT item_id, payload FROM room_pool WHERE game = 'zone_match'`;
    expect((await round()).off.sort()).toEqual([mcq.item, number.item].sort());
    expect(await on(mcq.item, number.item, written.item, counted.item, 'alone-1')).toEqual([false, false, true, true, true]);
    const said = new Map((await db.sql`SELECT item_id, of_bank FROM harness.kick_off_copies`).map((r) => [r.item_id, r.of_bank]));
    expect(rows.map((r) => isBankCopy(r.item_id, r.payload))).toEqual(rows.map((r) => said.get(r.item_id)));
    expect((await db.sql`SELECT DISTINCT reason FROM content_changes WHERE actor = ${COPIES_ACTOR}`)).toEqual([{ reason: 'Its question was deleted' }]);
    expect((await kickOffCopies.status(copiesQuerySchema.parse({ found: 'alone' }))).copies.map((c) => c.id).sort()).toEqual([written.item, counted.item, 'alone-1'].sort());
  });

  it('puts a right answer that only reads differently on the list, and takes nothing off for it', async () => {
    const q = await make();
    await round();
    await db.sql`UPDATE question_payloads SET payload = ${db.sql.json({ type: 'mcq_single', options: answers(['Crater City', 'Dust United FC', 'Orbit Town', 'Rover FC']) })} WHERE question_id = ${q.id}::uuid`;
    expect((await round()).off).toEqual([]);
    expect(await foundOf(q.item)).toMatchObject({ found: 'wording', languages: ['en'] });
    expect(await on(q.item)).toEqual([true]);
  });

  it('leaves what a person marked Good, also when that comes at the last moment', async () => {
    const [good, late] = [await make(), await make()];
    const lines = OPTIONS.map((text, i) => ({ text, mark: i === 1 ? 'right' : 'wrong' }));
    const mark = (q: { item: string; en: string }) => db.sql`INSERT INTO harness.content_marks (game, shelf, item_id, mark, title, lines, member, member_id) VALUES ('zone-match', 'kickoff', ${q.item}, 'good', ${q.en}, ${db.sql.json(lines)}, 'Ada', 'ada')`;
    await round();
    await db.sql`UPDATE content_changes SET at = at - interval '1 hour'`;
    await mark(good); await status(good.id, 'archived'); await status(late.id, 'archived');
    let go!: () => void; const free = new Promise<void>((r) => { go = r; }); let has!: () => void; const held = new Promise<void>((r) => { has = r; });
    const publisher = db.sql.begin(async (tx) => { await tx`SELECT pg_advisory_xact_lock(hashtext('zone_match:publish'))`; has(); await free; });
    await held;
    const under = round();
    await new Promise((r) => setTimeout(r, 400)); await mark(late); go(); await publisher;
    expect((await under).off).toEqual([]);
    expect(await on(good.item, late.item)).toEqual([true, true]);
    expect(await foundOf(good.item)).toMatchObject({ found: 'off', kept: true });
    // What is marked is what was read: with another right answer it is another copy.
    await db.sql`UPDATE room_pool SET payload = jsonb_set(payload, '{correctIndex}', '0') WHERE item_id = ${good.item}`;
    expect((await round()).off).toEqual([good.item]);
  });

  it('takes a Good mark for the whole copy as it was then: with another English it goes out, and where nobody knows it is read first', async () => {
    const qs = [await make(), await make(), await make(), await make(), await make()];
    const [same, translated, switched, atOnce, rewritten] = qs as [typeof qs[0], typeof qs[0], typeof qs[0], typeof qs[0], typeof qs[0]];
    await round();
    await db.sql`UPDATE content_changes SET at = at - interval '1 hour'`;
    const lines = OPTIONS.map((text, i) => ({ text, mark: i === 1 ? 'right' : 'wrong' }));
    for (const q of qs) await db.sql`INSERT INTO harness.content_marks (game, shelf, item_id, mark, title, lines, member, member_id) VALUES ('zone-match', 'kickoff', ${q.item}, 'good', ${q.en}, ${db.sql.json(lines)}, 'Ada', 'ada')`;
    // Another Georgian answer: in English it is as it was marked.
    await db.sql`UPDATE room_pool SET payload = jsonb_set(payload, '{options,1,ka}', '"სხვა"') WHERE item_id = ${translated.item}`;
    await db.sql`UPDATE room_pool SET payload = jsonb_set(payload, '{options,2,en}', '"Another Town"') WHERE item_id = ${rewritten.item}`;
    // Switched off and on: what else was written with that, the log does not say.
    for (const on of [false, true]) await db.sql`UPDATE room_pool SET enabled = ${on} WHERE item_id = ${switched.item}`;
    // Changed five minutes before it was marked: which of the two came first is not sure.
    await db.sql`INSERT INTO content_changes (game, item_id, action, at) VALUES ('zone_match', ${atOnce.item}, 'rewritten', now() - interval '5 minutes')`;
    for (const q of qs) await status(q.id, 'archived');
    expect((await round()).off).toEqual([rewritten.item]);
    expect(await on(same.item, translated.item, switched.item, atOnce.item)).toEqual([true, true, true, true]);
    const list = (await kickOffCopies.status(copiesQuerySchema.parse({ found: 'off' }))).copies;
    expect(new Map(list.map((c) => [c.id, [c.kept, c.ask]]))).toEqual(new Map([[same.item, [true, false]], [translated.item, [false, true]], [switched.item, [false, true]], [atOnce.item, [false, true]]]));
    expect((await kickOffCopies.pair(same.item)).protection).toEqual({ how: 'good', by: 'Ada' });
    expect((await kickOffCopies.pair(translated.item)).protection).toBeNull();
    expect((await round()).off).toEqual([]);
  });

  it('says what really protects a copy, also after the own word is taken back', async () => {
    const [q, put] = [await make(), await make()];
    await round();
    await db.sql`UPDATE content_changes SET at = at - interval '1 hour'`;
    await db.sql`INSERT INTO harness.content_marks (game, shelf, item_id, mark, title, lines, member, member_id) VALUES ('zone-match', 'kickoff', ${q.item}, 'good', ${q.en}, ${db.sql.json(OPTIONS.map((text, i) => ({ text, mark: i === 1 ? 'right' : 'wrong' })))}, 'Bo', 'bo')`;
    const { hash } = await kickOffCopies.pair(q.item);
    expect(await kickOffCopies.keep(q.item, { hash, keep: true }, 'Ada')).toEqual({ id: q.item, kept: true, protection: { how: 'kept', by: 'Ada' } });
    expect(await kickOffCopies.keep(q.item, { hash, keep: false }, 'Ada')).toEqual({ id: q.item, kept: false, protection: { how: 'good', by: 'Bo' } });
    expect(await kickOffCopies.pair(q.item)).toMatchObject({ kept: false, protection: { how: 'good', by: 'Bo' } });
    const seen = await kickOffCopies.pair(put.item);
    const out = await kickOffHq.setEnabled(put.item, false, 'Cy', seen.hash, seen.revision);
    await kickOffHq.setEnabled(put.item, true, 'Cy', seen.hash, out.revision);
    expect((await kickOffCopies.pair(put.item)).protection).toEqual({ how: 'person', by: 'Cy' });
  });

  it('a round and somebody who keeps a copy never wait for each other', async () => {
    const q = await make();
    await round();
    await status(q.id, 'archived');
    const { hash } = await kickOffCopies.pair(q.item);
    let go!: () => void; const free = new Promise<void>((r) => { go = r; }); let has!: () => void; const held = new Promise<void>((r) => { has = r; });
    const publisher = db.sql.begin(async (tx) => { await tx`SELECT pg_advisory_xact_lock(hashtext('zone_match:publish'))`; has(); await free; });
    await held;
    // Both stand behind a publisher, the person first.
    const keeping = kickOffCopies.keep(q.item, { hash, keep: true }, 'Ada');
    await new Promise((r) => setTimeout(r, 150));
    const under = round();
    await new Promise((r) => setTimeout(r, 300)); go(); await publisher;
    expect((await keeping).kept).toBe(true);
    expect((await under).off).toEqual([]);
    expect(await on(q.item)).toEqual([true]);
    // And without anybody to line them up: one of the two comes first, and the other goes by that.
    for (let i = 0; i < 12; i += 1) {
      const x = await make(); await round(); await status(x.id, 'archived');
      const seen = await kickOffCopies.pair(x.item);
      const [kept, did] = await Promise.all([kickOffCopies.keep(x.item, { hash: seen.hash, keep: true }, 'Ada').then(() => 'kept', (e: Error) => e.message), round()]);
      if (did.off.includes(x.item)) expect(kept).toBe('This copy is out of Kick Off already. Load it again.'); else expect(kept).toBe('kept');
    }
  });

  it('keeps the very version that was on the screen, and judges a rewritten one anew', async () => {
    const [kept, taken, moved] = [await make(), await make(), await make()];
    await round();
    for (const q of [kept, taken, moved]) await status(q.id, 'archived');
    await set('copies.mode', 'dry'); await round();
    const see = (q: { item: string }) => kickOffCopies.pair(q.item);
    const seen = await see(kept);
    expect(seen).toMatchObject({ enabled: true, kept: false, bank: { status: 'archived' }, copy: { prompt: L(kept.en), value: null } });
    expect([seen.bank!.options.map((o) => o.right), seen.copy.options.map((o) => o.right)]).toEqual([[false, true, false, false], [false, true, false, false]]);
    await kickOffCopies.keep(kept.item, { hash: seen.hash, keep: true }, 'Ada');
    expect([await foundOf(kept.item), (await see(kept)).kept]).toEqual([expect.objectContaining({ kept: true }), true]);
    // Taken back, it is as if nothing had been said.
    await kickOffCopies.keep(taken.item, { hash: (await see(taken)).hash, keep: true }, 'Ada');
    await kickOffCopies.keep(taken.item, { hash: (await see(taken)).hash, keep: false }, 'Ada');
    // Somebody rewrote it between the look and the press: nothing is kept.
    const before = await see(moved);
    await db.sql`UPDATE room_pool SET payload = jsonb_set(payload, '{prompt,es}', '"otro"') WHERE item_id = ${moved.item}`;
    await expect(kickOffCopies.keep(moved.item, { hash: before.hash, keep: true }, 'Ada')).rejects.toThrow('changed since you opened it');
    await set('copies.mode', 'on');
    expect((await round()).off.sort()).toEqual([taken.item, moved.item].sort());
    await expect(kickOffCopies.keep(taken.item, { hash: (await see(taken)).hash, keep: true }, 'Ada')).rejects.toThrow('out of Kick Off already');
    // Any other text of it, a translation too, is not what was kept.
    await db.sql`UPDATE room_pool SET payload = jsonb_set(payload, '{prompt,es}', '"otro"') WHERE item_id = ${kept.item}`;
    expect((await see(kept)).kept).toBe(false);
    expect((await round()).off).toEqual([kept.item]);
    await expect(kickOffCopies.pair('nope')).rejects.toThrow('no longer there');
  });

  it('puts back only what the person saw: the version from the screen, at the change that took it out', async () => {
    const [q, rewritten, touched] = [await make(), await make(), await make()];
    const out = async (item: string) => { const s = await kickOffCopies.pair(item); return { hash: s.hash, revision: (await kickOffHq.setEnabled(item, false, 'Ada', s.hash, s.revision)).revision }; };
    const back = (item: string, s: { hash: string; revision: string }) => kickOffHq.setEnabled(item, true, 'Ada', s.hash, s.revision);
    const [a, b, c] = [await out(q.item), await out(rewritten.item), await out(touched.item)];
    await db.sql`UPDATE room_pool SET payload = jsonb_set(payload, '{correctIndex}', '0') WHERE item_id = ${rewritten.item}`;
    await db.sql`UPDATE room_pool SET updated_at = updated_at + interval '1 second' WHERE item_id = ${touched.item}`;
    await back(q.item, a);
    await expect(back(rewritten.item, b)).rejects.toThrow('changed since you opened it');
    await expect(back(touched.item, c)).rejects.toThrow('Someone changed this question');
    // Two people open the same one: the second takes nothing out, and is told so.
    const both = await kickOffCopies.pair(q.item);
    expect(await kickOffHq.setEnabled(q.item, false, 'Ada', both.hash, both.revision)).toMatchObject({ changed: true });
    expect(await kickOffHq.setEnabled(q.item, false, 'Bo', both.hash, both.revision)).toMatchObject({ changed: false, enabled: false });
    const now = await kickOffCopies.pair(q.item);
    await kickOffHq.setEnabled(q.item, true, 'Ada', now.hash, now.revision);
    expect(await on(q.item, rewritten.item, touched.item)).toEqual([true, false, false]);
  });

  it('decides by how both are once it has the lock, and waits for nobody who holds a question', async () => {
    const [back, busy] = [await make(), await make()];
    await round();
    await status(back.id, 'archived'); await status(busy.id, 'archived');
    let go!: () => void; const free = new Promise<void>((r) => { go = r; }); let has!: () => void; const held = new Promise<void>((r) => { has = r; });
    const publisher = db.sql.begin(async (tx) => { await tx`SELECT pg_advisory_xact_lock(hashtext('zone_match:publish'))`; has(); await free; await tx`UPDATE questions SET status = 'published' WHERE id = ${back.id}::uuid`; });
    await held;
    let done!: () => void; const end = new Promise<void>((r) => { done = r; }); let inHand!: () => void; const holding = new Promise<void>((r) => { inHand = r; });
    // A script from before the lock: it holds a question, and wants the publish lock next.
    const script = db.sql.begin(async (tx) => { await tx`UPDATE questions SET difficulty = 'hard' WHERE id = ${busy.id}::uuid`; inHand(); await end; await tx`SELECT pg_advisory_xact_lock(hashtext('zone_match:publish'))`; });
    await holding;
    const under = round(); await new Promise((r) => setTimeout(r, 300)); go(); await publisher;
    expect((await under).off).toEqual([]);
    done(); await script;
    expect((await round()).off).toEqual([busy.item]);
    expect(await on(back.item, busy.item)).toEqual([true, false]);
  });

  it('looks at what moved since its last mark, and at all of them once a night, a page at a time', async () => {
    const qs = [await make(), await make(), await make()];
    await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) VALUES ('zone_match', 'zs-0000000000000000', 'easy', 'alone', ${db.sql.json({ id: 'zs-0000000000000000', prompt: L('How many?'), value: 3, source: 'invented' })}, ARRAY['stat'])`;
    expect((await round()).looked).toBe(3);
    expect(await db.sql`SELECT item_id FROM harness.kick_off_copies WHERE question_id IS NULL`).toEqual([{ item_id: 'zs-0000000000000000' }]);
    await markNow();
    expect((await round()).looked).toBe(0);
    // Each of these alone brings its copy up: the question, its answers, the copy itself, a new copy, a deletion.
    await markNow(); await db.sql`UPDATE questions SET explanation = '{"en": "x"}' WHERE id = ${qs[0]!.id}::uuid`; expect((await round()).looked).toBe(1);
    await markNow(); await right(qs[1]!.id, 1); expect((await round()).looked).toBe(1);
    await markNow(); await db.sql`UPDATE room_pool SET payload = jsonb_set(payload, '{prompt,es}', '"otro"'), updated_at = clock_timestamp() WHERE item_id = ${qs[2]!.item}`; expect((await round()).looked).toBe(1);
    expect((await foundOf(qs[2]!.item))!.languages).toEqual(['es']);
    const added = await make(); await markNow(); expect((await round()).looked).toBe(0);
    await db.sql`UPDATE content_changes SET at = clock_timestamp() WHERE item_id = ${added.item}`; expect((await round()).looked).toBeGreaterThan(0);
    expect(await foundOf(added.item)).toMatchObject({ found: null });
    // Written with an old time (a transaction that took an hour): only the night's walk finds it, once.
    await markNow();
    await db.sql`ALTER TABLE questions DISABLE TRIGGER USER`;
    await db.sql`UPDATE questions SET status = 'archived', updated_at = now() - interval '1 hour' WHERE id = ${qs[0]!.id}::uuid`;
    await db.sql`ALTER TABLE questions ENABLE TRIGGER USER`;
    expect((await round()).looked).toBe(0);
    await db.sql`UPDATE harness.policies SET value = jsonb_set(value, '{walk,night}', '"2027-03-01"') WHERE key = 'copies.state'`;
    await markNow(); expect((await round(new Date('2027-03-02T15:00:00Z'))).looked).toBe(0);
    const night = NIGHT;
    await markNow(); expect((await round(night)).off).toEqual([qs[0]!.item]);
    expect((await state())!.walk).toMatchObject({ night: '2027-03-02', done: true });
    await markNow(); expect((await round(night)).looked).toBe(0);
  });

  it('goes on where the last page ended; a round is one server’s to the end, and the others do not begin another beside it', async () => {
    await db.sql`
      INSERT INTO questions (id, category_id, type, difficulty, status, prompt) SELECT gen_random_uuid(), ${CAT}::uuid, 'mcq_single', 'easy', 'published', jsonb_build_object('en', 'Which moon club won heat ' || i || '?') FROM generate_series(1, 450) i`;
    await db.sql`INSERT INTO question_payloads (question_id, payload) SELECT id, ${db.sql.json({ type: 'mcq_single', options: answers() })} FROM questions WHERE category_id = ${CAT}::uuid`;
    await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) SELECT 'zone_match', ${kickOffPoolId(db.sql`q.id`)}, 'easy', q.id::text, jsonb_build_object('prompt', q.prompt, 'options', ${db.sql.json(OPTIONS.map(L))}::jsonb, 'correctIndex', 1, 'category', jsonb_build_object('id', ${CAT}::text)), ARRAY['mcq'] FROM questions q WHERE q.category_id = ${CAT}::uuid`;
    const seen = async () => (await db.sql`SELECT count(*)::int AS n FROM harness.kick_off_copies WHERE seen_at IS NOT NULL`)[0]!.n;
    expect(await round(undefined, 1)).toMatchObject({ looked: 200 });
    expect([await seen(), (await state())!.walk!.done]).toEqual([200, false]);
    let has!: () => void; const held = new Promise<void>((r) => { has = r; }); let go!: () => void; const free = new Promise<void>((r) => { go = r; });
    const other = db.sql.begin(async (tx) => { await tx`SELECT pg_advisory_xact_lock(hashtext('kick_off.copies'))`; has(); await free; });
    await held; expect((await round()).looked).toBe(0); go(); await other;
    // Said as long as the walk goes on, and what was not looked at is not called the same.
    const told = await kickOffCopies.status(copiesQuerySchema.parse({}));
    expect([told.counting, told.says]).toEqual([true, 'Still counting: 200 of 450 copies looked at']);
    expect(told.counts).toEqual([{ found: 'not looked at yet', kept: false, ask: false, n: 250 }, { found: 'same', kept: false, ask: false, n: 200 }]);
    // Three servers come by, one page each at a time: all of it is one server's.
    await markNow(); await db.sql`UPDATE harness.policies SET value = value - 'turn' WHERE key = 'copies.state'`;
    const looked = (await Promise.all([1, 2, 3].map(() => kickOffCopies.runDue(undefined, 2)))).map((d) => d.looked);
    expect(looked.filter((l) => l > 0)).toEqual([200]);
    expect((await state())!.walk!.done).toBe(false);
    // The next one a minute later finds it done already; one whose server went away is taken over.
    expect((await kickOffCopies.runDue()).looked).toBe(0);
    await markNow();
    await db.sql`UPDATE harness.policies SET value = jsonb_set(value, '{turn,at}', to_jsonb((clock_timestamp() - interval '151 seconds')::text)) WHERE key = 'copies.state'`;
    expect((await kickOffCopies.runDue()).looked).toBe(50);
    expect([await seen(), (await state())!.walk!.done]).toEqual([450, true]);
    expect(await kickOffCopies.status(copiesQuerySchema.parse({}))).toMatchObject({ counting: false, says: 'All 450 copies looked at' });
  });

  it('stops at the limit, says so, and does nothing more until a person switches it on again', async () => {
    await set('copies.most', 3);
    const qs = await Promise.all(Array.from({ length: 5 }, () => make()));
    await round();
    for (const q of qs.slice(0, 2)) await status(q.id, 'archived');
    expect(await round()).toMatchObject({ stopped: false });
    expect(await kickOffCopies.alarm()).toBeNull();
    for (const q of qs) await status(q.id, 'archived');
    const did = await round();
    expect([did.off.length, did.stopped, await mode()]).toEqual([1, true, 'off']);
    expect((await on(...qs.map((q) => q.item))).filter(Boolean)).toHaveLength(2);
    expect(await kickOffCopies.alarm()).toMatch(/3 were found together, 1 of them went off, and nothing more goes off by itself/);
    const before = await pool();
    await round();
    expect(await pool()).toBe(before);
    // Neither a dry run nor switching it on again makes room for more: it stops again at once.
    await set('copies.mode', 'dry'); await round();
    await set('copies.mode', 'on');
    expect(await round()).toMatchObject({ off: [], stopped: true });
    expect([await mode(), await kickOffCopies.alarm()]).toEqual(['off', expect.stringContaining('0 of them went off')]);
    // Nor does emptying the time it counts from.
    await set('copies.count_from', ''); await set('copies.mode', 'on');
    expect(await round()).toMatchObject({ off: [], stopped: true });
    // Nor a time before they went off.
    await set('copies.count_from', new Date(Date.now() - 3_600_000).toISOString()); await set('copies.mode', 'on');
    expect(await round()).toMatchObject({ off: [], stopped: true });
    // A time a person sets does; one that is still to come not, for what goes off after it was set.
    expect(EDITABLE_POLICIES['copies.count_from'].safeParse('tomorrow').success).toBe(false);
    await set('copies.count_from', '2099-01-01T00:00:00Z');
    await set('copies.mode', 'on');
    expect((await round()).off).toHaveLength(2);
    const two = [await make(), await make()];
    await round(); for (const q of two) await status(q.id, 'archived');
    const again = await round();
    expect([again.off.length, again.stopped]).toEqual([1, true]);
    // A day later there is room again, by itself.
    await db.sql`UPDATE content_changes SET at = at - interval '25 hours' WHERE actor = ${COPIES_ACTOR}`;
    await set('copies.count_from', ''); await set('copies.mode', 'on');
    expect((await round()).off).toHaveLength(1);
    expect([await kickOffCopies.alarm(), await mode()]).toEqual([null, 'on']);
    // Off by hand is no alarm.
    await set('copies.mode', 'off');
    expect(await kickOffCopies.alarm()).toBeNull();
  });

  it('writes nothing while it is off, and only its own list on a dry run', async () => {
    const [gone, texts, same] = [await make(), await make({ copy: { prompt: { ...L('?'), en: 'Other English?' } } }), await make()];
    await status(gone.id, 'archived');
    const before = await pool();
    await set('copies.mode', 'off');
    expect(await round()).toEqual({ looked: 0, off: [], stopped: false });
    expect([await db.sql`SELECT 1 FROM harness.kick_off_copies`, await state()]).toEqual([[], undefined]);
    // The way it is after the migration.
    await db.sql`DELETE FROM harness.policies WHERE key = 'copies.mode'`;
    expect((await round()).looked).toBe(0);
    await set('copies.mode', 'dry');
    expect(await round()).toEqual({ looked: 3, off: [], stopped: false });
    expect(await pool()).toBe(before);
    expect(await db.sql`SELECT 1 FROM harness.events WHERE type = 'content_check'`).toHaveLength(0);
    const all = await kickOffCopies.status(copiesQuerySchema.parse({ found: 'texts' }));
    expect(all).toMatchObject({ mode: 'dry', off24: 0, stopped: null, counting: false, counts: [{ found: 'off', n: 1 }, { found: 'same', n: 1 }, { found: 'texts', n: 1 }], next: null });
    expect(all.copies).toHaveLength(1);
    expect(all.copies[0]).toMatchObject({ id: texts.item, questionId: texts.id, question: 'Other English?' });
    expect(all.copies[0]!.texts.find((t) => t.language === 'en')).toEqual({ language: 'en', bank: texts.en, copy: 'Other English?' });
    expect((await kickOffCopies.status(copiesQuerySchema.parse({ found: 'off', limit: '1' }))).next).toBe(gone.item);
    // Switched on, it does what the list says without waiting for the night.
    await markNow(); await set('copies.mode', 'on');
    expect((await round()).off).toEqual([gone.item]);
    expect(await on(gone.item, texts.item, same.item)).toEqual([false, true, true]);
  });
});
