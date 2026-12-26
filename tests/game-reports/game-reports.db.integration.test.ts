import { createHash, randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Opt-in, real PostgreSQL with every migration:
 *   REPORTS_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_room_test_reports
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
const url = process.env.REPORTS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:5432\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');

const { gameReportsService } = await import('../../src/modules/game-reports/game-reports.service.js');
const { playerReports, takeOld, DAY_CENTS } = await import('../../src/modules/harness/harness.player-reports.js');
const { setSwitch } = await import('../../src/modules/harness/harness.maker-switches.js');
type Body = Parameters<typeof gameReportsService.file>[0];

const NIGHT = new Date(new Date().toISOString().slice(0, 10) + 'T21:00:00Z');
const text = (en: string) => Object.fromEntries(['es', 'en', 'ka', 'tr', 'ru', 'pt', 'de', 'fr', 'el', 'it', 'id', 'ar'].map((l) => [l, en]));

describe.skipIf(!url)('reports from any game, on real Postgres', () => {
  const users: string[] = [];
  const questions: string[] = [];
  const user = async () => {
    const id = randomUUID();
    await db.sql`INSERT INTO users (id, nickname) VALUES (${id}, ${`rep-${id.slice(0, 8)}`})`;
    users.push(id);
    return { kind: 'member', userId: id } as const;
  };
  const body = (b: Partial<Body>): Body => ({ game: 'dato-falso', place: 'room', context: randomUUID(), kind: 'question_wrong', locale: 'en', ...b });
  const file = (b: Partial<Body>, who: Awaited<ReturnType<typeof user>>) => gameReportsService.file(body(b), who, 'web');
  const rows = () => db.sql<Array<{ game: string; shelf: string | null; item_id: string | null; typed: string | null; comment: string | null; round: number | null; context: string }>>`SELECT * FROM game_reports ORDER BY created_at`;
  const items = () => db.sql<Array<{ game: string; item_id: string; state: string; players: number; said: string; kinds: string[] }>>`SELECT * FROM harness.report_items ORDER BY item_id`;

  const roomMatch = async (game: string, itemIds: string[], players: string[]) => {
    const id = randomUUID();
    await db.sql`INSERT INTO room_matches (id, game, engine_version, status, result, ended_at) VALUES (${id}, ${game}, 1, 'completed', '{}', now())`;
    await db.sql`INSERT INTO room_match_content (match_id, item_ids, content) VALUES (${id}, ${itemIds}, '{}')`;
    for (const [slot, p] of players.entries()) await db.sql`INSERT INTO room_seats (match_id, user_id, slot, active) VALUES (${id}, ${p}, ${slot}, false)`;
    return id;
  };
  const question = async (type: 'mcq_single' | 'true_false' = 'mcq_single') => {
    const id = randomUUID();
    const [c] = await db.sql<Array<{ category_id: string }>>`SELECT category_id FROM questions LIMIT 1`;
    await db.sql`INSERT INTO questions (id, category_id, type, difficulty, status, prompt) VALUES (${id}, ${c.category_id}, ${type}, 'easy', 'published', ${db.sql.json(text(`Which club wears violet in Vantaria ${id.slice(0, 4)}?`))})`;
    await db.sql`INSERT INTO question_payloads (question_id, payload) VALUES (${id}, ${db.sql.json({ type, options: ['North Field', 'Mossford', 'Grana', 'Velmar'].map((o, i) => ({ id: `o${i}`, text: text(o), is_correct: i === 0 })) } as never)})`;
    questions.push(id);
    return id;
  };

  const paused = (on: boolean) => db.sql`UPDATE harness.settings SET paused = ${on}`;

  beforeAll(() => { db.sql = postgres(url!, { max: 3, onnotice: () => undefined }); });
  beforeEach(async () => {
    for (const n of [0, 1, 2]) {
      const payload = { id: `rep-df${n}`, fake: 1, player: { name: text(`Milo Vantar ${n}`) }, explain: text('Invented'), options: ['North Field', 'Mossford', 'Grana'].map((o) => ({ label: text(o) })) };
      await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload) VALUES ('dato_falso', ${`rep-df${n}`}, 'easy', ${`rep-df${n}`}, ${db.sql.json(payload)}) ON CONFLICT DO NOTHING`;
    }
    setSwitch('report-reader', true);
    await paused(false);
    await db.sql`DELETE FROM harness.report_items`;
    await db.sql`DELETE FROM harness.content_rounds WHERE game = 'player_reports'`;
    await db.sql`DELETE FROM harness.content_marks WHERE member_id = 'report-reader'`;
    await db.sql`DELETE FROM game_reports`;
    await db.sql`DELETE FROM wordgame_reports`;
    await db.sql`UPDATE harness.makers SET last_ok_at = NULL, finished_at = NULL WHERE id = 'report-reader'`;
    await db.sql`UPDATE harness.policies SET value = 'true' WHERE key = 'content_check.bank.on'`;
  });
  afterAll(async () => {
    await paused(true);
    await db.sql`DELETE FROM room_pool WHERE item_id LIKE 'rep-df%'`;
    await db.sql`UPDATE harness.policies SET value = 'false' WHERE key = 'content_check.bank.on'`;
    await db.sql`DELETE FROM harness.report_items`;
    await db.sql`DELETE FROM harness.content_rounds WHERE game = 'player_reports'`;
    await db.sql`DELETE FROM harness.content_marks WHERE member_id = 'report-reader'`;
    if (questions.length) await db.sql`DELETE FROM questions WHERE id IN ${db.sql(questions)}`;
    if (users.length) await db.sql`DELETE FROM users WHERE id IN ${db.sql(users)}`;
    await db.sql.end({ timeout: 5 });
  });

  it('finds the item from the match and the round, for its players only', async () => {
    const [me, stranger] = [await user(), await user()];
    const id = await roomMatch('dato_falso', ['df0', 'df1'], [me.userId]);
    expect(await file({ context: id, round: 1 }, me)).toBe(true);
    expect(await file({ context: id, round: 1 }, me)).toBe(false);
    expect(await file({ context: id, round: 1 }, stranger)).toBe(false);
    expect(await file({ context: id, round: 1, game: 'pistas' }, me)).toBe(false);
    // A round the match does not have: kept, about nothing in particular.
    expect(await file({ context: id, round: 7 }, me)).toBe(true);
    expect((await rows()).map((r) => [r.game, r.shelf, r.item_id])).toEqual([['dato-falso', 'room', 'dato_falso:df1'], ['dato-falso', null, null]]);
  });

  it('files each game where HQ keeps it', async () => {
    const me = await user();
    const [mcq, tf] = [await question(), await question('true_false')];
    const pool = `zq-${createHash('sha256').update(mcq).digest('hex').slice(0, 16)}`;
    const zone = await roomMatch('zone_match', ['zq-a', pool], [me.userId]);
    expect(await file({ game: 'zone-match', context: zone, ref: pool }, me)).toBe(true);
    expect(await file({ game: 'zone-match', context: zone, ref: 'zq-made-up' }, me)).toBe(true);
    const minuto = await roomMatch('minuto', ['m0', 'm1'], [me.userId]);
    expect(await file({ game: 'minuto', context: minuto, round: 0 }, me)).toBe(true);
    const attempt = randomUUID();
    await db.sql`INSERT INTO daily_challenge_attempts (id, user_id, challenge_type, challenge_day, locale, header, items, item_states) VALUES (${attempt}, ${me.userId}, 'moneyDrop', current_date, 'en', '{}', ${db.sql.json([{ id: mcq }, { id: tf }])}, '[null,null]')`;
    expect(await file({ game: 'daily-challenges', place: 'solo', context: attempt, round: 0 }, me)).toBe(true);
    expect(await file({ game: 'daily-challenges', place: 'solo', context: attempt, round: 1 }, me)).toBe(true);
    expect(await file({ game: 'daily-challenges', place: 'solo', context: attempt, round: 1 }, await user())).toBe(false);
    const [{ day }] = await db.sql<Array<{ day: string }>>`SELECT max(day)::text AS day FROM shared_player_days`;
    expect(await file({ game: 'shared-player', place: 'daily', context: day, round: 2 }, me)).toBe(true);
    const [{ top }] = await db.sql<Array<{ top: string }>>`SELECT max(day)::text AS top FROM tenable_days`;
    expect(await file({ game: 'tenable', place: 'daily', context: top, round: 4 }, me)).toBe(true);
    expect(await file({ game: 'tenable', place: 'daily', context: '2020-01-01' }, me)).toBe(false);
    expect((await rows()).map((r) => `${r.game}/${r.shelf}/${r.item_id}`)).toEqual([
      `zone-match/kickoff/${pool}`, 'zone-match/null/null', 'duels/duel/minuto:m0', `ranked/bank/${mcq}`, `daily-challenges/types/${tf}`, `shared-player/days/${day}:2`, `tenable/days/${top}:0`,
    ]);
  });

  it('asks every table it can look in without an error', async () => {
    const me = await user();
    const warn = vi.spyOn((await import('../../src/core/logger.js')).logger, 'warn');
    const days = ['pistas', 'minuto', 'darts501', 'conexiones', 'dato-falso', 'buscaminas', 'football-race', 'codenames', 'draft', 'sky-shot', 'tenable', 'shared-player', 'name-chain', 'grid-daily', 'ultimo'] as const;
    for (const game of days) expect(await file({ game, place: 'daily', context: '2020-01-01', round: 0 }, me), game).toBe(false);
    for (const game of ['free-kicks', 'squad-spin', 'guess-the-goal', 'daily-challenges'] as const) {
      expect(await file({ game, place: 'solo', round: 0 }, me), game).toBe(false);
      expect(await file({ game, place: 'solo' }, me), game).toBe(false);
      expect(await gameReportsService.file(body({ game, place: 'solo', round: 0 }), { kind: 'guest', guestId: randomUUID() }, null), game).toBe(false);
    }
    expect(await file({ game: 'pistas', place: 'duel', round: 0 }, me)).toBe(false);
    expect(await file({ game: 'auction', place: 'match', ref: randomUUID() }, me)).toBe(true);
    expect(await file({ game: 'auction', place: 'match', ref: 'x' }, me)).toBe(true);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('keeps no contacts, wants the answer with "I was right", and stops at the day’s budget', async () => {
    const me = await user();
    const id = await roomMatch('dato_falso', ['df0'], [me.userId]);
    expect(await file({ context: id, round: 0, kind: 'answer_right' }, me)).toBe(false);
    expect(await file({ context: id, round: 0, kind: 'other', comment: 'ask milo@vantar.example or 555 123 456' }, me)).toBe(true);
    expect((await rows())[0].comment).toBe('ask [email] or [number]');
    for (let i = 0; i < 25; i += 1) await file({ context: id, round: 0, kind: 'answer_right', typed: `name ${i}` }, me);
    expect(await rows()).toHaveLength(20);
  });

  it('takes the unread reports of the older tables once, in portions', async () => {
    const [a, b] = [await user(), await user()];
    const room = await roomMatch('shared_player', ['r0', 'r1'], [a.userId]);
    const old = (who: string, source: string, context: string, round: number, typed: string) => db.sql`
      INSERT INTO wordgame_reports (game, source, context_id, round, release_id, subject, typed, norm, user_id) VALUES ('shared_player', ${source}, ${context}, ${round}, 'rel', 'club-a|club-b', ${typed}, ${typed.toLowerCase()}, ${who})`;
    await old(a.userId, 'room', room, 1, 'Milo Vantar');
    await old(b.userId, 'room', room, 1, 'milo vantar');
    await old(a.userId, 'daily', randomUUID(), 0, 'Teo Grana');
    await db.sql`INSERT INTO game_feedback (game, mode, user_id, rating, comment, locale) VALUES ('tenable', 'solo', ${a.userId}, 2, 'number four is wrong', 'en'), ('tenable', 'solo', ${b.userId}, 5, 'lovely', 'en')`;
    const take = (n: number) => db.sql.begin((t) => takeOld(t as never, n));
    expect(await take(2)).toBe(2);
    expect(await take(10)).toBe(2);
    expect(await take(10)).toBe(0);
    const { answers } = await playerReports.answers(10);
    expect(answers.map((x) => [x.game, x.itemId, x.players, x.subject])).toEqual([['shared-player', 'shared_player:r1', 2, 'club-a|club-b'], ['shared-player', null, 1, 'club-a|club-b']]);
    expect(await playerReports.answersRead(answers[0].ids)).toEqual({ read: 2 });
    expect((await playerReports.answers(10)).answers).toHaveLength(1);
    expect((await playerReports.summary()).loose.map((l) => l.comment)).toEqual(['number four is wrong']);
  });

  it('puts a reported bank question first in the Question Checker’s turn, and hears what became of it', async () => {
    const id = await question();
    for (const who of [await user(), await user()]) {
      const attempt = randomUUID();
      await db.sql`INSERT INTO daily_challenge_attempts (id, user_id, challenge_type, challenge_day, locale, header, items, item_states) VALUES (${attempt}, ${who.userId}, 'moneyDrop', current_date, 'en', '{}', ${db.sql.json([{ id }])}, '[null]')`;
      expect(await file({ game: 'daily-challenges', place: 'solo', context: attempt, round: 0 }, who)).toBe(true);
    }
    await playerReports.runDue(NIGHT);
    expect(await items()).toMatchObject([{ game: 'ranked', item_id: id, state: 'asked', players: 2 }]);
    expect((await db.sql`SELECT doubts FROM harness.question_watch WHERE question_id = ${id}`)[0].doubts).toBe(1);
    await playerReports.runDue(NIGHT);
    expect((await items())[0].state).toBe('asked');
    await db.sql`UPDATE questions SET status = 'archived' WHERE id = ${id}`;
    await db.sql`UPDATE harness.question_watch SET asked_at = now(), doubts = 2, off_at = now(), off_reason = 'Codex: wrong' WHERE question_id = ${id}`;
    await playerReports.runDue(NIGHT);
    expect((await items())[0]).toMatchObject({ state: 'out', said: 'Codex: wrong' });
  });

  it('leaves a bank question waiting while the Question Checker is off', async () => {
    const [id, me, attempt] = [await question(), await user(), randomUUID()];
    await db.sql`UPDATE harness.policies SET value = 'false' WHERE key = 'content_check.bank.on'`;
    await db.sql`INSERT INTO daily_challenge_attempts (id, user_id, challenge_type, challenge_day, locale, header, items, item_states) VALUES (${attempt}, ${me.userId}, 'moneyDrop', current_date, 'en', '{}', ${db.sql.json([{ id }])}, '[null]')`;
    await file({ game: 'daily-challenges', place: 'solo', context: attempt, round: 0 }, me);
    await playerReports.runDue(NIGHT);
    expect((await items())[0].state).toBe('waiting');
    expect(await db.sql`SELECT 1 FROM harness.question_watch WHERE question_id = ${id}`).toHaveLength(0);
  });

  const reportCards = async () => {
    const [a, b] = [await user(), await user()];
    const id = await roomMatch('dato_falso', ['rep-df0', 'rep-df1', 'rep-df2'], [a.userId, b.userId]);
    for (const who of [a, b]) await file({ context: id, round: 0 }, who);
    await file({ context: id, round: 1 }, a);
    await file({ context: id, round: 2, kind: 'translation_wrong' }, a);
  };
  const open = () => db.sql<Array<{ id: string; asked: Array<{ id: string; order: number[] }> }>>`SELECT id, asked FROM harness.content_rounds WHERE game = 'player_reports' AND status = 'checking'`;
  const answer = async (round: Awaited<ReturnType<typeof open>>[number], yes: (id: string, checker: string) => boolean, models = { codex: 'gpt-5.6', claude: 'claude-opus-5-6' }, url = 'https://www.vantaria-football.net/north-field') => {
    for (const checker of ['codex', 'claude'] as const) {
      const said = round.asked.map((q) => ({ id: q.id, answer: 'AB'[q.order.indexOf(yes(q.id, checker) ? 0 : 1)], verdict: 'ok', how: 'web', note: 'looked', url, translations: [] }));
      await db.sql`INSERT INTO harness.content_round_answers (round_id, checker, model, items) VALUES (${round.id}, ${checker}, ${models[checker]}, ${db.sql.json(said)})`;
    }
  };

  it('asks the two checkers about anything else, marks bad what both call wrong, and never shows them a player’s words', async () => {
    await reportCards();
    await playerReports.runDue(NIGHT);
    const [round] = await open();
    expect(round.asked.map((q) => q.id)).toEqual(['dato-falso|room|dato_falso:rep-df0', 'dato-falso|room|dato_falso:rep-df1']);
    const jobs = await db.sql<Array<{ agent_slug: string; input: { line: string; questions: Array<Record<string, unknown>> } }>>`SELECT agent_slug, input FROM harness.jobs WHERE content_round_id = ${round.id} ORDER BY 1`;
    expect(jobs.map((j) => [j.agent_slug, j.input.line])).toEqual([['answer-checker-claude', 'bank'], ['answer-checker-codex', 'bank']]);
    expect(Object.keys(jobs[0].input.questions[0]).sort()).toEqual(['category', 'id', 'options', 'otherLanguages', 'question']);
    // Only one round at a time.
    await playerReports.runDue(NIGHT);
    expect(await open()).toHaveLength(1);
    await answer(round, (id, checker) => id.endsWith('df1') && checker === 'claude');
    await playerReports.runDue(new Date('2026-12-26T12:00:00Z'));
    expect((await items()).map((i) => [i.item_id, i.state])).toEqual([['dato_falso:rep-df0', 'out'], ['dato_falso:rep-df1', 'person'], ['dato_falso:rep-df2', 'person']]);
    const marks = await db.sql`SELECT game, shelf, item_id, mark, reasons, member FROM harness.content_marks WHERE member_id = 'report-reader'`;
    expect(marks).toMatchObject([{ game: 'dato-falso', shelf: 'room', item_id: 'dato_falso:rep-df0', mark: 'bad', reasons: ['wrong'], member: 'Report Reader' }]);
    expect((await playerReports.summary()).states).toEqual({ out: 1, person: 2 });
  });

  it('changes nothing on the word of one maker’s models', async () => {
    await reportCards();
    await playerReports.runDue(NIGHT);
    await answer((await open())[0], () => false, { codex: 'claude-sonnet-5-6', claude: 'claude-opus-5-6' });
    await playerReports.runDue(NIGHT);
    expect((await items()).map((i) => i.state)).toEqual(['person', 'person', 'person']);
    expect(await db.sql`SELECT 1 FROM harness.content_marks WHERE member_id = 'report-reader'`).toHaveLength(0);
  });

  it('takes nothing out on two objections without a real page behind them', async () => {
    await reportCards();
    await playerReports.runDue(NIGHT);
    await answer((await open())[0], () => false, undefined, 'https://example.org/page');
    await playerReports.runDue(NIGHT);
    expect((await items()).map((i) => i.state)).toEqual(['person', 'person', 'person']);
    expect(await db.sql`SELECT 1 FROM harness.content_marks WHERE member_id = 'report-reader'`).toHaveLength(0);
  });

  it('asks nobody while the agents are paused, when it is switched off, by day, or when the day’s money is spent', async () => {
    await reportCards();
    await paused(true);
    await playerReports.runDue(NIGHT);
    expect(await open()).toHaveLength(0);
    await paused(false);
    await db.sql`DELETE FROM harness.report_items`;
    await db.sql`UPDATE game_reports SET read_at = NULL`;
    setSwitch('report-reader', false);
    await playerReports.runDue(NIGHT);
    expect(await items()).toHaveLength(0);
    setSwitch('report-reader', true);
    await playerReports.runDue(new Date('2026-12-26T12:00:00Z'));
    expect(await items()).toHaveLength(0);
    const [round] = await db.sql<Array<{ id: string }>>`INSERT INTO harness.content_rounds (game, status, asked, finished_at) VALUES ('player_reports', 'done', '[]', now()) RETURNING id`;
    const [job] = await db.sql<Array<{ id: string }>>`INSERT INTO harness.jobs (kind, agent_slug, content_round_id, input) VALUES ('content_check', 'answer-checker-codex', ${round.id}, '{}') RETURNING id`;
    await db.sql`INSERT INTO harness.runs (job_id, agent_slug, provider, model, prompt_version, worker, status, cost_cents) VALUES (${job.id}, 'answer-checker-codex', 'codex', 'm', 'v', 'w', 'succeeded', ${DAY_CENTS - 20})`;
    await playerReports.runDue(NIGHT);
    expect(await open()).toHaveLength(0);
    expect((await items()).filter((i) => i.state === 'waiting')).toHaveLength(2);
  });

  it('gives a round nobody finished back, and an item to a person after the third', async () => {
    await reportCards();
    for (let i = 0; i < 3; i += 1) {
      await playerReports.runDue(NIGHT);
      const [round] = await open();
      await db.sql`UPDATE harness.jobs SET status = 'failed', error = 'no limit left' WHERE content_round_id = ${round.id} AND agent_slug = 'answer-checker-codex'`;
      await playerReports.runDue(new Date('2026-12-26T12:00:00Z'));
      expect((await items())[0].state).toBe(i < 2 ? 'waiting' : 'person');
    }
  });
});
