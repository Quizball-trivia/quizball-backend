import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { seenOf } from './desk-line.js';

// Approve and Reject on the local desk decide what a country's daily may be filled with, each country for itself.

const TEST_DB = process.env.DESK_HOME_TEST_DATABASE_URL;
if (TEST_DB) {
  const url = new URL(TEST_DB);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || !/^\/quizball_room_test_[a-z0-9_]+$/.test(url.pathname) || url.search) throw new Error('Refused: not a throwaway quizball_room_test_ database on this machine');
  process.env.DATABASE_URL = TEST_DB;
}

const TATO = { id: '00000000-0000-4000-8000-00000000d001', name: 'Tarn Editor', isAdmin: false };
const OTHER = { id: '00000000-0000-4000-8000-00000000d002', name: 'Orvel Editor', isAdmin: false };

(TEST_DB ? describe : describe.skip)('what a country\'s daily may be filled with', () => {
  let sql: typeof import('../../src/db/index.js').sql;
  let desk: typeof import('../../src/modules/harness/harness.local-desk.js').localDesk;
  const category = randomUUID();

  beforeAll(async () => {
    ({ sql } = await import('../../src/db/index.js'));
    ({ localDesk: desk } = await import('../../src/modules/harness/harness.local-desk.js'));
    await sql`INSERT INTO categories (id, slug, name, is_active) VALUES (${category}, 'tarnwick-home', '{"en": "Tarnwick"}', true)`;
    await sql`INSERT INTO harness.policies (key, value) VALUES ('local_desk.on', 'true') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  });
  beforeEach(async () => { await sql`TRUNCATE harness.local_desk_cards, harness.local_desk_summaries, harness.local_desk_decisions, harness.local_desk_fact_flags, harness.home_item_checks, harness.content_marks, daily_home_items, question_payloads, questions CASCADE`; });
  afterAll(async () => (await import('../../src/db/index.js')).disconnectDb());

  /** Checked in every way and ready, in each of these countries, with its card on the desk. */
  const ready = async (...markets: string[]) => {
    const text = { heading: 'Money Drop', prompt: 'By which name do fans of Tarnwick know Arlan Moss?', options: ['The Miller', 'The Ferryman'], expected: 'The Miller' };
    const [{ id }] = await sql<Array<{ id: string }>>`INSERT INTO questions (category_id, type, difficulty, status, visibility, ranked_eligible, prompt) VALUES (${category}, 'mcq_single', 'easy', 'published', 'public', true, ${sql.json({ en: text.prompt })}) RETURNING id`;
    await sql`INSERT INTO question_payloads (question_id, payload) VALUES (${id}, ${sql.json({ type: 'mcq_single', options: text.options.map((en, i) => ({ id: randomUUID(), text: { en }, is_correct: i === 0 })) })})`;
    for (const market of markets) {
      await sql`INSERT INTO daily_home_items (challenge_type, market, question_id, why, ready_at) VALUES ('moneyDrop', ${market}, ${id}, 'About Tarnwick', now())`;
      await sql`INSERT INTO harness.local_desk_cards (challenge_type, market, question_id, difficulty, all_passed, preview_en, preview_ka, proof) VALUES ('moneyDrop', ${market}, ${id}, 'easy', true, (SELECT harness.local_card_text(q.prompt, p.payload, 'en') FROM questions q JOIN question_payloads p ON p.question_id = q.id WHERE q.id = ${id}), (SELECT harness.local_card_text(q.prompt, p.payload, 'ka') FROM questions q JOIN question_payloads p ON p.question_id = q.id WHERE q.id = ${id}), '{"quote": "", "sourceTitle": "", "sourceUrl": ""}')`;
      await sql`INSERT INTO harness.local_desk_summaries (market, game, items_total, items_ready, items_soft) VALUES (${market}, 'moneyDrop', 1, 1, 1) ON CONFLICT DO NOTHING`;
    }
    return id;
  };
  const say = async (id: string, market: string, action: 'good' | 'change' | 'not_good', who = TATO, reason: 'too_hard' | 'fact_wrong' = 'too_hard') =>
    desk.review(id, { game: 'moneyDrop', market, action, seen: await seenOf(sql, id, market), note: action === 'change' ? 'shorter, please' : '', ...(action === 'not_good' ? { reason } : {}) }, who);
  const dealt = async (market: string) => (await sql<Array<{ question_id: string }>>`SELECT question_id FROM daily_home_items WHERE market = ${market} AND harness.local_item_open('moneyDrop', market, question_id)`).map((q) => q.question_id);

  it('a ready question that is rejected for one country is not dealt there, and nobody has to have looked at it for it to stay out', async () => {
    const id = await ready('br', 'pt');
    expect([await dealt('br'), await dealt('pt')]).toEqual([[], []]);
    await say(id, 'pt', 'good');
    await say(id, 'br', 'not_good');
    expect([await dealt('br'), await dealt('pt')]).toEqual([[], [id]]);
    // It is as ready as before: only the person's word keeps it out.
    expect((await sql`SELECT ready_at IS NOT NULL AS ready, out_at FROM daily_home_items WHERE market = 'br'`)[0]).toEqual({ ready: true, out_at: null });
  });

  it.each(['good', 'change', 'not_good'] as const)('"%s", and its undo brings back what was before', async (action) => {
    const id = await ready('ge');
    const { decisionId } = await say(id, 'ge', action);
    expect(await dealt('ge')).toEqual(action === 'good' ? [id] : []);
    await desk.undoDecision(decisionId, TATO);
    expect(await dealt('ge')).toEqual([]);
  });

  it('a wrong fact takes it from every country, and its undo gives each back what it had', async () => {
    const id = await ready('ge', 'tr', 'it');
    await say(id, 'tr', 'good');
    const { decisionId } = await say(id, 'ge', 'not_good', OTHER, 'fact_wrong');
    expect([await dealt('ge'), await dealt('tr')]).toEqual([[], []]);
    await desk.undoDecision(decisionId, OTHER);
    expect([await dealt('ge'), await dealt('tr'), await dealt('it')]).toEqual([[], [id], []]);
  });

  it('of two people a no counts, whoever says good and when, until it is taken back; and an undo gives the word before it back', async () => {
    const id = await ready('ge');
    const first = await say(id, 'ge', 'not_good', TATO);
    await expect(say(id, 'ge', 'good', OTHER)).rejects.toThrow(/Tarn Editor said no.*Bring it back/);
    await sql`INSERT INTO harness.content_marks (game, shelf, item_id, mark, member, member_id, text_seen) VALUES ('local-moneyDrop', 'home:ge', ${id}, 'good', 'an old server', 'y', harness.local_text_now(${id}))`;
    expect(await dealt('ge')).toEqual([]);
    await sql`DELETE FROM harness.content_marks WHERE member_id = 'y'`;
    await desk.undoDecision(first.decisionId, TATO);
    await say(id, 'ge', 'good', OTHER);
    const no = await say(id, 'ge', 'change', TATO);
    expect(await dealt('ge')).toEqual([]);
    await desk.undoDecision(no.decisionId, TATO);
    expect(await dealt('ge')).toEqual([id]);
    // At the very same moment the no counts.
    await say(id, 'ge', 'not_good', TATO);
    await sql`UPDATE harness.content_marks SET marked_at = '2026-12-30T10:00:00Z'`;
    expect(await dealt('ge')).toEqual([]);
  });

  it('approved is not enough: it has to be ready, in the bank and not taken out; and a mark of another game or shelf says nothing', async () => {
    const id = await ready('ge');
    await sql`INSERT INTO harness.content_marks (game, shelf, item_id, mark, member, member_id) VALUES ('ranked', 'bank', ${id}, 'good', 'x', 'x'), ('local-moneyDrop', 'home:tr', ${id}, 'good', 'x', 'x'), ('local-countdown', 'home:ge', ${id}, 'good', 'x', 'x')`;
    expect(await dealt('ge')).toEqual([]);
    await say(id, 'ge', 'good');
    expect(await dealt('ge')).toEqual([id]);
    for (const [off, on] of [[sql`UPDATE daily_home_items SET ready_at = NULL`, sql`UPDATE daily_home_items SET ready_at = now()`], [sql`UPDATE questions SET status = 'archived'`, sql`UPDATE questions SET status = 'published'`], [sql`UPDATE daily_home_items SET out_at = now()`, sql`UPDATE daily_home_items SET out_at = NULL`]] as const) {
      await off;
      expect(await dealt('ge')).toEqual([]);
      await on;
      expect(await dealt('ge')).toEqual([id]);
    }
  });
});
