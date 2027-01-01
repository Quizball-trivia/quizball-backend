import { createHash, randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

/**
 * The daily check of Kick Off's questions on real Postgres: a round is ordered, answered through the database function
 * the worker calls, settled, and written to the change log. Invented questions only.
 *   CONTENT_CARE_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_care
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
const url = process.env.CONTENT_CARE_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');
// Some modules build SQL pieces when they are imported (the Auction repo, through the runway): the client comes first.
// Without a URL the suite is skipped; postgres.js connects only on first use, so a placeholder lets the imports load.
db.sql = postgres(url ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 4, onnotice: () => undefined });
const { contentCare } = await import('../../src/modules/harness/harness.content-care.js');
const { kickOffHq } = await import('../../src/modules/room/games/zone-match/zone-match.hq.js');
const { contentWriter } = await import('../../src/modules/harness/harness.content-writer.js');
const { rankedRunway } = await import('../../src/modules/harness/harness.ranked-runway.js');
const { contentHash, englishHash, heldElsewhere, inKickOffPool } = await import('../../src/modules/room/content-checks.js');
const { wlSourcesTakenElsewhere, wlInsertTournamentSlots } = await import('../../src/modules/weekend-league/wl-seeder.js');

const LANGS = ['en', 'ka', 'es', 'tr', 'ru', 'pt', 'de', 'fr', 'el', 'it', 'id', 'ar'];
const OWN: Record<string, string> = { ka: 'მთვარე', ru: 'Луна', el: 'Φεγγάρι', ar: 'القمر' };
const L = (en: string) => Object.fromEntries(LANGS.map((l) => [l, OWN[l] ? `${OWN[l]} “${en}”` : en]));
const CAT = '77777777-7777-4777-8777-777777777777';
const category = { id: CAT, name: L('Moon League'), imageUrl: null, icon: null };
const OPTIONS = ['Crater City', 'Dust United', 'Orbit Town', 'Rover FC'];
type Q = { id: string; question?: string; options?: Record<string, string>; numberQuestion?: string };
type Say = (checker: string, q: Q) => { verdict?: string; wrong?: boolean; how?: string; skip?: boolean; translations?: Array<{ lang: string; problem: string }> } | undefined;

describe.skipIf(!url)('the daily check of questions on real Postgres', () => {
  afterAll(async () => { await db.sql?.end(); });
  beforeEach(async () => {
    await db.sql`DELETE FROM harness.content_rounds`; await db.sql`DELETE FROM content_checks`; await db.sql`DELETE FROM content_quality`; await db.sql`DELETE FROM room_pool WHERE game = 'zone_match'`;
    await db.sql`DELETE FROM content_changes`; await db.sql`DELETE FROM content_pending`; await db.sql`DELETE FROM questions WHERE category_id = ${CAT}::uuid`;
    await db.sql`DELETE FROM harness.jobs WHERE kind = 'content_write'`; await db.sql`DELETE FROM harness.content_write_requests`;
    await db.sql`UPDATE harness.policies SET value = 'false'::jsonb WHERE key = 'content_write.zone_match.on'`;
    await db.sql`UPDATE harness.settings SET paused = false`;
    for (let n = 0; n < 12; n += 1) {
      const payload = { id: `live-${n}`, category, prompt: L(`Which moon club won invented cup number ${n} of ${'abcdefghijkl'[n].repeat(5)}?`), options: OPTIONS.map(L), correctIndex: n % 4 };
      await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) VALUES ('zone_match', ${`live-${n}`}, 'easy', ${`fp-${n}`}, ${db.sql.json(payload)}, ARRAY['mcq'])`;
    }
    await contentCare.switchOn(true, 'a test');
  });

  const poolId = (id: string) => `zq-${createHash('sha256').update(id).digest('hex').slice(0, 16)}`;
  /** What the quality judge said of a bank question worded so. */
  const judgeIt = (id: string, prompt: string, { verdict = 'good', right = 2 } = {}) => db.sql`
    INSERT INTO content_quality (game, item_id, text_hash, verdict, models) VALUES ('zone_match', ${poolId(id)}, ${englishHash({ prompt: L(prompt), options: OPTIONS.map(L), correctIndex: right })}, ${verdict}, ARRAY['a', 'b'])
    ON CONFLICT (game, item_id) DO UPDATE SET text_hash = EXCLUDED.text_hash, verdict = EXCLUDED.verdict`;
  const revOf = async (id: string) => (await db.sql<Array<{ r: string }>>`SELECT (extract(epoch FROM updated_at) * 1000000)::bigint::text AS r FROM room_pool WHERE item_id = ${id}`)[0]!.r;
  let model = (checker: string) => (checker === 'codex' ? 'gpt-6.3-astra' : 'claude-opus-5-5');
  /** Both agents answer through the function the worker calls. `say` may object; otherwise they know the right answer. */
  async function answer(say: Say = () => undefined) {
    const jobs = await db.sql<Array<{ id: string; input: { checker: string; questions: Q[] } }>>`
      UPDATE harness.jobs SET status = 'running', lease_owner = 't', lease_token = gen_random_uuid(), lease_until = now() + interval '5 min', started_at = clock_timestamp() WHERE kind = 'content_check' AND status = 'queued' RETURNING id, input`;
    const [{ asked }] = await db.sql<Array<{ asked: Array<{ id: string; order: number[] | null; correctIndex: number; value?: number | null }> }>>`SELECT asked FROM harness.content_rounds WHERE status = 'checking'`;
    for (const job of jobs) {
      const items = job.input.questions.flatMap((q) => {
        const a = asked.find((x) => x.id === q.id)!;
        const said = say(job.input.checker, q);
        if (said?.skip) return [];
        const right = a.order ? a.order.indexOf(a.correctIndex) : -1;
        const value = typeof a.value === 'number' ? a.value + (said?.wrong ? 1 : 0) : null;
        return [{ id: q.id, answer: right < 0 ? null : 'ABCD'[said?.wrong ? (right + 1) % 4 : right], value, verdict: said?.verdict ?? 'ok', how: said?.how ?? 'web', note: said ? 'an objection' : null, url: 'https://stats.moonleague.org/proof', translations: said?.translations ?? [] }];
      });
      // As the worker does: the run that answered records its model, and the answer names that model.
      const [run] = await db.sql<Array<{ id: string }>>`INSERT INTO harness.runs (job_id, agent_slug, provider, model, prompt_version, worker, status, started_at) SELECT id, agent_slug, 'test', ${model(job.input.checker)}, 't', 't', 'succeeded', clock_timestamp() FROM harness.jobs WHERE id = ${job.id}::uuid RETURNING id`;
      const [{ ok }] = await db.sql<Array<{ ok: boolean }>>`SELECT harness.content_check_done(${job.id}::uuid, (SELECT lease_token FROM harness.jobs WHERE id = ${job.id}::uuid), ${run!.id}::uuid, ${db.sql.json(items)}) AS ok`;
      expect(ok).toBe(true);
      await db.sql`UPDATE harness.jobs SET status = 'done', finished_at = now(), lease_owner = NULL, lease_token = NULL, lease_until = NULL WHERE id = ${job.id}::uuid`;
    }
    return jobs;
  }
  const last = async () => (await db.sql<Array<{ status: string; result: Record<string, number>; error: string | null }>>`SELECT status, result, error FROM harness.content_rounds WHERE status <> 'checking' ORDER BY number DESC LIMIT 1`)[0];
  const isOn = async (id: string) => (await db.sql<Array<{ enabled: boolean }>>`SELECT enabled FROM room_pool WHERE item_id = ${id}`)[0]?.enabled;

  it('asks both checkers the same questions without our answer, one round at a time', async () => {
    await Promise.all([contentCare.runDue(), contentCare.runDue()]);
    const jobs = await db.sql<Array<{ agent_slug: string; input: { questions: Q[] } }>>`SELECT agent_slug, input FROM harness.jobs WHERE kind = 'content_check' AND status = 'queued' ORDER BY agent_slug`;
    expect(jobs.map((j) => j.agent_slug)).toEqual(['answer-checker-claude', 'answer-checker-codex']);
    expect(jobs[0].input.questions).toEqual(jobs[1].input.questions);
    expect(JSON.stringify(jobs[0].input)).not.toMatch(/correctIndex|"order"/);
  });

  it('confirms what both agree with, switches off what both turn down, and asks again about a single doubt', async () => {
    await contentCare.runDue();
    await answer((checker, q) => (q.id === 'live-1' ? { wrong: true } : q.id === 'live-2' && checker === 'codex' ? { verdict: 'stale' } : undefined));
    await contentCare.runDue();
    expect(await last()).toMatchObject({ status: 'done', result: { confirmed: 10, switchedOff: 1, secondLook: 1 } });
    expect([await isOn('live-1'), await isOn('live-2')]).toEqual([false, true]);
    const { changes } = await contentCare.status();
    expect(changes[0]).toMatchObject({ id: 'live-1', action: 'switched_off', actor: 'daily check' });
    expect(changes[0].reason).toContain('gave another answer');
    // Each record names its round: a later pair counts only from one round (content-checks.ts loadable).
    const runs = await db.sql<Array<{ review_run: string }>>`SELECT DISTINCT review_run FROM content_checks WHERE checker IN ('codex', 'claude')`;
    expect(runs).toHaveLength(1);
    expect(runs[0]!.review_run).toMatch(/^[0-9]{8}T[0-9]{6}Z-d[0-9a-f]{32}$/);

    // The doubted one is asked first in the next round. The other checker objecting this time is not both at once:
    // it stays on; both objecting together switches it off.
    const [{ asked }] = await db.sql<Array<{ asked: Array<{ id: string }> }>>`SELECT asked FROM harness.content_rounds WHERE status = 'checking'`;
    expect(asked[0].id).toBe('live-2');
    await answer((checker, q) => (q.id === 'live-2' && checker === 'claude' ? { verdict: 'ambiguous' } : undefined));
    await contentCare.runDue();
    expect(await isOn('live-2')).toBe(true);
    await answer((_checker, q) => (q.id === 'live-2' ? { verdict: 'ambiguous' } : undefined));
    await contentCare.runDue();
    expect(await isOn('live-2')).toBe(false);
  });

  it('keeps a wrong translation on record, leaves it on while only one checker objects (also in turns), and switches it off when both do at once', async () => {
    const fault = (who: string): Say => (checker, q) => (q.id === 'live-3' && checker === who ? { translations: [{ lang: 'tr', problem: 'asks about another cup' }] } : undefined);
    await contentCare.runDue();
    await answer(fault('claude'));
    await contentCare.runDue();
    expect((await last()).result).toMatchObject({ confirmed: 11, secondLook: 1 });
    expect(await db.sql`SELECT verdict, note FROM content_checks WHERE item_id = 'live-3' AND checker = 'claude'`).toMatchObject([{ verdict: 'translation', note: 'tr: asks about another cup' }]);
    await answer(fault('claude'));
    await contentCare.runDue();
    expect(await isOn('live-3')).toBe(true);
    await answer(fault('codex'));
    await contentCare.runDue();
    expect(await isOn('live-3')).toBe(true);
    const both: Say = (_checker, q) => (q.id === 'live-3' ? { translations: [{ lang: 'tr', problem: 'asks about another cup' }] } : undefined);
    await answer(both);
    await contentCare.runDue();
    expect(await isOn('live-3')).toBe(false);
  });

  it('asks a few copies a day before others because they read differently from their question, and says of the checkers nothing by them', async () => {
    const policy = (key: string, value: unknown) => db.sql`UPDATE harness.policies SET value = ${db.sql.json(value as never)} WHERE key = ${key}`;
    await contentCare.runDue();
    await answer(() => undefined);
    await contentCare.runDue();
    await answer(() => undefined);
    const hashes = new Map((await db.sql<Array<{ item_id: string; payload: Record<string, unknown> }>>`SELECT item_id, payload FROM room_pool WHERE game = 'zone_match' AND enabled`).map((r) => [r.item_id, contentHash(r.payload)]));
    const list = ['live-7', 'live-8', 'live-9', 'live-10', 'live-11'];
    for (const [i, id] of list.entries()) await db.sql`INSERT INTO harness.kick_off_copies (item_id, question_id, of_bank, ask, found, says, languages, content_hash, found_at) VALUES (${id}, gen_random_uuid(), true, ${i === 1}, ${i === 4 ? 'wording' : i === 1 ? 'answer' : 'texts'}, 'x', ${i === 4 ? [] : i === 2 ? ['en'] : ['ka']}::text[], ${hashes.get(id)!}, clock_timestamp())`;
    type AskedRow = { id: string; listed?: boolean };
    const asked = async () => (await db.sql<Array<{ asked: AskedRow[] }>>`SELECT asked FROM harness.content_rounds ORDER BY number DESC LIMIT 1`)[0]!.asked.filter((a) => a.listed).map((a) => a.id);
    try {
      // Off, or only looking: nobody is asked before others.
      await policy('copies.checks_per_day', 4);
      await contentCare.runDue();
      expect(await asked()).toEqual([]);
      await answer(() => undefined);
      await db.sql`UPDATE harness.kick_off_copies SET found_at = clock_timestamp() + CASE item_id WHEN 'live-10' THEN 1 WHEN 'live-11' THEN 2 WHEN 'live-9' THEN 3 WHEN 'live-8' THEN 4 ELSE 0 END * interval '1 millisecond'`;
      await policy('copies.mode', 'on');
      await contentCare.runDue();
      // The one whose right answer reads differently first, then the English one, though they were found last, and no more than four that day.
      const four = ['live-7', 'live-8', 'live-9', 'live-11'];
      expect((await asked()).sort()).toEqual([...four].sort());
      // All four found wrong by one checker: of twelve that would look like a broken checker, had they been drawn.
      const before = await db.sql`SELECT item_id, payload FROM room_pool WHERE item_id = ANY(${list}::text[]) ORDER BY 1`;
      await answer((checker, q) => (four.includes(q.id) && checker === 'codex' ? { translations: [{ lang: 'tr', problem: 'asks about another cup' }] } : undefined));
      // The last one still waits, but not today.
      await db.sql`UPDATE harness.kick_off_copies SET found_at = clock_timestamp() WHERE item_id = 'live-10'`;
      await contentCare.runDue();
      expect((await last())!.status).toBe('done');
      expect(await asked()).toEqual([]);
      expect(await db.sql`SELECT item_id, payload FROM room_pool WHERE item_id = ANY(${list}::text[]) ORDER BY 1`).toEqual(before);
      // The next day the last one has its turn; the four that were read do not come up again for this.
      await db.sql`UPDATE harness.content_rounds SET created_at = created_at - interval '1 day'`;
      await answer(() => undefined);
      await db.sql`UPDATE harness.kick_off_copies SET found_at = CASE item_id WHEN 'live-10' THEN clock_timestamp() ELSE found_at - interval '2 days' END`;
      await contentCare.runDue();
      expect(await asked()).toEqual(['live-10']);
    } finally {
      await policy('copies.mode', 'off');
      await db.sql`DELETE FROM harness.kick_off_copies`;
    }
  });

  it('checks a number question blind: added only when both checkers find our number themselves', async () => {
    const r = await rankedRunway.ask({ categoryId: CAT, kind: 'stat', wanted: 2 }, 'a test');
    await db.sql`SELECT harness.content_write_take('stat', 'facts writer')`;
    const n = (en: string, value: number) => ({ difficulty: 'hard', prompt: L(en), unit: L('goals'), value, precision: 0, kind: 'season_goals', source: 'invented match data' });
    await db.sql`SELECT harness.content_write_submit(${r.id}, (SELECT claim FROM harness.content_write_requests WHERE id = ${r.id}::uuid), 'facts writer', ${db.sql.json([n('How many goals did Crater City score in the invented 1912 season?', 41), n('How many goals did Dust United score in the invented 1912 season?', 37)] as never)})`;
    await contentCare.runDue();
    const jobs = await db.sql<Array<{ input: { questions: Array<Record<string, unknown>> } }>>`SELECT input FROM harness.jobs WHERE kind = 'content_check' AND status = 'queued'`;
    const numbers = jobs.flatMap((j) => j.input.questions.filter((q) => q.numberQuestion));
    expect(numbers.length).toBeGreaterThan(0);
    expect(JSON.stringify(numbers)).not.toMatch(/41|37|weSay|value/);
    const [{ id: off }] = await db.sql<Array<{ id: string }>>`SELECT item_id AS id FROM harness.content_write_items WHERE payload->>'value' = '37'`;
    await answer((checker, q) => (q.id === off && checker === 'codex' ? { wrong: true } : undefined));
    await contentCare.runDue();
    expect((await db.sql<Array<{ v: string; status: string }>>`SELECT payload->>'value' AS v, status FROM harness.content_write_items ORDER BY 1`).map((x) => `${x.v} ${x.status}`)).toEqual(['37 turned_down', '41 added']);
    expect((await db.sql<Array<{ note: string }>>`SELECT note FROM harness.content_write_items WHERE payload->>'value' = '37'`)[0]!.note).toContain('Their number: 38');
  });

  it('adds a new bank question both agree with, never one they do not, and never asks about that one again', async () => {
    await db.sql`INSERT INTO categories (id, slug, name, is_active) VALUES (${CAT}::uuid, 'moon-league-test', ${db.sql.json(L('Moon League'))}, true) ON CONFLICT DO NOTHING`;
    const idWhere = (practice: boolean) => { for (;;) { const id = randomUUID(); if (/^[0-3]/.test(createHash('md5').update(id).digest('hex')) === practice) return id; } };
    const add = async (id: string, prompt: string, over: object = {}) => {
      await db.sql`INSERT INTO questions (id, category_id, type, difficulty, status, prompt) VALUES (${id}::uuid, ${CAT}::uuid, 'mcq_single', 'easy', 'published', ${db.sql.json(L(prompt))})`;
      await db.sql`INSERT INTO question_payloads (question_id, payload) VALUES (${id}::uuid, ${db.sql.json({ type: 'mcq_single', options: OPTIONS.map((en, i) => ({ id: String(i), text: L(en), is_correct: i === 2 })), ...over })})`;
      await judgeIt(id, prompt);
    };
    await add(idWhere(false), 'Who lifted the zephyr trophy after beating Nova Rangers?');
    await add(idWhere(false), 'Which keeper saved three quasar penalties on Titan?');
    // Never asked: one the practice games show with its answer, and one that needs its picture.
    await add(idWhere(true), 'Which striker broke the gravity record in the Saturn derby?');
    await add(idWhere(false), 'Which captain wore a helmet at the Pluto opening ceremony?', { image: { url: 'https://example.org/a.png' } });
    await contentCare.runDue();
    await answer((_c, q) => (q.question?.includes('quasar') ? { verdict: 'weak' } : undefined));
    await contentCare.runDue();
    expect((await last()).result).toMatchObject({ confirmed: 12, added: 1, turnedDown: 1 });
    const [row] = await db.sql<Array<{ payload: { prompt: { en: string }; correctIndex: number }; enabled: boolean }>>`SELECT payload, enabled FROM room_pool WHERE item_id LIKE 'zq-%'`;
    expect(row).toMatchObject({ enabled: true, payload: { correctIndex: 2 } });
    expect(row.payload.prompt.en).toContain('zephyr');
    const [{ asked }] = await db.sql<Array<{ asked: Array<{ candidate?: unknown }> }>>`SELECT asked FROM harness.content_rounds WHERE status = 'checking'`;
    expect(asked.some((a) => a.candidate)).toBe(false);
  });

  it('asks only about bank questions the quality judge called good as they read now, or made under the editors\' rules', async () => {
    await db.sql`INSERT INTO categories (id, slug, name, is_active) VALUES (${CAT}::uuid, 'moon-league-test', ${db.sql.json(L('Moon League'))}, true) ON CONFLICT DO NOTHING`;
    const add = async (prompt: string) => {
      let id = randomUUID();
      while (/^[0-3]/.test(createHash('md5').update(id).digest('hex'))) id = randomUUID();
      await db.sql`INSERT INTO questions (id, category_id, type, difficulty, status, prompt) VALUES (${id}::uuid, ${CAT}::uuid, 'mcq_single', 'easy', 'published', ${db.sql.json(L(prompt))})`;
      await db.sql`INSERT INTO question_payloads (question_id, payload) VALUES (${id}::uuid, ${db.sql.json({ type: 'mcq_single', options: OPTIONS.map((en, i) => ({ id: String(i), text: L(en), is_correct: i === 2 })) })})`;
      return id;
    };
    const asked = async () => (await db.sql<Array<{ asked: Array<{ candidate?: { payload: { prompt: { en: string } } } }> }>>`SELECT asked FROM harness.content_rounds ORDER BY number DESC LIMIT 1`)[0]!.asked.flatMap((a) => (a.candidate ? [a.candidate.payload.prompt.en] : []));
    await add('Which nobody-judged club won the invented Ring Cup?');
    await judgeIt(await add('Which dull club won the invented Dust Vase?'), 'Which dull club won the invented Dust Vase?', { verdict: 'medium' });
    await judgeIt(await add('Which reworded keeper saved the invented Halo Final?'), 'Which keeper saved the invented Halo Final before it was reworded?');
    await judgeIt(await add('Which spoiled winger wore the invented Comet Boots?'), 'Which spoiled winger wore the invented Comet Boots?', { verdict: 'bad' });
    await contentCare.runDue();
    expect(await asked()).toEqual([]);
    const again = async () => { await contentCare.switchOn(false, 'a test'); await contentCare.switchOn(true, 'a test'); await contentCare.runDue(); return asked(); };
    // Made for HQ under a contract with the editors' rules: its own judge has read it.
    const id = await add('Which ruled striker scored twice in the invented Corona Final?');
    await db.sql`INSERT INTO harness.contracts (mode, version, body, active) VALUES ('classic', 9901, '{"bar": 1}'::jsonb, false) ON CONFLICT DO NOTHING`;
    const [brief] = await db.sql<Array<{ id: string }>>`INSERT INTO harness.briefs (mode, contract_version, category_id, difficulty, count, reason) VALUES ('classic', 9901, ${CAT}::uuid, 'easy', 1, 'a test') RETURNING id`;
    const ruled = 'Which ruled striker scored twice in the invented Corona Final?';
    const asMade = (prompt: string) => db.sql.json({ prompt: L(prompt), options: OPTIONS.map((en, i) => ({ text: L(en), is_correct: i === 2 })) });
    await db.sql`INSERT INTO harness.items (mode, contract_version, brief_id, category_id, difficulty, stage, payload, question_id) VALUES ('classic', 9901, ${brief!.id}::uuid, ${CAT}::uuid, 'easy', 'live', ${asMade(ruled)}, ${id}::uuid)`;
    expect(await again()).toEqual([ruled]);
    // The judge read it since and did not like it, or somebody reworded it: it is not asked.
    await judgeIt(id, ruled, { verdict: 'bad' });
    expect(await again()).toEqual([]);
    await db.sql`DELETE FROM content_quality`;
    await db.sql`UPDATE harness.items SET payload = ${asMade('Which ruled striker scored once?')} WHERE contract_version = 9901`;
    expect(await again()).toEqual([]);
    await db.sql`DELETE FROM harness.items WHERE contract_version = 9901`; await db.sql`DELETE FROM harness.briefs WHERE contract_version = 9901`; await db.sql`DELETE FROM harness.contracts WHERE version = 9901`;
  });

  it('asks what the agents made first, however many categories have only questions that cannot be asked, and keeps two places for waiting ones', async () => {
    const cats = Array.from({ length: 16 }, () => randomUUID());
    try {
      await db.sql`INSERT INTO harness.contracts (mode, version, body, active) VALUES ('classic', 9902, '{"bar": 1}'::jsonb, false) ON CONFLICT DO NOTHING`;
      const word = (n: number) => 'abcdefghijklmnopqrstuvwxyz'[n]!.repeat(6);
      for (const [n, cat] of cats.entries()) {
        const its = { ...category, id: cat, name: L(`Moon ${word(n)}`) };
        await db.sql`INSERT INTO categories (id, slug, name, is_active) VALUES (${cat}::uuid, ${`moon-test-${cat}`}, ${db.sql.json(its.name)}, true)`;
        await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) VALUES ('zone_match', ${`cat-${n}`}, 'easy', ${`fc-${n}`}, ${db.sql.json({ id: `cat-${n}`, category: its, prompt: L(`Who founded the ${word(n)} harbour?`), options: OPTIONS.map(L), correctIndex: 1 })}, ARRAY['mcq'])`;
        // The first four have questions the agents made, the others one the judge likes whose answer can change.
        const prompts = n < 4 ? [`Which side took the ${word(n)} shield?`, `Whose keeper scored against ${word(n)} rovers twice?`, `Where did ${word(n)} play its opening derby?`] : [`Which side currently holds ${word(n)}?`];
        for (const prompt of prompts) {
          let id = randomUUID();
          while (/^[0-3]/.test(createHash('md5').update(id).digest('hex'))) id = randomUUID();
          await db.sql`INSERT INTO questions (id, category_id, type, difficulty, status, prompt) VALUES (${id}::uuid, ${cat}::uuid, 'mcq_single', 'easy', 'published', ${db.sql.json(L(prompt))})`;
          const options = OPTIONS.map((en, i) => ({ id: String(i), text: L(en), is_correct: i === 2 }));
          await db.sql`INSERT INTO question_payloads (question_id, payload) VALUES (${id}::uuid, ${db.sql.json({ type: 'mcq_single', options })})`;
          if (n >= 4) { await judgeIt(id, prompt); continue; }
          await db.sql`INSERT INTO harness.items (mode, contract_version, category_id, difficulty, stage, payload, question_id) VALUES ('classic', 9902, ${cat}::uuid, 'easy', 'live', ${db.sql.json({ prompt: L(prompt), options })}, ${id}::uuid)`;
        }
      }
      for (let n = 0; n < 5; n += 1) {
        const payload = { id: `wait-${n}`, category, prompt: L(`Who won the waiting cup ${word(20 + n)}?`), options: OPTIONS.map(L), correctIndex: 2 };
        await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags, enabled) VALUES ('zone_match', ${payload.id}, 'easy', ${`fw-${n}`}, ${db.sql.json(payload)}, ARRAY['mcq'], false)`;
        await db.sql`INSERT INTO content_pending (game, item_id, content_hash) VALUES ('zone_match', ${payload.id}, ${contentHash(payload)})`;
      }
      const asked = async () => {
        await contentCare.runDue();
        const [round] = await db.sql<Array<{ asked: Array<{ candidate?: { pooled?: boolean; payload: { category: { id: string } } } }> }>>`SELECT asked FROM harness.content_rounds WHERE status = 'checking'`;
        return round!.asked;
      };
      const first = await asked();
      expect(first).toHaveLength(20);
      const made = first.flatMap((a) => (a.candidate && !a.candidate.pooled ? [a.candidate.payload.category.id] : []));
      expect(made.sort()).toEqual([...cats.slice(0, 4), ...cats.slice(0, 4)].sort());
      expect(first.filter((a) => a.candidate?.pooled)).toHaveLength(2);
      // The last four the round after, and then nothing keeps the waiting ones back.
      await answer();
      const second = await asked();
      expect(second.filter((a) => a.candidate && !a.candidate.pooled)).toHaveLength(4);
      expect(second.filter((a) => a.candidate?.pooled)).toHaveLength(3);
    } finally {
      await db.sql`DELETE FROM harness.items WHERE contract_version = 9902`; await db.sql`DELETE FROM harness.contracts WHERE version = 9902`;
      await db.sql`DELETE FROM questions WHERE category_id = ANY(${cats}::uuid[])`; await db.sql`DELETE FROM categories WHERE id = ANY(${cats}::uuid[])`;
    }
  });

  it.each(['by a person, in the checkers’ window', 'on its own page', 'deleted'])('a copy whose question was taken off meanwhile (%s) does not go in, also when a load of the pool put it on the list again', async (how) => {
    const id = randomUUID();
    const copy = `zq-${createHash('sha256').update(id).digest('hex').slice(0, 16)}`;
    const payload = { id: copy, category, prompt: L('Which harbour side won the drowned cup?'), options: OPTIONS.map(L), correctIndex: 2 };
    try {
      if (how !== 'deleted') await db.sql`INSERT INTO questions (id, category_id, type, difficulty, status, prompt) VALUES (${id}::uuid, ${CAT}::uuid, 'mcq_single', 'easy', 'archived', ${db.sql.json(payload.prompt)})`;
      if (how.startsWith('by a person')) await db.sql`INSERT INTO harness.question_watch (question_id, asked_at, seen_at, off_at, off_reason, off_by) VALUES (${id}::uuid, now(), now(), now(), 'Taken out by Ada', 'Ada')`;
      await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags, enabled) VALUES ('zone_match', ${copy}, 'easy', 'f-off', ${db.sql.json(payload)}, ARRAY['mcq'], false)`;
      await db.sql`INSERT INTO content_pending (game, item_id, content_hash) VALUES ('zone_match', ${copy}, ${contentHash(payload)})`;
      await contentCare.runDue(); await answer(() => undefined); await contentCare.runDue();
      expect((await db.sql`SELECT enabled FROM room_pool WHERE item_id = ${copy}`)[0]!.enabled).toBe(false);
      expect((await db.sql<Array<{ result: { turnedDown: number } }>>`SELECT result FROM harness.content_rounds WHERE status = 'done' ORDER BY number DESC LIMIT 1`)[0]!.result).toMatchObject({ added: 0, turnedDown: 1 });
    } finally { await db.sql`DELETE FROM harness.question_watch WHERE question_id = ${id}::uuid`; }
  });

  it('one that was written for Kick Off never had a question, and goes in', async () => {
    const copy = 'zq-00000000000000aa';
    const payload = { id: copy, category, prompt: L('Which harbour side won the floating cup?'), options: OPTIONS.map(L), correctIndex: 2, source: 'Written by the moon desk' };
    await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags, enabled) VALUES ('zone_match', ${copy}, 'easy', 'f-written', ${db.sql.json(payload)}, ARRAY['mcq'], false)`;
    await db.sql`INSERT INTO content_pending (game, item_id, content_hash) VALUES ('zone_match', ${copy}, ${contentHash(payload)})`;
    await contentCare.runDue(); await answer(() => undefined); await contentCare.runDue();
    expect(await isOn(copy)).toBe(true);
  });

  it('opens a category being prepared only when it has its picture and a name in every language', async () => {
    const cat = randomUUID();
    const next = (slugs: string[]) => db.sql`INSERT INTO harness.policies (key, value) VALUES ('classic.kick_off.next', ${db.sql.json(slugs)}) ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
    const candidates = async () => {
      await contentCare.switchOn(false, 'a test'); await contentCare.switchOn(true, 'a test'); await contentCare.runDue();
      const [job] = await db.sql<Array<{ input: { questions: Array<{ category: string }> } }>>`SELECT input FROM harness.jobs WHERE kind = 'content_check' AND status = 'queued' LIMIT 1`;
      return job!.input.questions.filter((q) => q.category === 'Moon Harbours').length;
    };
    try {
      await db.sql`INSERT INTO categories (id, slug, name, is_active) VALUES (${cat}::uuid, 'moon-harbours', '{"en": "Moon Harbours"}', false)`;
      let id = randomUUID();
      while (/^[0-3]/.test(createHash('md5').update(id).digest('hex'))) id = randomUUID();
      const prompt = 'Which harbour town keeps the oldest lunar anchor?';
      await db.sql`INSERT INTO questions (id, category_id, type, difficulty, status, prompt) VALUES (${id}::uuid, ${cat}::uuid, 'mcq_single', 'easy', 'published', ${db.sql.json(L(prompt))})`;
      await db.sql`INSERT INTO question_payloads (question_id, payload) VALUES (${id}::uuid, ${db.sql.json({ type: 'mcq_single', options: OPTIONS.map((en, i) => ({ id: String(i), text: L(en), is_correct: i === 2 })) })})`;
      await judgeIt(id, prompt);
      await next(['moon-harbours']);
      expect(await candidates()).toBe(0);
      await db.sql`UPDATE categories SET image_url = 'https://example.org/harbour.webp' WHERE id = ${cat}::uuid`;
      expect(await candidates()).toBe(0);
      await db.sql`UPDATE categories SET name = ${db.sql.json(L('Moon Harbours'))} WHERE id = ${cat}::uuid`;
      expect(await candidates()).toBe(1);
      await answer();
      await contentCare.runDue();
      const [row] = await db.sql<Array<{ payload: { category: object } }>>`SELECT payload FROM room_pool WHERE game = 'zone_match' AND enabled AND payload->'category'->>'id' = ${cat}`;
      expect(row!.payload.category).toEqual({ id: cat, name: L('Moon Harbours'), imageUrl: 'https://example.org/harbour.webp', icon: null });
      await next([]);
    } finally {
      await next([]);
      await db.sql`DELETE FROM questions WHERE category_id = ${cat}::uuid`; await db.sql`DELETE FROM categories WHERE id = ${cat}::uuid`;
    }
  });

  it('lets nothing in that the quality judge turned down while the round was out, from the bank or waiting in the pool', async () => {
    await db.sql`INSERT INTO categories (id, slug, name, is_active) VALUES (${CAT}::uuid, 'moon-league-test', ${db.sql.json(L('Moon League'))}, true) ON CONFLICT DO NOTHING`;
    const prompt = 'Which quartz keeper saved the invented Nebula Shield?';
    let id = randomUUID();
    while (/^[0-3]/.test(createHash('md5').update(id).digest('hex'))) id = randomUUID();
    await db.sql`INSERT INTO questions (id, category_id, type, difficulty, status, prompt) VALUES (${id}::uuid, ${CAT}::uuid, 'mcq_single', 'easy', 'published', ${db.sql.json(L(prompt))})`;
    await db.sql`INSERT INTO question_payloads (question_id, payload) VALUES (${id}::uuid, ${db.sql.json({ type: 'mcq_single', options: OPTIONS.map((en, i) => ({ id: String(i), text: L(en), is_correct: i === 2 })) })})`;
    await judgeIt(id, prompt);
    const waits = { id: 'waits-1', category, prompt: L('Which marble striker lifted the invented Vapour Plate?'), options: OPTIONS.map(L), correctIndex: 1 };
    const poor = { id: 'waits-2', category, prompt: L('Which velvet referee stopped the invented Ember Derby?'), options: OPTIONS.map(L), correctIndex: 1 };
    for (const q of [waits, poor]) {
      await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags, enabled) VALUES ('zone_match', ${q.id}, 'easy', ${`fp-${q.id}`}, ${db.sql.json(q)}, ARRAY['mcq'], false)`;
      await db.sql`INSERT INTO content_pending (game, item_id, content_hash) VALUES ('zone_match', ${q.id}, ${contentHash(q)})`;
    }
    const say = (q: typeof waits, verdict: string) => db.sql`INSERT INTO content_quality (game, item_id, text_hash, verdict, models) VALUES ('zone_match', ${q.id}, ${englishHash(q)}, ${verdict}, ARRAY['a'])`;
    // Judged poor before the round: not even asked, and off the waiting list.
    await say(poor, 'medium');
    await contentCare.runDue();
    const [{ asked }] = await db.sql<Array<{ asked: Array<{ id: string; candidate?: unknown }> }>>`SELECT asked FROM harness.content_rounds WHERE status = 'checking'`;
    expect(asked.filter((a) => a.candidate).map((a) => a.id).sort()).toEqual(['waits-1', poolId(id)].sort());
    expect(await db.sql`SELECT 1 FROM content_pending WHERE item_id = 'waits-2'`).toHaveLength(0);
    // Judged poor while it is out: both checkers agree with the answers, still nothing goes in.
    await judgeIt(id, prompt, { verdict: 'bad' });
    await say(waits, 'bad');
    await answer();
    await contentCare.runDue();
    expect(await db.sql`SELECT item_id FROM room_pool WHERE enabled AND (item_id = ${poolId(id)} OR item_id LIKE 'waits-%')`).toHaveLength(0);
    const [{ result }] = await db.sql<Array<{ result: { added: number; turnedDown: number } }>>`SELECT result FROM harness.content_rounds WHERE status = 'done'`;
    expect(result).toMatchObject({ added: 0, turnedDown: 2 });
    // Judged good again later: it was never checked as far as anyone knows, so it gets its turn.
    await judgeIt(id, prompt);
    await contentCare.switchOn(false, 'a test');
    await contentCare.switchOn(true, 'a test');
    await contentCare.runDue();
    const [{ asked: next }] = await db.sql<Array<{ asked: Array<{ id: string; candidate?: unknown }> }>>`SELECT asked FROM harness.content_rounds WHERE status = 'checking'`;
    expect(next.filter((a) => a.candidate).map((a) => a.id)).toEqual([poolId(id)]);
  });

  it('keeps a bank question in Kick Off (live, waiting, or made into a number question) out of shows and Weekend League draws', async () => {
    await db.sql`INSERT INTO categories (id, slug, name, is_active) VALUES (${CAT}::uuid, 'moon-league-test', ${db.sql.json(L('Moon League'))}, true) ON CONFLICT DO NOTHING`;
    const [live, waiting, converted, free] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    for (const id of [live, waiting, converted, free]) {
      await db.sql`INSERT INTO questions (id, category_id, type, difficulty, status, prompt) VALUES (${id}::uuid, ${CAT}::uuid, 'mcq_single', 'hard', 'published', ${db.sql.json(L(`Which comet club won season ${id.slice(0, 4)}?`))})`;
    }
    const poolId = (id: string) => `zq-${createHash('sha256').update(id).digest('hex').slice(0, 16)}`;
    await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags, enabled) VALUES
      ('zone_match', ${poolId(live)}, 'easy', 'fp-kp-live', '{}', ARRAY['mcq'], true), ('zone_match', ${poolId(waiting)}, 'easy', 'fp-kp-wait', '{}', ARRAY['mcq'], false),
      ('zone_match', ${`zs-${createHash('sha256').update(`bank:${converted}`).digest('hex').slice(0, 16)}`}, 'easy', 'fp-kp-conv', '{}', ARRAY['stat'], true)`;
    expect((await wlSourcesTakenElsewhere(db.sql, randomUUID(), [live, waiting, converted, free])).sort()).toEqual([live, waiting, converted].sort());
    const drawable = async (ids: string[]) => (await db.sql<Array<{ id: string }>>`SELECT q.id FROM questions q WHERE q.id = ANY(${ids}::uuid[]) AND NOT ${inKickOffPool(db.sql`q.id`, db.sql`q.prompt`)}`).map((r) => r.id);
    expect(await drawable([live, waiting, converted, free])).toEqual([free]);
    // Another bank row, or a written question, in the same English or Georgian words as one Kick Off has: not drawn either.
    const [sameEn, sameKa] = [randomUUID(), randomUUID()];
    await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags, enabled) VALUES
      ('zone_match', 'written-x', 'easy', 'fp-written-x', ${db.sql.json({ prompt: { en: 'Which comet club won the invented halo cup?', ka: 'ქომეტა ჰალო თასი?' } })}, ARRAY['mcq'], false)`;
    await db.sql`INSERT INTO questions (id, category_id, type, difficulty, status, prompt) VALUES
      (${sameEn}::uuid, ${CAT}::uuid, 'mcq_single', 'hard', 'published', ${db.sql.json({ en: '  WHICH comet club won the   invented halo cup? ', ka: 'სხვა' })}),
      (${sameKa}::uuid, ${CAT}::uuid, 'mcq_single', 'hard', 'published', ${db.sql.json({ en: 'Another wording entirely', ka: 'ქომეტა ჰალო თასი?' })})`;
    expect(await drawable([sameEn, sameKa, free])).toEqual([free]);
  });

  it('keeps a question a show took first out of Kick Off: by the show list source_id, by its wording, in the pool load test, the daily check and HQ', async () => {
    const [bankA, free] = [randomUUID(), randomUUID()];
    const zq = (id: string) => `zq-${createHash('sha256').update(id).digest('hex').slice(0, 16)}`;
    const zs = (id: string) => `zs-${createHash('sha256').update(`bank:${id}`).digest('hex').slice(0, 16)}`;
    const shown = L('Which comet club lifted the invented dust shield?');
    // As the show builder stores a four-option question: the playable copy in the pack, its bank id in the question list.
    await db.sql`DELETE FROM harness.show_packs`;
    await db.sql`INSERT INTO harness.show_packs (event_date, pack, questions) VALUES ('2031-01-06',
      ${db.sql.json({ rounds: [{ questions: [{ prompt: { ka: shown.ka, en: shown.en, it: 'Quale club cometa ha alzato lo scudo di polvere inventato?' }, options: [{ id: 'a', text: { ka: 'x' } }], correct: 'a' }] }] })},
      ${db.sql.json([{ round: 0, question: 0, kind: 'mcq', source_id: bankA, check: 'unchecked', note: '', view: {} }])})`;
    const sameWording = { id: 'zq-wording', category, prompt: { ...L('Some other wording'), it: '  QUALE club   cometa ha alzato lo SCUDO di polvere inventato? ' }, options: OPTIONS.map(L), correctIndex: 1 };
    const held = await heldElsewhere(db.sql, [
      { item_id: zq(bankA), prompt: L('Unrelated') }, { item_id: zs(bankA), prompt: L('Unrelated number') },
      { item_id: 'zq-wording', prompt: sameWording.prompt }, { item_id: zq(free), prompt: L('Nobody holds me') },
    ]);
    expect([...held].sort()).toEqual([zq(bankA), zs(bankA), 'zq-wording'].sort());
    // HQ: approved by two checkers, still refused while the show holds it.
    await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags, enabled) VALUES ('zone_match', 'zq-wording', 'easy', 'fp-wording', ${db.sql.json(sameWording)}, ARRAY['mcq'], false)`;
    const hash = contentHash(sameWording);
    for (const [checker, model] of [['fable', 'claude-fable-5'], ['neon', 'gemini-4-neon']]) {
      await db.sql`INSERT INTO content_checks (game, item_id, checker, model, content_hash, verdict, how) VALUES ('zone_match', 'zq-wording', ${checker}, ${model}, ${hash}, 'ok', 'known')`;
    }
    await expect(kickOffHq.setEnabled('zq-wording', true, 'a test', hash, await revOf('zq-wording'))).rejects.toThrow(/show or a Weekend League/);
    await db.sql`DELETE FROM harness.show_packs`;
    await expect(kickOffHq.setEnabled('zq-wording', true, 'a test', hash, await revOf('zq-wording'))).resolves.toMatchObject({ enabled: true });
  });

  it('holds a question the league dealt under another id by its wording, with accents composed or not, and refuses a lineup slot Kick Off has', async () => {
    const [t] = await db.sql<Array<{ id: string }>>`INSERT INTO wl_tournaments (is_test) VALUES (true) RETURNING id`;
    try {
      // Dealt from the bank as the league stores it: its own payload, no stored pack, a bank id Kick Off never saw.
      const dealt = { en: 'Which comet club won the invented Caf\u00e9 cup?', ka: 'ქომეტა კაფე?' };
      await db.sql`INSERT INTO wl_questions (tournament_id, game_index, round_index, question_index, kind, payload, evaluation)
        VALUES (${t!.id}, 0, 0, 0, 'mcq', ${db.sql.json({ prompt: dealt })}, '{}'::jsonb)`;
      // The same words, the é written as e + combining accent: a player reads them the same.
      const decomposed = { ...L('Other'), en: 'WHICH comet club won the invented Cafe\u0301 cup?' };
      const held = await heldElsewhere(db.sql, [{ item_id: 'zq-league', prompt: decomposed }, { item_id: 'zq-free', prompt: L('Nobody holds me') }]);
      expect([...held]).toEqual(['zq-league']);
      // The other way round: a lineup slot whose wording Kick Off has (composed here, decomposed in the pool).
      await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags, enabled)
        VALUES ('zone_match', 'zq-in-ko', 'easy', 'fp-in-ko', ${db.sql.json({ id: 'zq-in-ko', category, prompt: { ...L('x'), en: 'Which comet club won the invented Ru\u0302ne cup?' }, options: OPTIONS.map(L), correctIndex: 0 })}, ARRAY['mcq'], false)`;
      const slot = (en: string) => ({ gameIndex: 0, roundIndex: 1, questionIndex: 0, reserveOrdinal: 0, kind: 'mcq', payload: { prompt: { en, ka: 'ა' } }, evaluation: {}, sourceQuestionId: null });
      await expect(db.sql.begin((tx) => wlInsertTournamentSlots(tx as never, t!.id, [slot('which comet club won the invented R\u00fbne  cup?')] as never))).rejects.toThrow(/in Kick Off/);
      await db.sql.begin((tx) => wlInsertTournamentSlots(tx as never, t!.id, [slot('A wording Kick Off does not have?')] as never));
      // Only the Spanish reads the same (English and Georgian differ): a Spanish player would still see a Kick Off question.
      const [{ es }] = await db.sql<Array<{ es: string }>>`SELECT payload->'prompt'->>'es' AS es FROM room_pool WHERE item_id = 'zq-in-ko'`;
      const spanishOnly = { ...slot('Different English?'), roundIndex: 3, payload: { prompt: { en: 'Different English?', ka: 'სხვა', es: `  ${es.toUpperCase()} ` } } };
      await expect(db.sql.begin((tx) => wlInsertTournamentSlots(tx as never, t!.id, [spanishOnly] as never))).rejects.toThrow(/in Kick Off/);
      // A stored show pack being installed is itself the reservation: not refused.
      await db.sql.begin((tx) => wlInsertTournamentSlots(tx as never, t!.id, [{ ...slot('which comet club won the invented R\u00fbne cup?'), roundIndex: 2 }] as never, { storedShowPack: true }));
    } finally {
      await db.sql`DELETE FROM wl_tournaments WHERE id = ${t!.id}`;
      await db.sql`DELETE FROM room_pool WHERE item_id = 'zq-in-ko'`;
    }
  });

  it('shows a verdict replaced under the same date and count in HQ at once', async () => {
    const [{ payload }] = await db.sql<Array<{ payload: Record<string, unknown> }>>`SELECT payload FROM room_pool WHERE item_id = 'live-0'`;
    const at = new Date('2030-01-01T00:00:00Z');
    await db.sql`INSERT INTO content_checks (game, item_id, checker, model, content_hash, verdict, how, checked_at) VALUES ('zone_match', 'live-0', 'codex', 'gpt-6.3-astra', ${contentHash(payload)}, 'ok', 'known', ${at})`;
    const verdict = async () => (await kickOffHq.category(CAT)).items.find((i) => i.id === 'live-0')!.checks.find((c) => c.checker === 'codex')!.verdict;
    expect(await verdict()).toBe('ok');
    await db.sql`UPDATE content_checks SET verdict = 'wrong' WHERE item_id = 'live-0' AND checker = 'codex'`;
    expect(await verdict()).toBe('wrong');
  });

  it('does not switch on a waiting question a show took while it was being checked', async () => {
    const waiting = { id: 'zq-waiting', category, prompt: L('Which comet club won the invented ring final?'), options: OPTIONS.map(L), correctIndex: 3 };
    await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags, enabled) VALUES ('zone_match', 'zq-waiting', 'easy', 'fp-waiting', ${db.sql.json(waiting)}, ARRAY['mcq'], false)`;
    await db.sql`INSERT INTO content_pending (game, item_id, content_hash) VALUES ('zone_match', 'zq-waiting', ${contentHash(waiting)})`;
    await db.sql`DELETE FROM harness.show_packs`;
    await contentCare.runDue();
    const [{ asked }] = await db.sql<Array<{ asked: Array<{ id: string }> }>>`SELECT asked FROM harness.content_rounds WHERE status = 'checking'`;
    expect(asked.some((a) => a.id === 'zq-waiting')).toBe(true);
    await db.sql`INSERT INTO harness.show_packs (event_date, pack) VALUES ('2031-01-13', ${db.sql.json({ q: { prompt: { en: waiting.prompt.en } } })})`;
    await answer(() => undefined);
    await contentCare.runDue();
    await db.sql`DELETE FROM harness.show_packs`;
    expect((await db.sql<Array<{ enabled: boolean }>>`SELECT enabled FROM room_pool WHERE item_id = 'zq-waiting'`)[0]!.enabled).toBe(false);
  });

  it('does not add a bank question a reviewer objected to while it was being checked', async () => {
    await db.sql`INSERT INTO categories (id, slug, name, is_active) VALUES (${CAT}::uuid, 'moon-league-test', ${db.sql.json(L('Moon League'))}, true) ON CONFLICT DO NOTHING`;
    let id = randomUUID();
    while (/^[0-3]/.test(createHash('md5').update(id).digest('hex'))) id = randomUUID();
    await db.sql`INSERT INTO questions (id, category_id, type, difficulty, status, prompt) VALUES (${id}::uuid, ${CAT}::uuid, 'mcq_single', 'easy', 'published', ${db.sql.json(L('Who lifted the nebula plate after beating Lyra Athletic?'))})`;
    await db.sql`INSERT INTO question_payloads (question_id, payload) VALUES (${id}::uuid, ${db.sql.json({ type: 'mcq_single', options: OPTIONS.map((en, i) => ({ id: String(i), text: L(en), is_correct: i === 2 })) })})`;
    await judgeIt(id, 'Who lifted the nebula plate after beating Lyra Athletic?');
    // One approval from outside lets nothing in by itself, so it is still asked here.
    const hash = contentHash({ prompt: L('Who lifted the nebula plate after beating Lyra Athletic?'), options: OPTIONS.map(L), correctIndex: 2, category: { id: CAT } });
    await db.sql`INSERT INTO content_checks (game, item_id, checker, model, content_hash, verdict, how) VALUES ('zone_match', ${`zq-${createHash('sha256').update(id).digest('hex').slice(0, 16)}`}, 'gpt-pages', 'gpt-6.3-astra', ${hash}, 'ok', 'web')`;
    await contentCare.runDue();
    const [{ asked }] = await db.sql<Array<{ asked: Array<{ id: string; hash: string; candidate?: unknown }> }>>`SELECT asked FROM harness.content_rounds WHERE status = 'checking'`;
    const fresh = asked.find((a) => a.candidate)!;
    expect(fresh.hash).toBe(hash);
    await db.sql`INSERT INTO content_checks (game, item_id, checker, model, content_hash, verdict, how) VALUES ('zone_match', ${fresh.id}, 'neon', 'gemini', ${fresh.hash}, 'wrong', 'known')`;
    await answer(() => undefined);
    await contentCare.runDue();
    expect(await db.sql`SELECT 1 FROM room_pool WHERE item_id = ${fresh.id}`).toHaveLength(0);
    expect((await db.sql<Array<{ result: { added: number; turnedDown: number } }>>`SELECT result FROM harness.content_rounds WHERE status = 'done' ORDER BY number DESC LIMIT 1`)[0]!.result).toMatchObject({ added: 0, turnedDown: 1 });
  });

  it('does not add a bank question that was withdrawn while it was being checked', async () => {
    await db.sql`INSERT INTO categories (id, slug, name, is_active) VALUES (${CAT}::uuid, 'moon-league-test', ${db.sql.json(L('Moon League'))}, true) ON CONFLICT DO NOTHING`;
    let id = randomUUID();
    while (/^[0-3]/.test(createHash('md5').update(id).digest('hex'))) id = randomUUID();
    await db.sql`INSERT INTO questions (id, category_id, type, difficulty, status, prompt) VALUES (${id}::uuid, ${CAT}::uuid, 'mcq_single', 'easy', 'published', ${db.sql.json(L('Who lifted the comet shield after beating Vega Wanderers?'))})`;
    await db.sql`INSERT INTO question_payloads (question_id, payload) VALUES (${id}::uuid, ${db.sql.json({ type: 'mcq_single', options: OPTIONS.map((en, i) => ({ id: String(i), text: L(en), is_correct: i === 2 })) })})`;
    await judgeIt(id, 'Who lifted the comet shield after beating Vega Wanderers?');
    await contentCare.runDue();
    await db.sql`UPDATE questions SET status = 'draft' WHERE id = ${id}::uuid`;
    await answer(() => undefined);
    await contentCare.runDue();
    expect((await last()).result).toMatchObject({ added: 0, turnedDown: 1 });
    expect(await db.sql`SELECT 1 FROM room_pool WHERE item_id LIKE 'zq-%'`).toHaveLength(0);
    // Corrected and published again: a new version, so it is asked again (the old check is of the old version).
    await db.sql`UPDATE questions SET status = 'published', prompt = ${db.sql.json(L('Who lifted the comet shield after beating the Vega Wanderers?'))}, updated_at = now() WHERE id = ${id}::uuid`;
    await judgeIt(id, 'Who lifted the comet shield after beating the Vega Wanderers?');
    // The round under way began before the correction; the one after it asks the new version.
    await answer(() => undefined);
    await contentCare.runDue();
    const [{ asked }] = await db.sql<Array<{ asked: Array<{ candidate?: { payload: { prompt: { en: string } } } }> }>>`SELECT asked FROM harness.content_rounds WHERE status = 'checking'`;
    expect(asked.filter((a) => a.candidate).map((a) => a.candidate!.payload.prompt.en)).toEqual(['Who lifted the comet shield after beating the Vega Wanderers?']);
  });

  it('asks again about a bank question corrected while its old version was out with the checkers', async () => {
    await db.sql`INSERT INTO categories (id, slug, name, is_active) VALUES (${CAT}::uuid, 'moon-league-test', ${db.sql.json(L('Moon League'))}, true) ON CONFLICT DO NOTHING`;
    let id = randomUUID();
    while (/^[0-3]/.test(createHash('md5').update(id).digest('hex'))) id = randomUUID();
    await db.sql`INSERT INTO questions (id, category_id, type, difficulty, status, prompt) VALUES (${id}::uuid, ${CAT}::uuid, 'mcq_single', 'easy', 'published', ${db.sql.json(L('Who lifted the comet shield after beating Vega Wanderers?'))})`;
    await db.sql`INSERT INTO question_payloads (question_id, payload) VALUES (${id}::uuid, ${db.sql.json({ type: 'mcq_single', options: OPTIONS.map((en, i) => ({ id: String(i), text: L(en), is_correct: i === 2 })) })})`;
    await judgeIt(id, 'Who lifted the comet shield after beating Vega Wanderers?');
    await contentCare.runDue();
    // Corrected after the round drew it, before the checkers answered, in an edit whose transaction began before the
    // round (its updated_at is then earlier than the round's draw).
    await db.sql`UPDATE questions SET prompt = ${db.sql.json(L('Who lifted the comet shield after beating the Vega Wanderers?'))},
      updated_at = (SELECT created_at - interval '1 minute' FROM harness.content_rounds ORDER BY created_at DESC LIMIT 1) WHERE id = ${id}::uuid`;
    await judgeIt(id, 'Who lifted the comet shield after beating the Vega Wanderers?');
    await answer(() => undefined);
    await contentCare.runDue();
    expect(await db.sql`SELECT 1 FROM room_pool WHERE item_id LIKE 'zq-%'`).toHaveLength(0);
    const [{ asked }] = await db.sql<Array<{ asked: Array<{ candidate?: { payload: { prompt: { en: string } } } }> }>>`SELECT asked FROM harness.content_rounds WHERE status = 'checking'`;
    expect(asked.filter((a) => a.candidate).map((a) => a.candidate!.payload.prompt.en)).toEqual(['Who lifted the comet shield after beating the Vega Wanderers?']);
  });

  it('asks about questions loaded off for want of agreement, and switches one on only when both agree', async () => {
    for (const n of [0, 1]) {
      const payload = { id: `wait-${n}`, category, prompt: L(`Which moon club won the invented waiting cup ${'uv'[n]!.repeat(5)}?`), options: OPTIONS.map(L), correctIndex: 2 };
      await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags, enabled) VALUES ('zone_match', ${`wait-${n}`}, 'easy', ${`fw-${n}`}, ${db.sql.json(payload)}, ARRAY['mcq'], false)`;
      await db.sql`INSERT INTO content_pending (game, item_id, content_hash) VALUES ('zone_match', ${`wait-${n}`}, ${contentHash(payload)})`;
    }
    await contentCare.runDue();
    const [{ asked }] = await db.sql<Array<{ asked: Array<{ id: string; candidate?: { pooled?: boolean } }> }>>`SELECT asked FROM harness.content_rounds WHERE status = 'checking'`;
    expect(asked.filter((a) => a.candidate?.pooled).map((a) => a.id).sort()).toEqual(['wait-0', 'wait-1']);
    await answer((checker, q) => (q.id === 'wait-1' && checker === 'claude' ? { wrong: true } : undefined));
    await contentCare.runDue();
    expect(await isOn('wait-0')).toBe(true);
    expect(await isOn('wait-1')).toBe(false);
    // Decided either way: neither is asked again as it reads now.
    expect(await db.sql`SELECT 1 FROM content_pending`).toHaveLength(0);
    const { changes } = await contentCare.status();
    expect(changes.find((c) => c.id === 'wait-0')).toMatchObject({ action: 'switched_on', actor: 'daily check' });
  });

  it('lets waiting questions take turns when a checker skips the ones asked first', async () => {
    for (let n = 0; n < 10; n += 1) {
      const payload = { id: `turn-${n}`, category, prompt: L(`Which moon club won the invented turn cup ${'abcdefghij'[n]!.repeat(5)}?`), options: OPTIONS.map(L), correctIndex: 1 };
      await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags, enabled) VALUES ('zone_match', ${`turn-${n}`}, 'easy', ${`ft-${n}`}, ${db.sql.json(payload)}, ARRAY['mcq'], false)`;
      await db.sql`INSERT INTO content_pending (game, item_id, content_hash, since) VALUES ('zone_match', ${`turn-${n}`}, ${contentHash(payload)}, now() - make_interval(mins => ${100 - n}))`;
    }
    const seen: string[][] = [];
    for (let round = 0; round < 2; round += 1) {
      await contentCare.runDue();
      const [{ asked }] = await db.sql<Array<{ asked: Array<{ id: string; candidate?: { pooled?: boolean } }> }>>`SELECT asked FROM harness.content_rounds WHERE status = 'checking'`;
      const pooled = asked.filter((a) => a.candidate?.pooled).map((a) => a.id);
      seen.push(pooled);
      await answer((checker, q) => (checker === 'codex' && pooled.includes(q.id) ? { skip: true } : undefined));
      await contentCare.runDue();
    }
    expect(seen[0]!.length).toBeGreaterThan(0);
    expect(seen[1]!.filter((id) => seen[0]!.includes(id))).toEqual([]);
  });

  it('does not switch on a waiting question taken off the list, or objected to, while the round was out', async () => {
    for (const n of [0, 1, 2, 3]) {
      const payload = { id: `wait-${n}`, category, prompt: L(`Which moon club won the invented waiting cup ${'uvwx'[n]!.repeat(5)}?`), options: OPTIONS.map(L), correctIndex: 2 };
      await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags, enabled) VALUES ('zone_match', ${`wait-${n}`}, 'easy', ${`fw-${n}`}, ${db.sql.json(payload)}, ARRAY['mcq'], false)`;
      await db.sql`INSERT INTO content_pending (game, item_id, content_hash) VALUES ('zone_match', ${`wait-${n}`}, ${contentHash(payload)})`;
    }
    await contentCare.runDue();
    // Meanwhile: a pool load drops wait-0 from the list; a blind re-check objects to wait-1.
    await db.sql`DELETE FROM content_pending WHERE item_id = 'wait-0'`;
    const [{ h }] = await db.sql<Array<{ h: string }>>`SELECT content_hash AS h FROM content_pending WHERE item_id = 'wait-1'`;
    await db.sql`INSERT INTO content_checks (game, item_id, checker, model, content_hash, verdict, how, review_run) VALUES ('zone_match', 'wait-1', 'astra-blind', 'gpt-6.3-astra', ${h}, 'other_answer', 'web', '20261220T100000Z-test')`;
    // And a newer blind run, one sure and one not, about wait-3: the daily pair drawn before it no longer decides.
    const [{ h3 }] = await db.sql<Array<{ h3: string }>>`SELECT content_hash AS h3 FROM content_pending WHERE item_id = 'wait-3'`;
    for (const [checker, verdict] of [['astra-blind', 'ok'], ['opus-blind', 'unsure']]) {
      await db.sql`INSERT INTO content_checks (game, item_id, checker, model, content_hash, verdict, how, review_run, checked_at) VALUES ('zone_match', 'wait-3', ${checker}, 'm', ${h3}, ${verdict}, 'known', '20261220T110000Z-newer', now())`;
    }
    await answer(() => undefined);
    await contentCare.runDue();
    expect([await isOn('wait-0'), await isOn('wait-1'), await isOn('wait-2'), await isOn('wait-3')]).toEqual([false, false, true, false]);
  });

  it('does not take one broken checker for bad questions', async () => {
    // Codex answers nothing, twice: the round does not count and the same questions come up again, all still live.
    for (let i = 0; i < 2; i += 1) {
      await contentCare.runDue();
      await answer((checker) => (checker === 'codex' ? { skip: true } : undefined));
      await contentCare.runDue();
      expect((await last()).status).toBe('failed');
    }
    // Codex objects to everything while Claude agrees: held, and the check switches itself off.
    await answer((checker) => (checker === 'codex' ? { verdict: 'wrong' } : undefined));
    await contentCare.runDue();
    expect(await last()).toMatchObject({ status: 'held' });
    expect((await contentCare.status()).on).toBe(false);
    expect(await db.sql`SELECT 1 FROM room_pool WHERE NOT enabled AND item_id LIKE 'live-%'`).toHaveLength(0);
  });

  it('goes on after a few objections that came together, takes nothing off in that round, and says so when it does stop itself', async () => {
    const { readStoppedChecks } = await import('../../src/modules/harness/harness.output.js');
    const stopped = () => readStoppedChecks(db.sql as never);
    await contentCare.runDue();
    const [{ asked }] = await db.sql<Array<{ asked: Array<{ id: string; candidate?: unknown }> }>>`SELECT asked FROM harness.content_rounds WHERE status = 'checking'`;
    const live = asked.filter((a) => !a.candidate).map((a) => a.id);
    const bad = new Set(live.slice(0, Math.floor(live.length * 0.4)));
    // Both object to four in ten: too many to act on, too few to call a checker broken.
    await answer((_, q) => (bad.has(q.id) ? { verdict: 'wrong' } : undefined));
    await contentCare.runDue();
    const done = await last();
    expect(done).toMatchObject({ status: 'done', result: { switchedOff: 0, added: 0, turnedDown: 0, careful: expect.stringContaining('live questions'), score: { of: live.length, off: bad.size } } });
    expect((await contentCare.status()).on).toBe(true);
    expect(await db.sql`SELECT 1 FROM room_pool WHERE NOT enabled AND item_id LIKE 'live-%'`).toHaveLength(0);
    expect(await stopped()).toEqual([]);
    // Off by a person: no alarm.
    await contentCare.switchOn(false, 'Milo');
    expect(await stopped()).toEqual([]);
    await contentCare.switchOn(true, 'Milo');
    await db.sql`UPDATE harness.policies SET value = '100'::jsonb WHERE key = 'content_check.zone_match.per_day'`;
    await contentCare.runDue();
    await answer((checker) => (checker === 'codex' ? { verdict: 'wrong' } : undefined));
    await contentCare.runDue();
    expect(await last()).toMatchObject({ status: 'held' });
    expect(await stopped()).toMatchObject([{ game: 'zone_match', name: 'Kick Off daily check', error: expect.stringContaining('codex') }]);
  });

  it('does not hold itself because one checker repeats its doubts about the questions it asks again on purpose', async () => {
    for (let n = 12; n < 20; n += 1) {
      const payload = { id: `live-${n}`, category, prompt: L(`Which moon club won invented trophy number ${n} of ${'mnopqrst'[n - 12]!.repeat(5)}?`), options: OPTIONS.map(L), correctIndex: n % 4 };
      await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) VALUES ('zone_match', ${`live-${n}`}, 'easy', ${`fp-${n}`}, ${db.sql.json(payload)}, ARRAY['mcq'])`;
    }
    const doubts = new Set(['live-0', 'live-1', 'live-2', 'live-3']);
    const codexDoubts: Say = (checker, q) => (checker === 'codex' && doubts.has(q.id) ? { verdict: 'wrong' } : undefined);
    await contentCare.runDue();
    await answer(codexDoubts);
    // A smaller round next (10 left of the day): doubted ones come first, and are not what the checkers are judged by.
    await db.sql`UPDATE harness.policies SET value = '30'::jsonb WHERE key = 'content_check.zone_match.per_day'`;
    try {
      await contentCare.runDue();
      expect((await last()).status).toBe('done');
      const [{ asked }] = await db.sql<Array<{ asked: Array<{ id: string; doubted?: boolean }> }>>`SELECT asked FROM harness.content_rounds WHERE status = 'checking'`;
      expect(asked).toHaveLength(10);
      // At most 2 of them: 8 drawn as they come stay in every round, to judge the checkers by.
      const again = asked.filter((a) => a.doubted).map((a) => a.id);
      expect(again).toHaveLength(2);
      expect(again.every((id) => doubts.has(id))).toBe(true);
      await answer(codexDoubts);
      await contentCare.runDue();
      expect((await last()).status).toBe('done');
      expect((await contentCare.status()).on).toBe(true);
    } finally {
      await db.sql`UPDATE harness.policies SET value = '100'::jsonb WHERE key = 'content_check.zone_match.per_day'`;
    }
  });

  it.each([
    ['objects again', { verdict: 'wrong' }],
    ['skips them', { skip: true }],
    ['is unsure', { verdict: 'unsure', how: 'unsure' }],
  ] as const)('keeps places for questions a checker objected to, round after round, however much is written and waiting (asked again, it %s)', async (_, again) => {
    for (let n = 12; n < 20; n += 1) {
      const payload = { id: `live-${n}`, category, prompt: L(`Which moon club won invented trophy number ${n} of ${'mnopqrst'[n - 12]!.repeat(5)}?`), options: OPTIONS.map(L), correctIndex: n % 4 };
      await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) VALUES ('zone_match', ${`live-${n}`}, 'easy', ${`fp-${n}`}, ${db.sql.json(payload)}, ARRAY['mcq'])`;
    }
    const doubts = new Set(['live-0', 'live-1', 'live-2', 'live-3']);
    const codexDoubts: Say = (checker, q) => (checker === 'codex' && doubts.has(q.id) ? { verdict: 'wrong' } : undefined);
    await contentCare.runDue();
    await answer(codexDoubts);
    // A full backlog: more written than a round takes, and more waiting in the pool.
    const r = await rankedRunway.ask({ categoryId: CAT, kind: 'stat', wanted: 20 }, 'a test');
    await db.sql`SELECT harness.content_write_take('stat', 'facts writer')`;
    const n = (i: number) => ({ difficulty: 'hard', prompt: L(`How many goals did Crater City score in the invented ${1800 + i} season?`), unit: L('goals'), value: 30 + i, precision: 0, kind: 'season_goals', source: 'invented match data' });
    await db.sql`SELECT harness.content_write_submit(${r.id}, (SELECT claim FROM harness.content_write_requests WHERE id = ${r.id}::uuid), 'facts writer', ${db.sql.json(Array.from({ length: 20 }, (_, i) => n(i)) as never)})`;
    for (let i = 0; i < 8; i += 1) {
      const payload = { id: `wait-${i}`, category, prompt: L(`Which moon club won the invented backlog cup ${'abcdefgh'[i]!.repeat(5)}?`), options: OPTIONS.map(L), correctIndex: 1 };
      await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags, enabled) VALUES ('zone_match', ${`wait-${i}`}, 'easy', ${`fb-${i}`}, ${db.sql.json(payload)}, ARRAY['mcq'], false)`;
      await db.sql`INSERT INTO content_pending (game, item_id, content_hash) VALUES ('zone_match', ${`wait-${i}`}, ${contentHash(payload)})`;
    }
    const rechecked = new Set<string>();
    for (let round = 0; round < 2; round += 1) {
      await contentCare.runDue();
      const [{ asked }] = await db.sql<Array<{ asked: Array<{ id: string; doubted?: boolean; candidate?: unknown }> }>>`SELECT asked FROM harness.content_rounds WHERE status = 'checking'`;
      const doubted = asked.filter((a) => a.doubted).map((a) => a.id);
      expect(doubted).toHaveLength(2);
      expect(asked.filter((a) => !a.candidate && !a.doubted).length).toBeGreaterThanOrEqual(8);
      for (const id of doubted) rechecked.add(id);
      await answer((checker, q) => (checker === 'codex' && doubts.has(q.id) ? { ...again } : undefined));
    }
    // Two rounds, two places each: every doubted question was asked again.
    expect([...rechecked].sort()).toEqual([...doubts].sort());
  });

  it('switches nothing off in a round with too few questions drawn as they come to judge the checkers by', async () => {
    await db.sql`UPDATE harness.policies SET value = '6'::jsonb WHERE key = 'content_check.zone_match.per_day'`;
    try {
      await contentCare.runDue();
      await answer(() => ({ wrong: true }));
      await contentCare.runDue();
      expect(await last()).toMatchObject({ status: 'done', result: { switchedOff: 0, secondLook: 6 } });
      expect(await db.sql`SELECT 1 FROM room_pool WHERE NOT enabled AND item_id LIKE 'live-%'`).toHaveLength(0);
    } finally {
      await db.sql`UPDATE harness.policies SET value = '100'::jsonb WHERE key = 'content_check.zone_match.per_day'`;
    }
  });

  it('puts back by hand only the very version that was live, never a rewrite of it', async () => {
    const hashOf = async (id: string) => contentHash((await db.sql<Array<{ payload: Record<string, unknown> }>>`SELECT payload FROM room_pool WHERE item_id = ${id}`)[0]!.payload);
    const [{ payload: was }] = await db.sql<Array<{ payload: Record<string, unknown> }>>`SELECT payload FROM room_pool WHERE item_id = 'live-5'`;
    await kickOffHq.setEnabled('live-5', false, 'Ann', await hashOf('live-5'), await revOf('live-5'));
    // A load rewrites it while it is off: the history of the old wording does not vouch for the new one.
    await db.sql`UPDATE room_pool SET payload = jsonb_set(payload, '{prompt}', ${db.sql.json(L('Which moon club won the invented Ember Cup?'))}) WHERE item_id = 'live-5'`;
    await expect(kickOffHq.setEnabled('live-5', true, 'Ann', await hashOf('live-5'), await revOf('live-5'))).rejects.toThrow('never live');
    // The old wording back: that very version was live, so it may go back on.
    await db.sql`UPDATE room_pool SET payload = ${db.sql.json(was as never)} WHERE item_id = 'live-5'`;
    await expect(kickOffHq.setEnabled('live-5', true, 'Ann', await hashOf('live-5'), await revOf('live-5'))).resolves.toMatchObject({ id: 'live-5', enabled: true });
  });

  it('forgets an objection once the question is rewritten or a person has kept it', async () => {
    await contentCare.runDue();
    await answer((checker, q) => (checker === 'codex' && ['live-3', 'live-4'].includes(q.id) ? { verdict: 'ambiguous' } : undefined));
    await contentCare.runDue();
    await contentCare.switchOn(false, 'a test'); await contentCare.switchOn(true, 'a test');
    await db.sql`UPDATE room_pool SET payload = jsonb_set(payload, '{prompt,en}', '"Which moon club won the rewritten cup?"') WHERE item_id = 'live-3'`;
    const [seen] = await db.sql<Array<{ payload: Record<string, unknown> }>>`SELECT payload FROM room_pool WHERE item_id = 'live-4'`;
    // A person takes it out and puts it back: their keep outranks the checker's doubt.
    await kickOffHq.setEnabled('live-4', false, 'Ann', contentHash(seen!.payload), await revOf('live-4'));
    await kickOffHq.setEnabled('live-4', true, 'Ann', contentHash(seen!.payload), await revOf('live-4'));
    await contentCare.runDue();
    const [{ asked }] = await db.sql<Array<{ asked: Array<{ id: string }> }>>`SELECT asked FROM harness.content_rounds WHERE status = 'checking'`;
    expect(asked.map((a) => a.id)).toContain('live-3');
    expect(asked.map((a) => a.id)).not.toContain('live-4');
    await answer((checker, q) => (checker === 'claude' && q.id === 'live-3' ? { verdict: 'ambiguous' } : undefined));
    await contentCare.runDue();
    expect([await isOn('live-3'), await isOn('live-4')]).toEqual([true, true]);
    expect((await last()).result).toMatchObject({ secondLook: 1, switchedOff: 0 });
  });

  it('closes the round under way with nothing changed when it is switched off', async () => {
    await contentCare.runDue();
    await answer((_c, q) => (q.id === 'live-5' ? { verdict: 'wrong' } : undefined));
    await contentCare.switchOn(false, 'a test');
    expect((await last()).status).toBe('failed');
    expect(await isOn('live-5')).toBe(true);
  });

  it('keeps to the number of questions a day', async () => {
    await db.sql`UPDATE harness.policies SET value = '7'::jsonb WHERE key = 'content_check.zone_match.per_day'`;
    await contentCare.runDue();
    await answer(); await contentCare.runDue();
    const [{ n }] = await db.sql<Array<{ n: number }>>`SELECT sum(jsonb_array_length(asked))::int AS n FROM harness.content_rounds`;
    expect(n).toBe(7);
    await db.sql`UPDATE harness.policies SET value = '100'::jsonb WHERE key = 'content_check.zone_match.per_day'`;
  });

  it('changes nothing and switches itself off when the checkers turn down too much at once', async () => {
    await contentCare.runDue();
    await answer(() => ({ verdict: 'wrong' }));
    await contentCare.runDue();
    expect((await last()).status).toBe('held');
    expect(await db.sql`SELECT 1 FROM room_pool WHERE NOT enabled AND item_id LIKE 'live-%'`).toHaveLength(0);
    expect((await contentCare.status()).on).toBe(false);
  });

  it('counts checks and a person\'s keep only for the version as it reads now when it picks what to ask', async () => {
    await db.sql`UPDATE harness.policies SET value = '2'::jsonb WHERE key = 'content_check.zone_match.per_day'`;
    const rows = await db.sql<Array<{ item_id: string; payload: Record<string, unknown> }>>`SELECT item_id, payload FROM room_pool WHERE game = 'zone_match' ORDER BY item_id`;
    // Every question checked by both and kept by a person as it reads now, except live-5: its checks and keep are of an older wording.
    for (const r of rows) for (const checker of ['codex', 'claude', 'person']) {
      await db.sql`INSERT INTO content_checks (game, item_id, checker, model, content_hash, verdict, how) VALUES ('zone_match', ${r.item_id}, ${checker}, 'm', ${r.item_id === 'live-5' ? 'an-older-wording' : contentHash(r.payload)}, 'ok', 'known')`;
    }
    await contentCare.runDue();
    const [{ asked }] = await db.sql<Array<{ asked: Array<{ id: string }> }>>`SELECT asked FROM harness.content_rounds WHERE status = 'checking'`;
    expect(asked.map((a) => a.id)).toEqual(['live-5']);
    await db.sql`UPDATE harness.policies SET value = '100'::jsonb WHERE key = 'content_check.zone_match.per_day'`;
  });

  it('asks GPT again first about one a second Claude read in its place, when its account has room', async () => {
    await db.sql`UPDATE harness.policies SET value = '2'::jsonb WHERE key = 'content_check.zone_match.per_day'`;
    // Its id is one of the one in twenty.
    await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) VALUES ('zone_match', 'live-30', 'easy', 'fp-30', ${db.sql.json({ id: 'live-30', category, prompt: L('Which moon club won the thirtieth invented cup?'), options: OPTIONS.map(L), correctIndex: 1 })}, ARRAY['mcq'])`;
    for (const r of await db.sql<Array<{ item_id: string; payload: Record<string, unknown> }>>`SELECT item_id, payload FROM room_pool WHERE game = 'zone_match'`) for (const checker of ['codex', 'claude']) {
      await db.sql`INSERT INTO content_checks (game, item_id, checker, model, content_hash, verdict, how, checked_at) VALUES ('zone_match', ${r.item_id}, ${checker}, 'claude-x', ${contentHash(r.payload)}, 'ok', 'known', now() - make_interval(days => ${r.item_id === 'live-30' ? 1 : 5}))`;
    }
    await db.sql`UPDATE harness.accounts SET status = 'active', reserved_for_people = false, blocked_until = NULL, windows = ${db.sql.json({ seven_day: { status: 'allowed', utilization: 0.2, resets_at: new Date(Date.now() + 9e7).toISOString(), seen_at: new Date().toISOString(), waits: [] } })} WHERE provider = 'codex'`;
    // train-5a OFF parity: with hurt.auto OFF, priorities are unchanged (no again flag).
    await db.sql`UPDATE harness.policies SET value = 'false'::jsonb WHERE key = 'hurt.auto'`;
    await contentCare.runDue();
    const [{ asked: offAsked }] = await db.sql<Array<{ asked: Array<{ id: string; again?: boolean }> }>>`SELECT asked FROM harness.content_rounds WHERE status = 'checking'`;
    expect(offAsked.some((a) => a.again)).toBe(false);
    await db.sql`DELETE FROM harness.content_rounds`;
    await db.sql`UPDATE harness.policies SET value = 'true'::jsonb WHERE key = 'hurt.auto'`;
    await contentCare.runDue();
    const [{ asked }] = await db.sql<Array<{ asked: Array<{ id: string; again?: boolean }> }>>`SELECT asked FROM harness.content_rounds WHERE status = 'checking'`;
    expect([asked.length, asked.find((a) => a.again)?.id]).toEqual([2, 'live-30']);
    await db.sql`UPDATE harness.policies SET value = 'false'::jsonb WHERE key = 'hurt.auto'`;
    await db.sql`UPDATE harness.policies SET value = '100'::jsonb WHERE key = 'content_check.zone_match.per_day'`;
    await db.sql`UPDATE harness.accounts SET windows = '{}'::jsonb WHERE provider = 'codex'`;
  });

  it('keeps a second live copy of the same wording off, whoever switches it on', async () => {
    const [live] = await db.sql<Array<{ payload: Record<string, unknown> }>>`SELECT payload FROM room_pool WHERE item_id = 'live-0'`;
    const twin = { ...live!.payload, id: 'twin-0', prompt: { ...(live!.payload.prompt as Record<string, string>), en: `  ${(live!.payload.prompt as Record<string, string>).en.toUpperCase()}  ` } };
    const [put] = await db.sql<Array<{ enabled: boolean }>>`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, enabled, tags) VALUES ('zone_match', 'twin-0', 'easy', 'fp-twin-0', ${db.sql.json(twin as never)}, true, ARRAY['mcq']) RETURNING enabled`;
    expect(put!.enabled).toBe(false);
    for (const checker of ['fable', 'neon']) await db.sql`INSERT INTO content_checks (game, item_id, checker, model, content_hash, verdict, how) VALUES ('zone_match', 'twin-0', ${checker}, 'm', ${contentHash(twin)}, 'ok', 'known')`;
    await expect(kickOffHq.setEnabled('twin-0', true, 'Ann', contentHash(twin), await revOf('twin-0'))).rejects.toThrow('Another live question already asks the same');
    expect(await isOn('twin-0')).toBe(false);
  });
  it('takes the same answer sent twice as one, refuses a different second one, and nothing after the lease ran out', async () => {
    await contentCare.runDue();
    const [job] = await db.sql<Array<{ id: string; token: string }>>`
      UPDATE harness.jobs SET status = 'running', lease_owner = 't', lease_token = gen_random_uuid(), lease_until = now() + interval '5 min', started_at = clock_timestamp()
      WHERE id = (SELECT id FROM harness.jobs WHERE kind = 'content_check' AND status = 'queued' LIMIT 1) RETURNING id, lease_token AS token`;
    const run = async (status: string, startedEarlier = false) => (await db.sql<Array<{ id: string }>>`
      INSERT INTO harness.runs (job_id, agent_slug, provider, model, prompt_version, worker, status, started_at)
      SELECT id, agent_slug, 'test', 'gpt-6.3-astra', 't', 't', ${status}, CASE WHEN ${startedEarlier} THEN started_at - interval '1 minute' ELSE clock_timestamp() END
        FROM harness.jobs WHERE id = ${job!.id}::uuid RETURNING id`)[0]!.id;
    const doneBy = async (runId: string, items: object[]) => (await db.sql<Array<{ ok: boolean }>>`SELECT harness.content_check_done(${job!.id}::uuid, ${job!.token}::uuid, ${runId}::uuid, ${db.sql.json(items as never)}) AS ok`)[0]!.ok;
    // Only a run of this attempt that succeeded vouches for the answer: not a run still going, a failed one, an earlier
    // attempt's, or no run at all.
    expect(await doneBy('00000000-0000-4000-8000-000000000000', [])).toBe(false);
    expect(await doneBy(await run('running'), [])).toBe(false);
    expect(await doneBy(await run('failed'), [])).toBe(false);
    expect(await doneBy(await run('succeeded', true), [])).toBe(false);
    const ok = await run('succeeded');
    const done = async (items: object[]) => doneBy(ok, items);
    const one = [{ id: 'live-0', answer: 'A', verdict: 'ok', how: 'known', note: null, url: null }];
    expect(await done(one)).toBe(true);
    expect(await done(one)).toBe(true);
    expect(await done([{ ...one[0], answer: 'B' }])).toBe(false);
    await db.sql`UPDATE harness.jobs SET lease_until = now() - interval '1 second' WHERE id = ${job!.id}::uuid`;
    expect(await done(one)).toBe(false);
  });
  it('leaves alone a question somebody rewrote meanwhile, and gives up a round whose checker failed', async () => {
    await contentCare.runDue();
    await db.sql`UPDATE room_pool SET payload = jsonb_set(payload, '{correctIndex}', '3') WHERE item_id = 'live-0'`;
    await answer((_c, q) => (q.id === 'live-0' ? { wrong: true } : undefined));
    await contentCare.runDue();
    expect(await isOn('live-0')).toBe(true);
    expect((await last()).result).toMatchObject({ confirmed: 11, switchedOff: 0 });
    await db.sql`UPDATE harness.jobs SET status = 'failed', error = 'out of turns' WHERE kind = 'content_check' AND status = 'queued' AND agent_slug = 'answer-checker-codex'`;
    await contentCare.runDue();
    expect(await last()).toMatchObject({ status: 'failed', error: 'out of turns' });
    expect(await db.sql`SELECT 1 FROM harness.jobs j JOIN harness.content_rounds r ON r.id = j.content_round_id WHERE r.status = 'failed' AND j.status = 'queued'`).toHaveLength(0);
  });

  it('asks about written questions first, switches on those both agree with, and closes the request with its count', async () => {
    const mcq = await rankedRunway.ask({ categoryId: null, kind: 'mcq', wanted: 5 }, 'a test');
    const [{ t }] = await db.sql<Array<{ t: { id: string; category: { id: string }; asked: string[] } }>>`SELECT harness.content_write_take('mcq', 'a test') AS t`;
    expect(t).toMatchObject({ id: mcq.id, category: { id: CAT } });
    expect(t.asked).toHaveLength(12);
    // Only whoever took it hands in for it or gives it up.
    const stranger = randomUUID();
    expect((await db.sql`SELECT harness.content_write_submit(${t.id}, ${stranger}::uuid, 'someone', ${db.sql.json([{ difficulty: 'easy', prompt: L('Which moon club won the invented Stray Cup?'), options: OPTIONS.map(L), correctIndex: 0 }] as never)}) AS n`)[0]!.n).toBeNull();
    expect((await db.sql`SELECT harness.content_write_fail(${t.id}, ${stranger}::uuid, 'no') AS ok`)[0]!.ok).toBeNull();
    expect((await db.sql`SELECT status FROM harness.content_write_requests WHERE id = ${t.id}::uuid`)[0]!.status).toBe('writing');
    const w = (en: string, extra = {}) => ({ difficulty: 'medium', prompt: L(en), options: OPTIONS.map(L), correctIndex: 2, source: 'https://example.org/moon', ...extra });
    const [{ n }] = await db.sql<Array<{ n: number }>>`SELECT harness.content_write_submit(${t.id}, (SELECT claim FROM harness.content_write_requests WHERE id = ${t.id}::uuid), 'a writer', ${db.sql.json([
      w('Which moon club won the invented Dust Shield of 1907?'), w('Which moon club won the invented Orbit Plate of 1908?'),
      w('Which moon club won the invented Rover Bowl of 1909?', { prompt: { en: 'Which moon club won the invented Rover Bowl of 1909?' } }),
      w(t.asked[0]!),
    ] as never)}) AS n`;
    expect(n).toBe(3);
    const stat = await rankedRunway.ask({ categoryId: CAT, kind: 'stat', wanted: 2 }, 'a test');
    const [{ s }] = await db.sql<Array<{ s: { id: string } }>>`SELECT harness.content_write_take('stat', 'facts writer') AS s`;
    expect(s.id).toBe(stat.id);
    await db.sql`SELECT harness.content_write_submit(${s.id}, (SELECT claim FROM harness.content_write_requests WHERE id = ${s.id}::uuid), 'facts writer', ${db.sql.json([{ difficulty: 'hard', prompt: L('How many goals did Crater City score in the invented 1910 season?'), unit: L('goals'), value: 41, precision: 0, kind: 'season_goals', source: 'invented match data' }] as never)})`;

    await contentCare.runDue();
    const [{ asked }] = await db.sql<Array<{ asked: Array<{ id: string; candidate?: { written?: boolean; tag?: string } }> }>>`SELECT asked FROM harness.content_rounds WHERE status = 'checking'`;
    const written = asked.filter((a) => a.candidate?.written);
    // The one left in English is turned down before anyone is asked; the three others are asked first.
    expect(written.map((a) => a.candidate!.tag).sort()).toEqual(['mcq', 'mcq', 'stat']);
    expect(asked.slice(-3).every((a) => a.candidate?.written)).toBe(true);
    const doubted = written.find((a) => a.candidate!.tag === 'mcq')!.id;
    await answer((checker, q) => (q.id === doubted && checker === 'claude' ? { verdict: 'ambiguous' } : undefined));
    await contentCare.runDue();
    const items = await db.sql<Array<{ tag: string; status: string; note: string | null }>>`SELECT tag, status, note FROM harness.content_write_items ORDER BY tag, status`;
    expect(items.map((i) => `${i.tag} ${i.status}`)).toEqual(['mcq added', 'mcq turned_down', 'mcq turned_down', 'stat added']);
    expect(items.find((i) => i.status === 'turned_down' && i.note?.startsWith('Missing'))).toBeTruthy();
    const live = await db.sql<Array<{ tags: string[]; enabled: boolean }>>`SELECT p.tags, p.enabled FROM room_pool p JOIN harness.content_write_items w ON w.item_id = p.item_id`;
    expect(live.map((l) => `${l.tags[0]} ${l.enabled}`).sort()).toEqual(['mcq true', 'stat true']);
    const requests = await db.sql<Array<{ kind: string; status: string; written: number; passed: number }>>`SELECT kind, status, written, passed FROM harness.content_write_requests ORDER BY kind`;
    expect(requests).toEqual([{ kind: 'mcq', status: 'done', written: 3, passed: 1 }, { kind: 'stat', status: 'done', written: 1, passed: 1 }]);
    const { changes } = await contentCare.status();
    expect(changes.find((c) => c.action === 'added')?.reason).toBe('Written for HQ, both checkers agree with its answer');
  });

  it('never hands in a question the pool has in another category, and counts nothing the pool did not take', async () => {
    const other = '88888888-8888-4888-8888-888888888888';
    await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) VALUES ('zone_match', 'elsewhere', 'easy', 'fp-elsewhere',
      ${db.sql.json({ id: 'elsewhere', category: { ...category, id: other }, prompt: L('Which moon club won the invented Comet Jug of 1911?'), options: OPTIONS.map(L), correctIndex: 0 })}, ARRAY['mcq'])`;
    const w = (en: string) => ({ difficulty: 'medium', prompt: L(en), options: OPTIONS.map(L), correctIndex: 1, source: 'https://example.org/moon' });
    const r = await rankedRunway.ask({ categoryId: CAT, kind: 'mcq', wanted: 2 }, 'a test');
    await db.sql`SELECT harness.content_write_take('mcq', 'a test')`;
    const [{ n }] = await db.sql<Array<{ n: number }>>`SELECT harness.content_write_submit(${r.id}, (SELECT claim FROM harness.content_write_requests WHERE id = ${r.id}::uuid), 'a writer', ${db.sql.json([
      w('Which moon club won the invented Comet Jug of 1911?'), w('Which moon club won the invented Star Pail of 1912?')] as never)}) AS n`;
    expect(n).toBe(1);
    // Someone loads the same question by another way while it waits to be checked: the pool keeps theirs.
    const [{ fingerprint, payload }] = await db.sql<Array<{ fingerprint: string; payload: Record<string, unknown> }>>`SELECT fingerprint, payload FROM harness.content_write_items`;
    await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, enabled, tags) VALUES ('zone_match', 'loaded-meanwhile', 'easy', ${fingerprint}, ${db.sql.json({ ...payload, id: 'loaded-meanwhile' } as never)}, false, ARRAY['mcq'])`;
    await contentCare.runDue();
    await answer();
    await contentCare.runDue();
    expect(await db.sql`SELECT status, note FROM harness.content_write_items`).toEqual([{ status: 'turned_down', note: 'Already in the pool' }]);
    expect((await last())!.result.added).toBe(0);
    expect(await db.sql`SELECT status, passed FROM harness.content_write_requests`).toEqual([{ status: 'done', passed: 0 }]);
  });

  it('still settles a round with written questions when the writer was rolled back meanwhile', async () => {
    const r = await rankedRunway.ask({ categoryId: CAT, kind: 'mcq', wanted: 2 }, 'a test');
    await db.sql`SELECT harness.content_write_take('mcq', 'a test')`;
    const q = (en: string) => ({ difficulty: 'medium', prompt: L(en), options: OPTIONS.map(L), correctIndex: 2, source: 'https://example.org/moon' });
    await db.sql`SELECT harness.content_write_submit(${r.id}, (SELECT claim FROM harness.content_write_requests WHERE id = ${r.id}::uuid), 'a writer', ${db.sql.json([q('Which moon club won the invented Dust Shield of 1914?'), q('Which moon club won the invented Rover Bowl of 1915?')] as never)})`;
    await contentCare.runDue();
    const ids = (await db.sql<Array<{ id: string }>>`SELECT item_id AS id FROM harness.content_write_items ORDER BY item_id`).map((x) => x.id);
    await db.sql`ALTER TABLE harness.content_write_items RENAME TO content_write_items_gone`;
    try {
      await answer((checker, x) => (x.id === ids[1] && checker === 'codex' ? { skip: true } : undefined));
      await contentCare.runDue();
      expect((await last()).status).toBe('done');
      expect(await isOn(ids[0])).toBe(true);
      expect(await isOn(ids[1])).toBeUndefined();
    } finally {
      await db.sql`ALTER TABLE harness.content_write_items_gone RENAME TO content_write_items`;
    }
  });

  it('does not put back a skipped written question that reached the pool under another id meanwhile', async () => {
    const r = await rankedRunway.ask({ categoryId: CAT, kind: 'mcq', wanted: 1 }, 'a test');
    await db.sql`SELECT harness.content_write_take('mcq', 'a test')`;
    const en = 'Which moon club won the invented Nova Cup of 1913?';
    await db.sql`SELECT harness.content_write_submit(${r.id}, (SELECT claim FROM harness.content_write_requests WHERE id = ${r.id}::uuid), 'a writer', ${db.sql.json([{ difficulty: 'medium', prompt: L(en), options: OPTIONS.map(L), correctIndex: 1, source: 'https://example.org/moon' }] as never)})`;
    await contentCare.runDue();
    await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, enabled, tags) VALUES ('zone_match', 'by-hand', 'easy', 'fp-by-hand',
      ${db.sql.json({ id: 'by-hand', category, prompt: L(en), options: OPTIONS.map(L), correctIndex: 1 })}, false, ARRAY['mcq'])`;
    const [{ id }] = await db.sql<Array<{ id: string }>>`SELECT item_id AS id FROM harness.content_write_items`;
    await answer((checker, q) => (q.id === id && checker === 'codex' ? { skip: true } : undefined));
    await contentCare.runDue();
    const [w] = await db.sql<Array<{ status: string; note: string; decided: boolean }>>`SELECT status, note, decided_at IS NOT NULL AS decided FROM harness.content_write_items`;
    expect(w).toEqual({ status: 'turned_down', note: 'Already in the pool', decided: true });
  });

  it('keeps one of two hand-ins of the same wording made at the same moment, for two categories', async () => {
    const writing = async (cat: string) => (await db.sql<Array<{ id: string; claim: string }>>`
      INSERT INTO harness.content_write_requests (game, category_id, kind, wanted, status, claim, requested_by)
      VALUES ('zone_match', ${cat}, 'mcq', 1, 'writing', gen_random_uuid(), 'a test') RETURNING id, claim`)[0]!;
    const [a, b] = [await writing(CAT), await writing('11111111-2222-4333-8444-555555555555')];
    const item = [{ difficulty: 'medium', prompt: L('Which moon club won the invented Twin Comet Cup of 1912?'), options: OPTIONS.map(L), correctIndex: 1, source: 'https://stats.moonleague.org/moon' }];
    // A second connection: the two hand-ins really run at once.
    const other = postgres(url!, { max: 1, onnotice: () => undefined });
    try {
      const kept = await Promise.all([
        db.sql<Array<{ n: number | null }>>`SELECT harness.content_write_submit(${a.id}, ${a.claim}, 'writer a', ${db.sql.json(item as never)}) AS n`,
        // The same wording with other spacing around and inside it: one wording all the same.
        other<Array<{ n: number | null }>>`SELECT harness.content_write_submit(${b.id}, ${b.claim}, 'writer b', ${other.json([{ ...item[0], prompt: { ...item[0]!.prompt, en: '  Which moon club won the  invented Twin Comet Cup of 1912? ' } }] as never)}) AS n`,
      ]);
      expect(kept.map((k) => k[0]!.n).sort()).toEqual([0, 1]);
      expect(await db.sql`SELECT 1 FROM harness.content_write_items`).toHaveLength(1);
    } finally {
      await other.end();
    }
  });

  it('takes the same HQ click twice as one request, even after a writer took it', async () => {
    const key = randomUUID();
    const first = await rankedRunway.ask({ categoryId: null, kind: 'stat', wanted: 5, requestKey: key }, 'the owner');
    // Taken by the facts writer, the way it really takes one: the thinnest category is filled in.
    const [taken] = await db.sql<Array<{ r: { category: { id: string } } | null }>>`SELECT harness.content_write_take_stat('facts writer') AS r`;
    expect(taken!.r?.category.id).toBe(CAT);
    const again = await rankedRunway.ask({ categoryId: null, kind: 'stat', wanted: 5, requestKey: key }, 'the owner');
    expect(again.id).toBe(first.id);
    // The same key with another request is refused, never taken as that one.
    await expect(rankedRunway.ask({ categoryId: null, kind: 'stat', wanted: 20, requestKey: key }, 'the owner')).rejects.toThrow(/another request/);
    await expect(rankedRunway.ask({ categoryId: CAT, kind: 'stat', wanted: 5, requestKey: key }, 'the owner')).rejects.toThrow(/another request/);
    expect(await db.sql`SELECT 1 FROM harness.content_write_requests`).toHaveLength(1);
  });

  it('reads no more of a hand-in than was asked for, and takes nothing back from a writer whose lease ran out', async () => {
    const [req] = await db.sql<Array<{ id: string; claim: string }>>`
      INSERT INTO harness.content_write_requests (game, category_id, kind, wanted, status, claim, requested_by)
      VALUES ('zone_match', ${CAT}, 'mcq', 2, 'writing', gen_random_uuid(), 'a test') RETURNING id, claim`;
    const many = Array.from({ length: 5 }, (_, n) => ({ difficulty: 'medium', prompt: L(`Which moon club won the invented Lantern Cup number ${n} of ${'abcde'[n]!.repeat(4)}?`), options: OPTIONS.map(L), correctIndex: 1, source: 'https://stats.moonleague.org/moon' }));
    const [{ n }] = await db.sql<Array<{ n: number }>>`SELECT harness.content_write_submit(${req!.id}, ${req!.claim}, 'writer', ${db.sql.json(many as never)}) AS n`;
    expect(n).toBe(2);
    const [job] = await db.sql<Array<{ id: string; lease_token: string }>>`
      INSERT INTO harness.content_write_requests (game, category_id, kind, wanted, status, claim, requested_by)
      VALUES ('zone_match', ${CAT}, 'mcq', 1, 'writing', gen_random_uuid(), 'a test')
      RETURNING id AS id, claim AS lease_token`;
    const [j] = await db.sql<Array<{ id: string; lease_token: string }>>`
      INSERT INTO harness.jobs (kind, agent_slug, write_request_id, status, lease_token, lease_until, input)
      VALUES ('content_write', 'kickoff-writer', ${job!.id}::uuid, 'running', gen_random_uuid(), clock_timestamp() + interval '1 second', '{}'::jsonb)
      RETURNING id, lease_token`;
    const one = [{ ...many[0]!, prompt: L('Which moon club won the invented Ember Cup of 1913?') }];
    // Another hand-in holds this wording until the lease is over.
    const other = postgres(url!, { max: 1, onnotice: () => undefined });
    try {
      const held = other.begin(async (t) => {
        await t`SELECT pg_advisory_xact_lock(hashtext('content_write_wording:' || public.zone_prompt_key(${one[0]!.prompt.en})))`;
        await t`SELECT pg_sleep(1.5)`;
      });
      await new Promise((r) => setTimeout(r, 200));
      await expect(db.sql`SELECT harness.content_write_done(${j!.id}::uuid, ${j!.lease_token}::uuid, 'm', ${db.sql.json(one as never)})`).rejects.toThrow(/lease ran out/);
      await held;
      expect(await db.sql`SELECT 1 FROM harness.content_write_items WHERE request_id = ${job!.id}::uuid`).toHaveLength(0);
    } finally {
      await other.end();
    }
  });

  it('counts a question that went live for a request that failed meanwhile, keeping it failed', async () => {
    const [r] = await db.sql<Array<{ id: string }>>`INSERT INTO harness.content_write_requests (game, category_id, kind, wanted, status, note, requested_by)
      VALUES ('zone_match', ${CAT}, 'mcq', 1, 'failed', 'The writer gave up', 'a test') RETURNING id`;
    await db.sql`INSERT INTO harness.content_write_items (game, item_id, request_id, tag, difficulty, fingerprint, payload, writer, status)
      VALUES ('zone_match', 'zq-late', ${r!.id}, 'mcq', 'easy', 'fp-late', '{}', 'a writer', 'added')`;
    await contentCare.runDue();
    await answer();
    await contentCare.runDue();
    expect((await db.sql`SELECT status, passed, note FROM harness.content_write_requests WHERE id = ${r!.id}`)[0]).toEqual({ status: 'failed', passed: 1, note: 'The writer gave up' });
  });

  it('does not list a retired category among the thinnest parts to write for', async () => {
    const gone = { id: '99999999-8888-4777-8666-555555555555', name: L('Retired League') };
    await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, enabled, tags)
      VALUES ('zone_match', 'gone-0', 'easy', 'fp-gone-0', ${db.sql.json({ id: 'gone-0', category: gone, prompt: L('Which moon club won the invented Dusk Cup of 1911?'), options: OPTIONS.map(L), correctIndex: 1 })}, false, ARRAY['mcq'])`;
    const kickOff = (await rankedRunway.get()).games.find((g) => g.key === 'zone-match')!;
    expect(kickOff.thinnest.map((t) => t.id)).not.toContain(gone.id);
    expect(kickOff.thinnest.map((t) => t.id)).toContain(CAT);
  });

  it('never queues a writer job for a number request', async () => {
    const [r] = await db.sql<Array<{ id: string }>>`INSERT INTO harness.content_write_requests (game, category_id, kind, wanted, requested_by) VALUES ('zone_match', ${CAT}, 'stat', 1, 'a test') RETURNING id`;
    await expect(db.sql`INSERT INTO harness.jobs (kind, agent_slug, write_request_id, input) VALUES ('content_write', (SELECT slug FROM harness.agents LIMIT 1), ${r!.id}, '{}')`)
      .rejects.toThrow('four-option request only');
  });

  it('closes the round under way when the daily check is switched off, in the same step', async () => {
    await contentCare.runDue();
    expect(await db.sql`SELECT 1 FROM harness.content_rounds WHERE status = 'checking'`).toHaveLength(1);
    await contentCare.switchOn(false, 'a test');
    expect(await db.sql`SELECT 1 FROM harness.content_rounds WHERE status = 'checking'`).toHaveLength(0);
    expect(await last()).toMatchObject({ status: 'failed', error: 'the daily check was switched off while this round was under way' });
    expect(await db.sql`SELECT 1 FROM harness.jobs WHERE kind = 'content_check' AND status IN ('queued', 'running')`).toHaveLength(0);
    await contentCare.switchOn(true, 'a test');
  });

  it('closes a request whose writer went quiet, but not one whose job is still running', async () => {
    const a = await rankedRunway.ask({ categoryId: CAT, kind: 'stat', wanted: 2 }, 'a test');
    const b = await rankedRunway.ask({ categoryId: CAT, kind: 'mcq', wanted: 2 }, 'a test');
    await db.sql`SELECT harness.content_write_take('stat', 'facts writer')`;
    await contentWriter.runDue();
    await db.sql`UPDATE harness.jobs SET status = 'running', lease_owner = 't', lease_token = gen_random_uuid(), lease_until = now() + interval '5 min' WHERE write_request_id = ${b.id}`;
    await db.sql`UPDATE harness.content_write_requests SET updated_at = now() - interval '13 hours'`;
    await contentWriter.runDue();
    const rows = await db.sql<Array<{ id: string; status: string }>>`SELECT id, status FROM harness.content_write_requests`;
    expect(rows.find((x) => x.id === a.id)!.status).toBe('failed');
    expect(rows.find((x) => x.id === b.id)!.status).toBe('writing');
  });

  it('closes a writer job that waited too long for a writer, so the next request gets one', async () => {
    const a = await rankedRunway.ask({ categoryId: CAT, kind: 'mcq', wanted: 2 }, 'a test');
    const b = await rankedRunway.ask({ categoryId: null, kind: 'mcq', wanted: 3 }, 'a test');
    await contentWriter.runDue();
    await db.sql`UPDATE harness.jobs SET created_at = now() - interval '13 hours' WHERE write_request_id = ${a.id}`;
    await contentWriter.runDue();
    await contentWriter.runDue();
    const rows = await db.sql<Array<{ id: string; status: string; note: string }>>`SELECT id, status, note FROM harness.content_write_requests`;
    expect(rows.find((x) => x.id === a.id)).toMatchObject({ status: 'failed', note: expect.stringContaining('No writer was free') });
    expect(rows.find((x) => x.id === b.id)!.status).toBe('writing');
  });

  it('closes written questions the daily check never got to, and the daily writer keeps to the shared limit', async () => {
    const a = await rankedRunway.ask({ categoryId: CAT, kind: 'mcq', wanted: 2 }, 'a test');
    // Handed in 8 days ago; the daily check touched the request since (updated_at now): that must not keep it open.
    await db.sql`UPDATE harness.content_write_requests SET status = 'checking', updated_at = now() WHERE id = ${a.id}`;
    await db.sql`INSERT INTO harness.content_write_items (game, item_id, request_id, tag, difficulty, fingerprint, payload, writer, created_at)
      VALUES ('zone_match', 'zq-stale', ${a.id}, 'mcq', 'easy', 'fp-stale', '{}'::jsonb, 'w', now() - interval '8 days')`;
    const idle = await rankedRunway.ask({ categoryId: CAT, kind: 'stat', wanted: 1 }, 'a test');
    await db.sql`UPDATE harness.content_write_requests SET requested_at = now() - interval '8 days' WHERE id = ${idle.id}`;
    await contentWriter.runDue();
    expect((await db.sql`SELECT status, note FROM harness.content_write_requests WHERE id = ${a.id}`)[0]).toMatchObject({ status: 'failed', note: expect.stringContaining('within 7 days') });
    expect((await db.sql`SELECT status FROM harness.content_write_items WHERE item_id = 'zq-stale'`)[0]!.status).toBe('turned_down');
    expect((await db.sql`SELECT status, note FROM harness.content_write_requests WHERE id = ${idle.id}`)[0]).toMatchObject({ status: 'failed', note: expect.stringContaining('No writer took it') });
    for (let i = 0; i < 10; i += 1) await db.sql`INSERT INTO harness.content_write_requests (game, category_id, kind, wanted, requested_by) VALUES ('zone_match', ${CAT}, 'stat', 1, ${`p${i}`})`;
    await contentWriter.switchOn(true, 'a test');
    await contentWriter.runDue();
    expect((await db.sql`SELECT 1 FROM harness.content_write_requests WHERE requested_by <> 'a test' AND requested_by NOT LIKE 'p%'`)).toHaveLength(0);
  });

  it('after an 8-day rollback, restored open requests carry on instead of expiring on the first step', async () => {
    const checking = await rankedRunway.ask({ categoryId: CAT, kind: 'mcq', wanted: 2 }, 'a test');
    const waiting = await rankedRunway.ask({ categoryId: CAT, kind: 'stat', wanted: 1 }, 'a test');
    // As the export left them: handed in / asked for 9 days ago, the feature gone for 8 of them.
    await db.sql`UPDATE harness.content_write_requests SET status = 'checking', updated_at = now() - interval '9 days' WHERE id = ${checking.id}`;
    await db.sql`UPDATE harness.content_write_requests SET requested_at = now() - interval '9 days', updated_at = now() - interval '9 days' WHERE id = ${waiting.id}`;
    await db.sql`INSERT INTO harness.content_write_items (game, item_id, request_id, tag, difficulty, fingerprint, payload, writer, created_at)
      VALUES ('zone_match', 'zq-resumed', ${checking.id}, 'mcq', 'easy', 'fp-resumed', '{}'::jsonb, 'w', now() - interval '9 days')`;
    // The runbook's last restore line.
    await db.sql`UPDATE harness.content_write_requests SET resumed_at = now() WHERE status IN ('waiting', 'checking')`;
    await contentWriter.runDue();
    const status = async (id: string) => (await db.sql<Array<{ status: string }>>`SELECT status FROM harness.content_write_requests WHERE id = ${id}`)[0]!.status;
    expect(await status(checking.id)).toBe('checking');
    expect(['waiting', 'writing']).toContain(await status(waiting.id));
    expect((await db.sql`SELECT status FROM harness.content_write_items WHERE item_id = 'zq-resumed'`)[0]!.status).toBe('waiting');
    expect((await db.sql`SELECT requested_at < now() - interval '8 days' AS kept FROM harness.content_write_requests WHERE id = ${waiting.id}`)[0]!.kept).toBe(true);
    // Their 7 days run from the restore.
    await db.sql`UPDATE harness.content_write_requests SET resumed_at = now() - interval '8 days'`;
    await db.sql`UPDATE harness.content_write_requests SET status = 'waiting', claim = NULL WHERE id = ${waiting.id}`;
    await db.sql`UPDATE harness.jobs SET status = 'cancelled' WHERE write_request_id = ${waiting.id}`;
    await contentWriter.runDue();
    expect(await status(checking.id)).toBe('failed');
    expect(await status(waiting.id)).toBe('failed');
  });

  it('gives four-option requests to the writer agent one at a time, closes a failed one, and asks every day only when on', async () => {
    await rankedRunway.ask({ categoryId: CAT, kind: 'mcq', wanted: 4 }, 'a test');
    await rankedRunway.ask({ categoryId: null, kind: 'mcq', wanted: 6 }, 'a test');
    await Promise.all([contentWriter.runDue(), contentWriter.runDue()]);
    const jobs = await db.sql<Array<{ id: string; input: { wanted: number; category: { id: string }; asked: string[] } }>>`SELECT id, input FROM harness.jobs WHERE kind = 'content_write'`;
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.input).toMatchObject({ wanted: 4, category: { id: CAT } });
    expect(JSON.stringify(jobs[0]!.input)).not.toMatch(/correctIndex/);
    await db.sql`UPDATE harness.jobs SET status = 'failed', error = 'out of turns', finished_at = now() WHERE id = ${jobs[0]!.id}`;
    await contentWriter.runDue();
    const requests = await db.sql<Array<{ wanted: number; status: string; note: string }>>`SELECT wanted, status, note FROM harness.content_write_requests ORDER BY requested_at`;
    expect(requests.map((r) => r.status)).toEqual(['failed', 'writing']);
    expect(requests[0]!.note).toContain('out of turns');
    expect(await db.sql`SELECT 1 FROM harness.content_write_requests WHERE requested_by = 'daily writer'`).toHaveLength(0);
    await contentWriter.switchOn(true, 'a test');
    // Nothing is asked for while the daily check that would check it is off.
    await contentCare.switchOn(false, 'a test');
    await contentWriter.runDue();
    expect(await db.sql`SELECT 1 FROM harness.content_write_requests WHERE requested_by = 'daily writer'`).toHaveLength(0);
    await contentCare.switchOn(true, 'a test');
    await db.sql`DELETE FROM harness.content_fact_stock`;
    await db.sql`SELECT harness.content_write_stock('a test', ${db.sql.json({ built: new Date(Date.now() - 3_600_000).toISOString().replace(/\.\d+Z$/, 'Z'), wordable: 5, left: 5, sources: [], categories: [{ category: CAT, facts: 5, wordable: 5, inPool: 0, left: 5 }] })})`;
    await contentWriter.runDue(); await contentWriter.runDue();
    expect((await db.sql<Array<{ kind: string }>>`SELECT kind FROM harness.content_write_requests WHERE requested_by = 'daily writer' ORDER BY kind`).map((r) => r.kind)).toEqual(['mcq', 'stat']);
  });

  it('asks every day for number questions in every category with facts left, apart from HQ\'s limit', async () => {
    const OTHER = '66666666-6666-4666-8666-666666666666';
    const GONE = '55555555-5555-4555-8555-555555555555';
    await db.sql`DELETE FROM harness.content_fact_stock`;
    await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, tags, payload)
      VALUES ('zone_match', 'zq-other', 'easy', 'fp-other', ARRAY['mcq'], ${db.sql.json({ category: { id: OTHER } })})`;
    let minutes = 30;
    const stock = (left: Record<string, number>) => db.sql`SELECT harness.content_write_stock('a test', ${db.sql.json({
      built: new Date(Date.now() - (minutes -= 5) * 60_000).toISOString().replace(/\.\d+Z$/, 'Z'), wordable: 30, left: 30, sources: [],
      categories: Object.entries(left).map(([category, n]) => ({ category, facts: 10, wordable: 10, inPool: 0, left: n })) })})`;
    // GONE has facts but no live questions in Kick Off: not asked for.
    await stock({ [CAT]: 4, [OTHER]: 7, [GONE]: 9 });
    await db.sql`UPDATE harness.policies SET value = '{"mcq": 0, "stat": 9}'::jsonb WHERE key = 'content_write.zone_match.per_day'`;
    try {
      await contentWriter.switchOn(true, 'a test');
      for (let i = 0; i < 10; i += 1) await db.sql`INSERT INTO harness.content_write_requests (game, category_id, kind, wanted, requested_by) VALUES ('zone_match', NULL, 'mcq', 1, ${`p${i}`})`;
      await contentWriter.runDue(); await contentWriter.runDue();
      const daily = async () => db.sql<Array<{ category_id: string; kind: string; wanted: number }>>`SELECT category_id, kind, wanted FROM harness.content_write_requests
        WHERE requested_by = 'daily writer' ORDER BY category_id`;
      // One a category a day, at most 3 each, even with 10 requests from HQ open.
      expect(await daily()).toEqual([{ category_id: OTHER, kind: 'stat', wanted: 3 }, { category_id: CAT, kind: 'stat', wanted: 3 }]);
      // Nor do the daily writer's requests use up HQ's limit.
      await db.sql`DELETE FROM harness.content_write_requests WHERE requested_by LIKE 'p%'`;
      for (let i = 0; i < 9; i += 1) await db.sql`INSERT INTO harness.content_write_requests (game, category_id, kind, wanted, requested_by) VALUES ('zone_match', NULL, 'mcq', 1, ${`p${i}`})`;
      await expect(rankedRunway.ask({ categoryId: CAT, kind: 'mcq', wanted: 1 }, 'a test')).resolves.toBeTruthy();
      // The next day: a category whose request is still open, or with no facts left, is not asked again.
      await db.sql`UPDATE harness.content_write_requests SET requested_at = requested_at - interval '1 day' WHERE requested_by = 'daily writer'`;
      await db.sql`UPDATE harness.content_write_requests SET status = 'done', finished_at = now() WHERE requested_by = 'daily writer' AND category_id = ${CAT}`;
      await stock({ [CAT]: 0, [OTHER]: 7 });
      await contentWriter.runDue();
      expect((await daily()).filter((r) => r.category_id === CAT)).toHaveLength(1);
      expect((await daily()).filter((r) => r.category_id === OTHER)).toHaveLength(1);
      await stock({ [CAT]: 2, [OTHER]: 7 });
      await contentWriter.runDue();
      expect((await daily()).filter((r) => r.category_id === CAT)).toHaveLength(2);
    } finally {
      await db.sql`UPDATE harness.policies SET value = '{"mcq": 10, "stat": 1}'::jsonb WHERE key = 'content_write.zone_match.per_day'`;
    }
  });

  it('asks only for categories whose counted facts are not handed in yet, and no more than the daily check can take', async () => {
    const OTHER = '66666666-6666-4666-8666-666666666666';
    await db.sql`DELETE FROM harness.content_fact_stock`;
    await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, tags, payload)
      VALUES ('zone_match', 'zq-other', 'easy', 'fp-other', ARRAY['mcq'], ${db.sql.json({ category: { id: OTHER } })})`;
    const hash = async (w: string) => (await db.sql<Array<{ k: string }>>`SELECT left(md5(zone_prompt_key(${w})), 12) AS k`)[0]!.k;
    // Both categories' only unused fact was handed in for OTHER already: only CAT is asked for.
    const done = await rankedRunway.ask({ categoryId: OTHER, kind: 'stat', wanted: 1 }, 'a test');
    await db.sql`UPDATE harness.content_write_requests SET status = 'done', finished_at = now() WHERE id = ${done.id}`;
    await db.sql`INSERT INTO harness.content_write_items (game, item_id, request_id, tag, difficulty, fingerprint, payload, writer)
      VALUES ('zone_match', 'zs-handed', ${done.id}, 'stat', 'easy', 'fp-handed', ${db.sql.json({ prompt: { en: 'Moons of the planet: Zorblax?' }, category: { id: OTHER } })}, 'w')`;
    await db.sql`SELECT harness.content_write_stock('a test', ${db.sql.json({
      built: new Date(Date.now() - 600_000).toISOString().replace(/\.\d+Z$/, 'Z'), wordable: 2, left: 2, sources: [],
      unused: [{ k: await hash('Moons of the planet: Zorblax?'), c: [OTHER] }, { k: await hash('Rings of the planet: Quux?'), c: [CAT] }],
      categories: [{ category: CAT, facts: 1, wordable: 1, inPool: 0, left: 1 }, { category: OTHER, facts: 1, wordable: 1, inPool: 0, left: 1 }] })})`;
    await db.sql`UPDATE harness.policies SET value = '{"mcq": 0, "stat": 1}'::jsonb WHERE key = 'content_write.zone_match.per_day'`;
    // A check budget of 4 a day takes no written question (its round keeps 2 places for rechecks): nothing is asked for.
    await db.sql`UPDATE harness.policies SET value = '4'::jsonb WHERE key = 'content_check.zone_match.per_day'`;
    try {
      await contentWriter.switchOn(true, 'a test');
      await contentWriter.runDue();
      expect(await db.sql`SELECT 1 FROM harness.content_write_requests WHERE requested_by = 'daily writer'`).toHaveLength(0);
      await db.sql`UPDATE harness.policies SET value = '6'::jsonb WHERE key = 'content_check.zone_match.per_day'`;
      await contentWriter.runDue();
      expect((await db.sql<Array<{ category_id: string }>>`SELECT category_id FROM harness.content_write_requests WHERE requested_by = 'daily writer'`).map((r) => r.category_id)).toEqual([CAT]);
    } finally {
      await db.sql`UPDATE harness.policies SET value = '{"mcq": 10, "stat": 1}'::jsonb WHERE key = 'content_write.zone_match.per_day'`;
      await db.sql`UPDATE harness.policies SET value = '100'::jsonb WHERE key = 'content_check.zone_match.per_day'`;
    }
  });

  it('asks the writer for nothing while the daily check cannot run, and says why', async () => {
    await contentWriter.switchOn(true, 'a test');
    await db.sql`UPDATE harness.settings SET paused = true`;
    try {
      await contentWriter.runDue();
      expect(await db.sql`SELECT 1 FROM harness.content_write_requests WHERE requested_by = 'daily writer'`).toHaveLength(0);
      expect(await contentWriter.status()).toMatchObject({ checkOn: false, checkWhy: 'the agents are paused' });
      await db.sql`UPDATE harness.settings SET paused = false`;
      await db.sql`UPDATE harness.agents SET status = 'paused' WHERE slug = 'answer-checker-claude'`;
      await contentWriter.runDue();
      expect(await db.sql`SELECT 1 FROM harness.content_write_requests WHERE requested_by = 'daily writer'`).toHaveLength(0);
      expect(await contentWriter.status()).toMatchObject({ checkOn: false, checkWhy: 'a checker agent is not active' });
    } finally {
      await db.sql`UPDATE harness.settings SET paused = false`;
      await db.sql`UPDATE harness.agents SET status = 'active' WHERE slug = 'answer-checker-claude'`;
    }
  });

  it('takes a second Claude model while Codex is away: it confirms, but switches nothing off', async () => {
    await contentCare.runDue();
    const real = model;
    model = (checker) => (checker === 'codex' ? 'claude-sonnet-5-6' : 'claude-opus-5-6');
    try {
      await answer((_checker, q) => (q.id === 'live-1' ? { wrong: true } : undefined));
      await contentCare.runDue();
    } finally { model = real; }
    expect(await last()).toMatchObject({ status: 'done', result: expect.objectContaining({ switchedOff: 0, secondLook: 1 }) });
    expect((await last()).result.confirmed).toBeGreaterThan(0);
    expect(await isOn('live-1')).toBe(true);
  });

  it('keeps what Codex said against a live question when a second Claude finds it right', async () => {
    const [{ payload }] = await db.sql<Array<{ payload: Record<string, unknown> }>>`SELECT payload FROM room_pool WHERE item_id = 'live-1'`;
    await db.sql`INSERT INTO content_checks (game, item_id, checker, model, content_hash, verdict, how, note) VALUES ('zone_match', 'live-1', 'codex', 'gpt-6.3-astra', ${contentHash(payload)}, 'other_answer', 'web', 'Lyra won it')
      ON CONFLICT (game, item_id, checker) DO UPDATE SET model = EXCLUDED.model, content_hash = EXCLUDED.content_hash, verdict = EXCLUDED.verdict, note = EXCLUDED.note`;
    const said = () => db.sql`SELECT model, verdict, note FROM content_checks WHERE item_id = 'live-1' AND checker = 'codex'`;
    await contentCare.runDue();
    const real = model;
    model = (checker) => (checker === 'codex' ? 'claude-sonnet-5-6' : 'claude-opus-5-6');
    try { await answer(() => undefined); await contentCare.runDue(); } finally { model = real; }
    expect(await last()).toMatchObject({ status: 'done', result: expect.objectContaining({ secondLook: 1 }) });
    expect(await said()).toMatchObject([{ model: 'gpt-6.3-astra', verdict: 'other_answer', note: 'Lyra won it' }]);
    // Codex itself may change its mind.
    await contentCare.runDue();
    await answer(() => undefined);
    await contentCare.runDue();
    expect(await said()).toMatchObject([{ verdict: 'ok' }]);
  });

  it('changes nothing when both checkers ran on one model', async () => {
    await contentCare.runDue();
    const real = model;
    model = () => 'claude-opus-5-5';
    try {
      await answer((checker, q) => (q.id === 'live-1' ? { wrong: true } : undefined));
      await contentCare.runDue();
    } finally { model = real; }
    expect(await last()).toMatchObject({ status: 'failed', error: expect.stringContaining('two different model families') });
    expect(await isOn('live-1')).toBe(true);
  });

  it('shows the nightly count of number facts in HQ, keeping only counts and never an older count', async () => {
    await db.sql`DELETE FROM harness.content_fact_stock`;
    const OTHER = '66666666-6666-4666-8666-666666666666';
    const report = (built: string, left: number) => ({
      built, wordable: 45, left: left + 5, sources: [{ name: 'moon-db', version: 'v9', loaded: built, extra: 'dropped' }],
      categories: [
        { category: CAT, facts: 50, wordable: 40, inPool: 10, left, answer: 'dropped' },
        { category: OTHER, facts: 9, wordable: 9, inPool: 0, left: 9 },
        { category: 'not a category', facts: 1, wordable: 1, inPool: 0, left: 1 },
        { category: CAT, facts: '12; DROP', wordable: 1, inPool: 0, left: 1 }],
    });
    const ago = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString().replace(/\.\d+Z$/, 'Z');
    const built = ago(2);
    await db.sql`SELECT harness.content_write_stock('a test', ${db.sql.json(report(built, 22))})`;
    await db.sql`SELECT harness.content_write_stock('a test', ${db.sql.json(report(ago(26), 99))})`;
    // A count without a real time, or from the future, is refused and the last one stays.
    for (const bad of ['infinity', 'tomorrow', ago(-2), ago(24 * 40), '']) {
      await expect(db.sql`SELECT harness.content_write_stock('a test', ${db.sql.json(report(bad, 1))})`).rejects.toThrow(/time/);
    }
    const [kept] = await db.sql<Array<{ report: unknown }>>`SELECT report FROM harness.content_fact_stock`;
    expect(kept!.report).toEqual({ writer: 'a test', wordable: 45, left: 27, unused: null, sources: [{ name: 'moon-db', version: 'v9', loaded: built }],
      categories: [{ category: CAT, facts: 50, wordable: 40, inPool: 10, left: 22 }, { category: OTHER, facts: 9, wordable: 9, inPool: 0, left: 9 }] });
    // Handed in by the facts writer since the count: 3 number questions of the category, whatever became of them.
    const r = await rankedRunway.ask({ categoryId: CAT, kind: 'stat', wanted: 3 }, 'a test');
    for (const [n, status] of [[0, 'waiting'], [1, 'added'], [2, 'turned_down']] as const) {
      await db.sql`INSERT INTO harness.content_write_items (game, item_id, request_id, tag, difficulty, fingerprint, payload, writer, status)
        VALUES ('zone_match', ${`w-${n}`}, ${r.id}, 'stat', 'easy', ${`wf-${n}`}, ${db.sql.json({ category, prompt: L(`How many invented moon goals ${n}?`), value: n })}, 'a test', ${status})`;
    }
    const row = (await rankedRunway.get()).games.find((g) => g.key === 'zone-match')!;
    // The other category has nothing live in Kick Off, so it is not part of the stock.
    // Totals as counted once across categories, less what was handed in since.
    expect(row.facts).toEqual({ built: new Date(built).toISOString(), total: 45, left: 24, thin: [{ id: CAT, name: 'Moon League', left: 19 }], sources: [{ name: 'moon-db', version: 'v9' }] });
  });

  it('takes exactly what the writer handed in off the count of what is left, once, in every category it serves', async () => {
    await db.sql`DELETE FROM harness.content_fact_stock`;
    // As zone_prompt_key words it (NFC, spaces collapsed, trimmed, lower case), as facts_status.py hashes it.
    const k = (en: string) => createHash('md5').update(en.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase()).digest('hex').slice(0, 12);
    const words = ['How many invented moon goals did Crater City score in 1801?', 'How many invented moon goals did Dust United score in 1801?',
      'How many invented moon caps did Rover FC win in 1801?'];
    const built = new Date(Date.now() - 3_600_000).toISOString().replace(/\.\d+Z$/, 'Z');
    await db.sql`SELECT harness.content_write_stock('a test', ${db.sql.json({ built, wordable: 3, left: 3, sources: [],
      categories: [{ category: CAT, facts: 3, wordable: 3, inPool: 0, left: 3 }],
      unused: [{ k: k(words[0]!), c: [CAT] }, { k: k(words[1]!), c: [CAT, '66666666-6666-4666-8666-666666666666'] }, { k: k(words[2]!), c: [CAT] },
        { k: 'not a hash', c: [CAT] }, { k: k('x'), c: ['not a category'] }] })})`;
    // Handed in: one of the counted wordings (any status), and one the count never had (already in the pool file).
    const r = await rankedRunway.ask({ categoryId: CAT, kind: 'stat', wanted: 2 }, 'a test');
    for (const [n, en] of [[0, words[1]!], [1, 'How many invented moon goals were in the pool file already?']] as const) {
      await db.sql`INSERT INTO harness.content_write_items (game, item_id, request_id, tag, difficulty, fingerprint, payload, writer, status)
        VALUES ('zone_match', ${`u-${n}`}, ${r.id}, 'stat', 'easy', ${`uf-${n}`}, ${db.sql.json({ category, prompt: { ...L(en), en }, value: n })}, 'a test', 'added')`;
    }
    let row = (await rankedRunway.get()).games.find((g) => g.key === 'zone-match')!;
    expect(row.facts).toMatchObject({ total: 3, left: 2, thin: [{ id: CAT, left: 2 }] });
    // A wording in the pool, switched off and of another kind, spaced and cased otherwise: submission refuses it, so it is not left.
    const spaced = `  ${words[2]!.toUpperCase().replace(/ /g, '   ')} `;
    await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags, enabled) VALUES ('zone_match', 'retired-x', 'easy', 'fp-retired-x',
      ${db.sql.json({ id: 'retired-x', category, prompt: { ...L('x'), en: spaced }, options: OPTIONS.map(L), correctIndex: 0 })}, ARRAY['mcq'], false)`;
    row = (await rankedRunway.get()).games.find((g) => g.key === 'zone-match')!;
    expect(row.facts).toMatchObject({ left: 1, thin: [{ id: CAT, left: 1 }] });
    // A count too big to keep whole is refused, and the last one stays.
    await expect(db.sql`SELECT harness.content_write_stock('a test', ${db.sql.json({ built, categories: [], unused: Array.from({ length: 50001 }, () => ({ k: k('y'), c: [CAT] })) })})`).rejects.toThrow(/more than 50000/);
    await expect(db.sql`SELECT harness.content_write_stock('a test', ${db.sql.json({ built, categories: Array.from({ length: 301 }, () => ({ category: CAT, facts: 1, wordable: 1, inPool: 0, left: 1 })) })})`).rejects.toThrow(/more categories or sources/);
    await expect(db.sql`SELECT harness.content_write_stock('a test', ${db.sql.json({ built, categories: [], unused: [{ k: k('y'), c: Array.from({ length: 21 }, () => CAT) }] })})`).rejects.toThrow(/more categories or sources/);
    expect((await rankedRunway.get()).games.find((g) => g.key === 'zone-match')!.facts).toMatchObject({ left: 1 });
  });

  it('does nothing while it is switched off', async () => {
    await contentCare.switchOn(false, 'a test');
    await contentCare.runDue();
    expect(await db.sql`SELECT 1 FROM harness.content_rounds`).toHaveLength(0);
  });
});
