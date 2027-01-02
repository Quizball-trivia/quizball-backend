import { createHash, randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Opt-in, real PostgreSQL with every migration:
 *   REPORTS_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_room_test_reports
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
const live = vi.hoisted(() => ({ table: null as unknown }));
vi.mock('../../src/modules/auction/v2/auction2-state.store.js', () => ({ auction2StateStore: { load: async () => live.table } }));
const hq = vi.hoisted(() => ({ member: { id: 'm-1', name: 'Milo', kind: 'human', status: 'active' } }));
vi.mock('../../src/modules/hq/hq.service.js', () => ({ hqService: { actingMember: async () => hq.member } }));
const url = process.env.REPORTS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:5432\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');

const { gameReportsService } = await import('../../src/modules/game-reports/game-reports.service.js');
const { sharedPlayerDailyService } = await import('../../src/modules/shared-player-daily/shared-player-daily.countries.js');
const { roomService } = await import('../../src/modules/room/room.service.js');
const { trebleRoomEngine } = await import('../../src/modules/room/games/football-treble/football-treble.room.js');
const { contentMarks } = await import('../../src/modules/harness/harness.marks.js');
const { playerReports, takeOld, takeStrange, groupReports, handToChecker, spentToday, BATCH, DAY_CENTS, ITEM_CENTS, SAFETY } = await import('../../src/modules/harness/harness.player-reports.js');
const { setSwitch } = await import('../../src/modules/harness/harness.maker-switches.js');
const { contentHash } = await import('../../src/modules/room/content-checks.js');
const { closedQuestion } = await import('../../src/modules/harness/harness.question-repairs.js');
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

  /** Rows of the old tables, whose other rows this test has no use for. */
  const alone = (work: (tx: typeof db.sql) => Promise<unknown>) => db.sql.begin(async (t) => {
    await t`SET LOCAL session_replication_role = replica`;
    await work(t as unknown as typeof db.sql);
  });
  const roomMatch = async (game: string, itemIds: string[], players: string[], state: object | null = { results: itemIds.map(() => ({})) }) => {
    const id = randomUUID();
    await db.sql`INSERT INTO room_matches (id, game, engine_version, status, state, result, ended_at) VALUES (${id}, ${game}, 1, 'completed', ${state && db.sql.json(state as never)}, '{}', now())`;
    await db.sql`INSERT INTO room_match_content (match_id, item_ids, content) VALUES (${id}, ${itemIds}, '{}')`;
    for (const [slot, p] of players.entries()) await db.sql`INSERT INTO room_seats (match_id, user_id, slot, active) VALUES (${id}, ${p}, ${slot}, false)`;
    return id;
  };
  const hashNow = async (id: string) => {
    const [q] = await db.sql<Array<Parameters<typeof closedQuestion>[0]>>`SELECT q.category_id, q.prompt, p.payload->'options' AS options FROM questions q JOIN question_payloads p ON p.question_id = q.id WHERE q.id = ${id}`;
    return contentHash({ ...closedQuestion(q!)! });
  };
  const question = async (type: 'mcq_single' | 'true_false' = 'mcq_single') => {
    const id = randomUUID();
    const [c] = await db.sql<Array<{ category_id: string }>>`SELECT coalesce((SELECT category_id FROM questions LIMIT 1), (SELECT id FROM categories LIMIT 1)) AS category_id`;
    await db.sql`INSERT INTO questions (id, category_id, type, difficulty, status, prompt) VALUES (${id}, ${c.category_id}, ${type}, 'easy', 'published', ${db.sql.json(text(`Which club wears violet in Vantaria ${id.slice(0, 4)}?`))})`;
    await db.sql`INSERT INTO question_payloads (question_id, payload) VALUES (${id}, ${db.sql.json({ type, options: ['North Field', 'Mossford', 'Grana', 'Velmar'].map((o, i) => ({ id: `o${i}`, text: text(o), is_correct: i === 0 })) } as never)})`;
    questions.push(id);
    return id;
  };

  /** Days without a reader's content (a day this far back is in no calendar), out for good. */
  const daily = async (table: string, day: string, column: string, content: unknown) => {
    await db.sql`INSERT INTO ${db.sql(table)} ${db.sql({ day, number: 1, content_version: 7, [column]: db.sql.json(content as never) } as never)} ON CONFLICT (day) DO NOTHING`;
  };
  const played = (table: string, day: string, who: { userId: string }, state: object = {}) => db.sql`
    INSERT INTO ${db.sql(table)} (user_id, day, content_version, state, closes_at) VALUES (${who.userId}, ${day}, 7, ${db.sql.json(state as never)}, ${day}::date + interval '2 days')`;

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
    await db.sql`DELETE FROM harness.jobs WHERE content_round_id IN (SELECT id FROM harness.content_rounds WHERE game IN ('player_reports', 'rep_other'))`;
    await db.sql`DELETE FROM harness.content_rounds WHERE game IN ('player_reports', 'rep_other')`;
    await db.sql`DELETE FROM harness.content_marks WHERE member_id IN ('report-reader', 'm-1')`;
    await db.sql`DELETE FROM game_reports`;
    await db.sql`DELETE FROM wordgame_reports`; await db.sql`DELETE FROM game_feedback`;
    await db.sql`UPDATE harness.makers SET last_ok_at = NULL, finished_at = NULL WHERE id = 'report-reader'`;
    await db.sql`UPDATE harness.policies SET value = 'true' WHERE key = 'content_check.bank.on'`;
  });
  afterAll(async () => {
    await paused(true);
    await db.sql`DELETE FROM room_pool WHERE item_id LIKE 'rep-df%'`;
    await db.sql`UPDATE harness.policies SET value = 'false' WHERE key = 'content_check.bank.on'`;
    await db.sql`DELETE FROM harness.report_items`;
    await db.sql`DELETE FROM harness.jobs WHERE content_round_id IN (SELECT id FROM harness.content_rounds WHERE game IN ('player_reports', 'rep_other'))`;
    await db.sql`DELETE FROM harness.content_rounds WHERE game IN ('player_reports', 'rep_other')`;
    await db.sql`DELETE FROM harness.content_marks WHERE member_id IN ('report-reader', 'm-1')`;
    if (questions.length) await db.sql`DELETE FROM questions WHERE id IN ${db.sql(questions)}`;
    if (users.length) await db.sql`DELETE FROM users WHERE id IN ${db.sql(users)}`;
    await db.sql.end({ timeout: 5 });
  });

  it('accepts only a known pick on a completed Draft table, and keeps Top 10 round IDs', async () => {
    const me = await user();
    const id = await roomMatch('draft', [], [me.userId], { game: { phase: 'over', picks: [[{ player: { id: 'p1', name: 'Tavo Voss', pos: 'GK' } }]] } });
    const top = await roomMatch('tenable', ['moon'], [me.userId], { list: 0 });
    await db.sql`UPDATE harness.policies SET value = 'true' WHERE key = 'reports.evidence'`;
    try {
      expect(await file({ game: 'draft', context: id, ref: 'unknown' }, me)).toBe(false);
      expect(await file({ game: 'draft', context: id, ref: 'p1' }, me)).toBe(true);
      expect(await file({ game: 'tenable', context: top, round: 0 }, me)).toBe(true);
      expect((await rows()).map((r) => r.item_id)).toEqual([id + ':p1', 'tenable:moon']);
    } finally {
      await db.sql`UPDATE harness.policies SET value = 'false' WHERE key = 'reports.evidence'`;
    }
  });

  it('finds the item from the match and the round, for its players only', async () => {
    const [me, stranger] = [await user(), await user()];
    const id = await roomMatch('dato_falso', ['df0', 'df1'], [me.userId]);
    expect(await file({ context: id, round: 1 }, me)).toBe(true);
    expect(await file({ context: id, round: 1 }, me)).toBe(false);
    expect(await file({ context: id, round: 1 }, stranger)).toBe(false);
    expect(await file({ context: id, round: 1, game: 'pistas' }, me)).toBe(false);
    // A round the match does not have, and one it did not get to.
    expect(await file({ context: id, round: 7 }, me)).toBe(false);
    const short = await roomMatch('dato_falso', ['df0', 'df1'], [me.userId], { game: { results: [{}] } });
    expect([await file({ context: short, round: 1 }, me), await file({ context: short, round: 0 }, me)]).toEqual([false, true]);
    // The match without a round, and one whose state is gone: kept, about nothing in particular.
    const gone = await roomMatch('dato_falso', ['df0'], [me.userId], null);
    expect([await file({ context: short }, me), await file({ context: gone, round: 0 }, me)]).toEqual([true, true]);
    expect((await rows()).map((r) => [r.game, r.shelf, r.item_id])).toEqual([['dato-falso', 'room', 'dato_falso:df1'], ['dato-falso', 'room', 'dato_falso:df0'], ['dato-falso', null, null], ['dato-falso', null, null]]);
  });

  it('withdraws one grid board with enough stock and refuses to override another switch', async () => {
    const { checkItem, quarantine, undoQuarantine } = await import('../../src/modules/harness/harness.report-evidence.js');
    const release = randomUUID();
    const clues = Array.from({ length: 6 }, () => randomUUID());
    await alone(async (tx) => {
      await tx`INSERT INTO football_grid_content_releases (id, version, status, alias_version,resolver_policy_version,manifest_checksum,approved_by,approved_at,published_at)
        VALUES (${release}, 990027, 'published', 1, 1, ${release}, 'test',now(),now())`;
      const boards = await tx`INSERT INTO football_grid_boards (release_id,version,row_criteria,column_criteria,difficulty,familiarity_score,canonical_checksum,approved_by,published_at)
        SELECT ${release},1,${clues.slice(0,3)}::uuid[],${clues.slice(3)}::uuid[],'easy',1,gen_random_uuid()::text,'test',now() FROM generate_series(1,31) RETURNING id`;
      const item = boards[0]!.id + ':0';
      expect(await checkItem(tx as never, { game: 'football-grid', shelf: 'boards', item_id: item, report_complaint_id: randomUUID() })).toBeNull();
      const event = await quarantine(tx as never, item);
      expect(event).toBeTruthy();
      expect(await quarantine(tx as never, item)).toBeNull();
      await undoQuarantine(tx as never, event!, 'Team');
      await expect(undoQuarantine(tx as never, event!, 'Team')).rejects.toThrow(/changed/);
      expect((await tx`SELECT action FROM football_grid_content_quarantines WHERE release_id=${release} ORDER BY action`).map((r) => r.action)).toEqual(['disable','enable']);
    });
  });

  it('keeps an online Tic Tac Toe report with its two clues, and "I was right" only for a name the game refused there', async () => {
    const [me, rival, stranger] = [await user(), await user(), await user()];
    const [id, board, release] = [randomUUID(), randomUUID(), randomUUID()];
    const clues = Array.from({ length: 6 }, () => randomUUID());
    await alone(async (tx) => {
      for (const [i, c] of clues.entries()) await tx`INSERT INTO football_grid_criteria (id, release_id, criterion_key, family, subtype, label_en, label_ka, difficulty, familiarity_score) VALUES (${c}, ${release}, ${`club:rep-${i}`}, 'club', 'club', ${`Mossford ${i}`}, 'x', 'easy', 1)`;
      await tx`INSERT INTO football_grid_boards (id, release_id, version, row_criteria, column_criteria, difficulty, familiarity_score, canonical_checksum, approved_by, published_at) VALUES (${board}, ${release}, 1, ${clues.slice(0, 3)}, ${clues.slice(3)}, 'easy', 1, ${board}, 'rep', now())`;
      await tx`INSERT INTO football_grid_matches (match_id, pairing_token, board_id, content_release_id, alias_release_id, resolver_policy_version, board_checksum, status, phase, origin, opener_user_id) VALUES (${id}, ${randomUUID()}, ${board}, ${release}, ${release}, 1, 'x', 'completed', 'terminal', 'random', ${me.userId})`;
      for (const [i, p] of [me, rival].entries()) await tx`INSERT INTO football_grid_participants (match_id, user_id, seat) VALUES (${id}, ${p.userId}, ${i + 1})`;
      const tried = (who: string, cell: number, text: string, outcome: string) => tx`INSERT INTO football_grid_attempts (inbox_id, match_id, actor_user_id, turn_number, cell_index, submitted_text, outcome, admitted_at) VALUES (${randomUUID()}, ${id}, ${who}, 1, ${cell}, ${text}, ${outcome}, now())`;
      await tried(me.userId, 5, 'Milo Vantar', 'wrong');
      await tried(me.userId, 5, 'Teo Grana', 'wrong');
      await tried(rival.userId, 5, 'Teo Grana', 'correct');
    });
    const grid = (b: Partial<Body>, who = me) => file({ game: 'football-grid', place: 'match', context: id, ...b }, who);
    try {
      expect(await grid({ round: 5 })).toBe(true);
      expect(await grid({ kind: 'other', comment: 'the board was slow' })).toBe(true);
      expect([await grid({ round: 5 }, stranger), await grid({ round: 9 }), await grid({ context: randomUUID() })]).toEqual([false, false, false]);
      const right = (typed: string, round = 5) => grid({ round, kind: 'answer_right', typed });
      expect([await right('milo vantar'), await right('Milo Vantar', 4), await right('Teo Grana'), await right('Nobody Tried')]).toEqual([true, false, false, false]);
      expect((await db.sql`SELECT shelf, item_id, subject, kind FROM game_reports ORDER BY created_at`).map((r) => Object.values(r))).toEqual([
        ['boards', `${board}:5`, 'Mossford 1 × Mossford 5', 'question_wrong'], [null, null, null, 'other'], ['boards', `${board}:5`, 'club:rep-1|club:rep-5', 'answer_right'],
      ]);
      // Kept as the game got it, whatever the report says.
      expect((await rows()).map((r) => r.typed).filter(Boolean)).toEqual(['Milo Vantar']);
      // The answer check knows the board and the square apart.
      expect((await playerReports.answers(10)).answers).toMatchObject([{ itemId: board, round: 5, subject: 'club:rep-1|club:rep-5' }]);
      await playerReports.runDue(NIGHT);
      expect((await playerReports.list({ page: 0 })).items.map((i) => [i.title, i.state, i.canMark])).toEqual(expect.arrayContaining([['Mossford 1 × Mossford 5', 'person', false], [`A match, ${id.slice(0, 8)}`, 'person', false]]));
    } finally {
      await alone(async (tx) => {
        for (const t of ['attempts', 'participants', 'matches']) await tx`DELETE FROM ${tx(`football_grid_${t}`)} WHERE match_id = ${id}`;
        await tx`DELETE FROM football_grid_boards WHERE id = ${board}`; await tx`DELETE FROM football_grid_criteria WHERE release_id = ${release}`;
      });
    }
  });

  it('gives "I was right" without the round it was about to a person, never to the answer check', async () => {
    const me = await user();
    const id = await roomMatch('shared_player', ['sp0', 'sp1'], [me.userId]);
    expect(await file({ game: 'shared-player', context: id, kind: 'answer_right', typed: 'Milo Vantar', comment: 'he was at both' }, me)).toBe(true);
    expect((await db.sql`SELECT kind, typed, comment, item_id FROM game_reports`).map((r) => ({ ...r }))).toEqual([{ kind: 'other', typed: null, comment: 'Milo Vantar · he was at both', item_id: null }]);
    expect((await playerReports.answers(10)).answers).toEqual([]);
  });

  it('files a Party Quiz question that was on screen under the bank, and a Football Treble match by itself', async () => {
    const [me, stranger, id, q, unseen] = [await user(), await user(), randomUUID(), await question(), await question()];
    const [{ category_id: category }] = await db.sql<Array<{ category_id: string }>>`SELECT category_id FROM questions WHERE id = ${q}`;
    await db.sql`INSERT INTO matches (id, mode, game_variant, status, state_payload) VALUES (${id}, 'friendly', 'friendly_party_quiz', 'completed', '{"variant": "friendly_party_quiz"}')`;
    await db.sql`INSERT INTO match_players (match_id, user_id, seat) VALUES (${id}, ${me.userId}, 1)`;
    await db.sql`INSERT INTO match_questions (match_id, q_index, question_id, category_id, correct_index, shown_at) VALUES (${id}, 0, ${q}, ${category}, 0, now()), (${id}, 1, ${unseen}, ${category}, 0, NULL)`;
    const party = (round: number | undefined, who = me) => file({ game: 'party-quiz', place: 'match', context: id, ...(round === undefined ? {} : { round }) }, who);
    expect([await party(0), await party(1), await party(9), await party(undefined), await party(0, stranger)]).toEqual([true, false, false, true, false]);
    const treble = await roomMatch('football_treble', [], [me.userId], { game: { phase: 'over' } });
    expect(await file({ game: 'football-treble', context: treble }, me)).toBe(true);
    expect((await rows()).map((r) => `${r.game}/${r.shelf}/${r.item_id}`)).toEqual([`ranked/bank/${q}`, 'party-quiz/null/null', 'football-treble/null/null']);
    await db.sql`DELETE FROM matches WHERE id = ${id}`;
  });

  it('files a card of Football Treble under its question of the bank, and only one that was drawn', async () => {
    const [me, stranger, asked, scouted, never] = [await user(), await user(), await question(), await question(), await question()];
    const leagues = ['ENG', 'ESP', 'ITA', 'GER', 'FRA', 'BRA', 'ARG', 'SAU', 'LEG'];
    const card = (id: string) => ({ id, kind: 'choice', prompt: { en: `Invented ${id}` }, options: ['Grana', 'Velmar', 'Mossford', 'North Field'].map((en) => ({ en })), answer: 0 });
    const content = {
      pack: { leagues: leagues.map((id) => ({ id, name: { en: id }, short: id })), players: leagues.map((league) => ({ id: `${league}-0`, name: `Vento ${league}`, club: 'Grana', league, points: 5 })), challenges: ['c1', 'c2', 'c3'].map(card), scouting: ['s1', 's2'].map(card) },
      lang: 'en', seed: 5, options: { length: 'normal', extras: false },
    };
    const { game } = trebleRoomEngine.start(2, content as never, 0);
    // One card of each deck was drawn; then the table was stored as the online kit stores it.
    const turned = { ...game, deck: [...game.deck.slice(1), game.deck[0]!], scoutDeck: [...game.scoutDeck.slice(1), game.scoutDeck[0]!] };
    const bank = new Map([[game.deck[0]!, asked], [game.scoutDeck[0]!, scouted]]);
    const ids = ['c1', 'c2', 'c3', 's1', 's2'].map((id) => bank.get(id) ?? never);
    const match = await roomMatch('football_treble', ['roster-2026-12-28', ...ids], [me.userId], { game: { game: turned, status: ['in', 'in'], deadline: 0 }, bots: [] });
    await db.sql`UPDATE room_match_content SET content = ${db.sql.json(content as never)} WHERE match_id = ${match}`;
    const report = (ref: string, who = me) => file({ game: 'football-treble', context: match, ref }, who);
    expect([await report(game.deck[0]!), await report(game.scoutDeck[0]!)]).toEqual([true, true]);
    expect([await report(game.deck[1]!), await report('c99'), await report(never), await report(game.deck[0]!, stranger)]).toEqual([false, false, false, false]);
    expect((await rows()).map((r) => `${r.game}/${r.shelf}/${r.item_id}`).sort()).toEqual([`ranked/bank/${asked}`, `ranked/bank/${scouted}`].sort());
  });

  it('files each game where HQ keeps it', async () => {
    const me = await user();
    const [mcq, tf] = [await question(), await question('true_false')];
    const pool = `zq-${createHash('sha256').update(mcq).digest('hex').slice(0, 16)}`;
    const zone = await roomMatch('zone_match', ['zq-a', pool], [me.userId], { game: { match: { usedQuestionIds: [pool], usedNumericIds: [] } } });
    expect(await file({ game: 'zone-match', context: zone, ref: pool }, me)).toBe(true);
    // Made up, and dealt but never asked.
    for (const ref of ['zq-made-up', 'zq-a']) expect(await file({ game: 'zone-match', context: zone, ref }, me)).toBe(false);
    expect(await file({ game: 'zone-match', context: zone }, me)).toBe(true);
    const minuto = await roomMatch('minuto', ['m0', 'm1'], [me.userId]);
    expect(await file({ game: 'minuto', context: minuto, round: 0 }, me)).toBe(true);
    const attempt = randomUUID();
    await db.sql`INSERT INTO daily_challenge_attempts (id, user_id, challenge_type, challenge_day, locale, header, current_index, items, item_states) VALUES (${attempt}, ${me.userId}, 'moneyDrop', current_date, 'en', '{}', 1, ${db.sql.json([{ id: mcq }, { id: tf }, { id: mcq }])}, '[null,null,null]')`;
    expect(await file({ game: 'daily-challenges', place: 'solo', context: attempt, round: 0 }, me)).toBe(true);
    expect(await file({ game: 'daily-challenges', place: 'solo', context: attempt, round: 1 }, me)).toBe(true);
    expect(await file({ game: 'daily-challenges', place: 'solo', context: attempt, round: 1 }, await user())).toBe(false);
    expect(await file({ game: 'daily-challenges', place: 'solo', context: attempt, round: 2 }, me)).toBe(false);
    expect((await rows()).map((r) => `${r.game}/${r.shelf}/${r.item_id}`)).toEqual([
      `zone-match/kickoff/${pool}`, 'zone-match/null/null', 'duels/duel/minuto:m0', `ranked/bank/${mcq}`, `daily-challenges/types/${tf}`,
    ]);
  });

  it('takes a daily only from who played it, and only once the day is out', async () => {
    const [me, stranger] = [await user(), await user()];
    const [past, ahead] = ['2020-03-02', '2099-03-02'];
    for (const day of [past, ahead]) { await daily('pistas_days', day, 'rounds', [{}, {}]); await daily('tenable_days', day, 'list', {}); await daily('draft_days', day, 'setup', {}); }
    try {
      expect(await file({ game: 'pistas', place: 'daily', context: past, round: 1 }, me)).toBe(false);
      for (const day of [past, ahead]) await played('pistas_runs', day, me, { res: [{}, {}] });
      await played('tenable_runs', past, me, { k: 2 });
      await played('draft_runs_classic', past, me, { picks: [null, { p: 1 }] });
      // Opened the day and played nothing of it.
      const idle = await user();
      for (const t of ['pistas_runs', 'tenable_runs', 'draft_runs_classic']) await played(t, past, idle, { res: [], k: 0, picks: [null] });
      for (const game of ['pistas', 'tenable', 'draft'] as const) for (const b of [{ round: 0 }, {}]) expect(await file({ game, place: 'daily', context: past, ...b }, idle), game).toBe(false);
      expect(await file({ game: 'pistas', place: 'daily', context: past, round: 2 }, me)).toBe(false);
      expect(await file({ game: 'pistas', place: 'daily', context: past, round: 1 }, stranger)).toBe(false);
      expect(await gameReportsService.file(body({ game: 'pistas', place: 'daily', context: past, round: 1 }), { kind: 'guest', guestId: randomUUID() }, null)).toBe(false);
      expect(await file({ game: 'pistas', place: 'daily', context: ahead, round: 1 }, me)).toBe(false);
      expect(await file({ game: 'pistas', place: 'daily', context: past, round: 1 }, me)).toBe(true);
      expect(await file({ game: 'tenable', place: 'daily', context: past, round: 4 }, me)).toBe(true);
      expect(await file({ game: 'draft', place: 'daily', context: past }, me)).toBe(true);
      expect((await rows()).map((r) => `${r.game}/${r.shelf}/${r.item_id}`)).toEqual([`pistas/days/${past}:1`, `tenable/days/${past}:0`, 'draft/null/null']);
    } finally {
      for (const t of ['pistas', 'tenable', 'draft']) await db.sql`DELETE FROM ${db.sql(`${t}_days`)} WHERE day IN (${past}, ${ahead})`;
    }
  });

  it('files a Codenames day under the board of the language it was played in, whatever the round', async () => {
    const day = '2020-03-03';
    await daily('codenames_word_days', day, 'boards', { tr: {}, en: {}, ka: {} });
    try {
      for (const lang of ['tr', 'ka', 'pt']) { const me = await user(); await played('codenames_runs', day, me, { lang, flips: [{}] }); expect(await file({ game: 'codenames', place: 'daily', context: day, round: 0 }, me)).toBe(true); }
      // As HQ lists them: en, ka, tr. Portuguese had no board that day and played the English one.
      expect((await rows()).map((r) => r.item_id)).toEqual([`${day}:2`, `${day}:1`, `${day}:0`]);
    } finally { await db.sql`DELETE FROM codenames_word_days WHERE day = ${day}`; }
  });

  it('finds the question of a Sky Shot kick, in the way the day keeps its questions', async () => {
    const [me, day] = [await user(), '2020-03-04'];
    await daily('sky_shot_days', day, 'prompts', { prompts: [{ id: 'rep-sky-0' }, { id: 'rep-sky-1' }, { id: 'rep-sky-2' }] });
    try {
      await played('sky_shot_runs', day, me, { res: [{}], open: true });
      expect([await file({ game: 'sky-shot', place: 'daily', context: day, round: 0 }, me), await file({ game: 'sky-shot', place: 'daily', context: day, round: 1 }, me), await file({ game: 'sky-shot', place: 'daily', context: day, round: 2 }, me)]).toEqual([true, true, false]);
      expect((await rows()).map((r) => `${r.shelf}/${r.item_id}`)).toEqual(['sky/rep-sky-0', 'sky/rep-sky-1']);
    } finally { await db.sql`DELETE FROM sky_shot_days WHERE day = ${day}`; }
  });

  it('asks the older buttons’ own check before it keeps "I was right"', async () => {
    const [me, day] = [await user(), '2020-03-05'];
    const shared = vi.spyOn(sharedPlayerDailyService, 'refused');
    const room = vi.spyOn(roomService, 'refusal');
    await daily('shared_player_days', day, 'pairs', {});
    const id = await roomMatch('tenable', ['l0'], [me.userId], { list: 0 });
    try {
      await played('shared_player_runs', day, me, { res: [{}] });
      const right = (b: Partial<Body>) => file({ kind: 'answer_right', typed: 'Milo Vantar', round: 0, ...b }, me);
      const pair = { game: 'shared-player', place: 'daily', context: day } as const;
      shared.mockResolvedValue(null); room.mockResolvedValue(null);
      expect([await right(pair), await right({ game: 'tenable', context: id })]).toEqual([false, false]);
      const refusal = { release: 'rel', subject: 'club-a|club-b', resolvedPid: null };
      shared.mockResolvedValue({ runId: 'r', refusal }); room.mockResolvedValue({ ...refusal, subject: 'l0', game: 'tenable' });
      expect([await right(pair), await right({ game: 'tenable', context: id })]).toEqual([true, true]);
      expect(shared).toHaveBeenLastCalledWith({ kind: 'member', userId: me.userId }, day, 0, 'Milo Vantar');
      expect(room).toHaveBeenLastCalledWith(id, me.userId, 0, 'Milo Vantar');
      expect(await right({ ...pair, round: 1 })).toBe(false);
      // Names that cannot be loaded now are no reason to lose it.
      room.mockRejectedValue(new Error('names not loaded'));
      expect(await right({ game: 'tenable', context: id, typed: 'Teo Grana' })).toBe(true);
      expect((await db.sql`SELECT item_id, subject FROM game_reports ORDER BY created_at`).map((r) => Object.values(r))).toEqual([[`${day}:0`, 'club-a|club-b'], ['tenable:l0', 'l0'], ['tenable:l0', null]]);
    } finally { shared.mockRestore(); room.mockRestore(); await db.sql`DELETE FROM shared_player_days WHERE day = ${day}`; }
  });

  it('takes an Auction footballer only from somebody of that table, and only one who was on it', async () => {
    const [me, stranger, id, bought, other] = [await user(), await user(), randomUUID(), randomUUID(), randomUUID()];
    const seats = [{ squad: { ATT: [{ id: bought }], GK: [] } }, { squad: { ATT: [], GK: [{ id: `transfer:${other}` }] } }];
    await db.sql`INSERT INTO matches (id, mode, game_variant, status, state_payload) VALUES (${id}, 'auction', 'auction', 'completed', ${db.sql.json({ auctionVersion: 2, seats })})`;
    await db.sql`INSERT INTO match_players (match_id, user_id, seat) VALUES (${id}, ${me.userId}, 1)`;
    const about = (ref: string | undefined, who = me) => file({ game: 'auction', place: 'match', context: id, ...(ref ? { ref } : {}), kind: 'picture_or_name_wrong' }, who);
    expect(await about(randomUUID())).toBe(false);
    expect(await about(bought, stranger)).toBe(false);
    expect(await about(bought)).toBe(true);
    expect(await about(undefined, stranger)).toBe(false);
    await db.sql`DELETE FROM game_reports`;
    // The result is on screen a moment before the table is saved.
    const unsaved = randomUUID();
    live.table = { phase: 'finished', seats: [{ userId: me.userId, team: { slots: { ATT: [{ id: bought }] } } }] };
    const early = (ref: string, who = me) => file({ game: 'auction', place: 'match', context: unsaved, ref }, who);
    expect([await early(bought, stranger), await early(randomUUID()), await early(bought)]).toEqual([false, false, true]);
    live.table = null;
    await db.sql`DELETE FROM matches WHERE id = ${id}`;
  });

  it('finds the question of a free kick the player means, and the spin by its number from zero', async () => {
    const [me, first, second] = [await user(), await question(), await question()];
    const [kick] = await db.sql<Array<{ id: string }>>`INSERT INTO free_kicks_rounds (user_id, stake_coins, pot_coins, server_seed, commit_hash, status, phase, settled_at) VALUES (${me.userId}, 5, 5, 's', 'c', 'lost', 'settled', now()) RETURNING id`;
    const [spin] = await db.sql<Array<{ id: string }>>`INSERT INTO squad_spin_rounds (user_id, stake_coins, reels, pot_milli, steps_bp, calibration_day, server_seed, commit_hash, status, phase, settled_at) VALUES (${me.userId}, 50, 3, 1, '{}', current_date, 's', 'c', 'lost', 'settled', now()) RETURNING id`;
    const criteria = await db.sql<Array<{ id: string }>>`INSERT INTO squad_spin_criteria (id, family, criterion_key, label_en, label_ka) VALUES (gen_random_uuid(), 'club', 'rep-club', 'North Field', 'North Field'), (gen_random_uuid(), 'country', 'rep-nation', 'Vantaria', 'Vantaria') RETURNING id`;
    const combos = await db.sql<Array<{ id: string }>>`INSERT INTO squad_spin_combos (reels, club_id, nation_id, position_group, answer_ids, n_answers, tier) SELECT 3, ${criteria[0]!.id}, ${criteria[1]!.id}, p, ARRAY[gen_random_uuid()], 1, 't4' FROM unnest(ARRAY['GK', 'DEF']) p RETURNING id`;
    try {
      for (const [i, q] of [first, second].entries()) await db.sql`INSERT INTO free_kicks_events (round_id, user_id, attack, state_version, event_type, question_id) VALUES (${kick!.id}, ${me.userId}, 0, ${i}, 'question_dealt', ${q})`;
      const about = (b: Partial<Body>) => file({ game: 'free-kicks', place: 'solo', context: kick!.id, ...b }, me);
      expect(await about({ round: 0, ref: first })).toBe(true);
      expect(await about({ round: 0, ref: await question() })).toBe(false);
      expect(await about({ round: 0, kind: 'other' })).toBe(true);
      expect((await rows()).map((r) => r.item_id)).toEqual([first, null]);
      for (const [i, c] of combos.entries()) await db.sql`INSERT INTO squad_spin_events (round_id, user_id, state_version, event_type, spin_index, combo_id) VALUES (${spin!.id}, ${me.userId}, ${i}, 'spin_dealt', ${i + 1}, ${c.id})`;
      await db.sql`DELETE FROM game_reports`;
      for (const round of [0, 1]) expect(await file({ game: 'squad-spin', place: 'solo', context: spin!.id, round }, me)).toBe(true);
      expect((await rows()).map((r) => r.item_id)).toEqual(combos.map((c) => c.id));
    } finally {
      await db.sql`DELETE FROM free_kicks_events WHERE round_id = ${kick!.id}`; await db.sql`DELETE FROM free_kicks_rounds WHERE id = ${kick!.id}`;
      await db.sql`DELETE FROM squad_spin_events WHERE round_id = ${spin!.id}`; await db.sql`DELETE FROM squad_spin_rounds WHERE id = ${spin!.id}`;
      await db.sql`DELETE FROM squad_spin_combos WHERE id IN ${db.sql(combos.map((c) => c.id))}`; await db.sql`DELETE FROM squad_spin_criteria WHERE id IN ${db.sql(criteria.map((c) => c.id))}`;
    }
  });

  it('stops at the day’s budget however many are sent at once', async () => {
    const me = await user();
    const id = await roomMatch('dato_falso', ['df0'], [me.userId]);
    const sent = await Promise.all(Array.from({ length: 30 }, (_, i) => file({ context: id, round: 0, kind: 'answer_right', typed: `name ${i}` }, me)));
    expect(sent.filter(Boolean)).toHaveLength(20);
    expect(await rows()).toHaveLength(20);
  });

  /** Reports written straight into the table: many players about one thing. */
  const many = (n: number, kind: string, who: string, typed: string | null = null) => db.sql`
    INSERT INTO game_reports (game, place, context, round, shelf, item_id, kind, typed, locale, user_id, created_at)
    SELECT 'dato-falso', 'room', 'm' || g, 0, 'room', 'dato_falso:rep-df0', ${kind}, ${typed}, 'en', ${who}::uuid, now() - make_interval(secs => ${n} - g) FROM generate_series(1, ${n}) g`;

  it('reads a backlog in portions, and hands out no more answers than can be called back at once', async () => {
    const me = await user();
    await many(BATCH + 1, 'question_wrong', me.userId);
    const group = () => db.sql.begin((t) => groupReports(t as never));
    expect([await group(), await group(), await group()]).toEqual([BATCH, 1, 0]);
    expect(await items()).toHaveLength(1);
    await many(BATCH + 1, 'answer_right', me.userId, 'Milo Vantar');
    const first = (await playerReports.answers(500)).answers;
    expect(first.map((x) => x.ids.length)).toEqual([BATCH]);
    expect(await playerReports.answersRead(first[0].ids)).toEqual({ read: BATCH });
    expect((await playerReports.answers(500)).answers.map((x) => x.ids.length)).toEqual([1]);
  });

  it('forgets who wrote a report and their words after 90 days, with the reader off, and still reads what it was about', async () => {
    const me = await user();
    setSwitch('report-reader', false);
    await db.sql`INSERT INTO wordgame_reports (game, source, context_id, round, release_id, subject, typed, norm, user_id) VALUES ('shared_player', 'daily', ${randomUUID()}, 0, 'rel', 'a|b', 'Teo Grana', 'teo grana', ${me.userId})`;
    await db.sql.begin((t) => takeOld(t as never, 5));
    await many(1, 'question_wrong', me.userId);
    await db.sql`UPDATE game_reports SET comment = 'the club is wrong' WHERE kind = 'question_wrong'`;
    expect(await playerReports.tidy()).toBe(0);
    await db.sql`UPDATE game_reports SET stored_at = now() - interval '91 days'`;
    expect(await playerReports.tidy()).toBe(2);
    expect(await playerReports.tidy()).toBe(0);
    for (const r of await db.sql`SELECT user_id, guest_id, typed, comment FROM game_reports`) expect(Object.values(r)).toEqual([null, null, null, null]);
    expect(await db.sql.begin((t) => takeOld(t as never, 5))).toBe(0);
    expect((await playerReports.answers(10)).answers).toEqual([]);
    await db.sql.begin((t) => groupReports(t as never));
    expect(await items()).toMatchObject([{ item_id: 'dato_falso:rep-df0', players: 1, state: 'waiting' }]);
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
    expect(await file({ game: 'auction', place: 'match', ref: randomUUID() }, me)).toBe(false);
    for (const game of ['auction', 'football-grid', 'party-quiz'] as const) for (const b of [{ round: 0 }, {}]) expect(await file({ game, place: 'match', ...b }, me), game).toBe(false);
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
    // The player writes another complaint over it: the same row, and still a new report.
    await db.sql`UPDATE game_feedback SET rating = 1, comment = 'now nothing opens', updated_at = now() + interval '1 second' WHERE user_id = ${a.userId}`;
    expect([await take(10), await take(10)]).toEqual([1, 0]);
    await playerReports.runDue(NIGHT);
    expect((await playerReports.list({ page: 0 })).items.map((i) => [i.title, i.state, i.comments])).toEqual(expect.arrayContaining([['A comment left with few stars', 'person', ['number four is wrong']], ['A comment left with few stars', 'person', ['now nothing opens']]]));
  });

  it('puts a reported bank question first in the Question Checker’s turn, and hears what became of it', async () => {
    const id = await question();
    for (const who of [await user(), await user()]) {
      const attempt = randomUUID();
      await db.sql`INSERT INTO daily_challenge_attempts (id, user_id, challenge_type, challenge_day, locale, header, current_index, items, item_states) VALUES (${attempt}, ${who.userId}, 'moneyDrop', current_date, 'en', '{}', 0, ${db.sql.json([{ id }])}, '[null]')`;
      expect(await file({ game: 'daily-challenges', place: 'solo', context: attempt, round: 0 }, who)).toBe(true);
    }
    await playerReports.runDue(NIGHT);
    expect(await items()).toMatchObject([{ game: 'ranked', item_id: id, state: 'asked', players: 2 }]);
    expect((await db.sql`SELECT doubts FROM harness.question_watch WHERE question_id = ${id}`)[0].doubts).toBe(1);
    await playerReports.runDue(NIGHT);
    expect((await items())[0].state).toBe('asked');
    // Nobody objects: fine only when two makers said yes to exactly these words, whenever that was. (`said`: their two verdicts.)
    const turn = async (said: string[], over = {}, codex = 'gpt-6.3-astra') => {
      await db.sql`DELETE FROM content_checks WHERE game = 'bank' AND item_id = ${id}`;
      await db.sql`UPDATE harness.report_items SET state = 'asked', said = '', decided_at = NULL, asked_at = now() - interval '1 hour'`;
      await db.sql`UPDATE harness.question_watch SET asked_at = now(), seen_at = now(), doubts = 0 WHERE question_id = ${id}`;
      for (const [i, verdict] of said.entries()) await db.sql`INSERT INTO content_checks ${db.sql({ game: 'bank', item_id: id, checker: ['codex', 'claude'][i]!, model: [codex, 'claude-opus-5-6'][i]!, content_hash: await hashNow(id), verdict, how: 'known', checked_at: new Date(Date.now() - 86_400_000), ...over })}`;
      await playerReports.runDue(NIGHT);
      const [i] = await items();
      return [i!.state, i!.said];
    };
    const open = ['person', 'Not both checkers could say that it is right'];
    expect(await turn(['unsure', 'unsure'])).toEqual(open);
    expect(await turn(['ok', 'unsure'])).toEqual(open);
    expect(await turn(['ok', 'ok'], { content_hash: 'of an older text' })).toEqual(open);
    // A second Claude in Codex's place: two answers of one maker.
    expect(await turn(['ok', 'ok'], {}, 'claude-sonnet-5-6')).toEqual(open);
    expect(await turn(['ok', 'ok'])).toEqual(['fine', 'Both checkers call it right']);
    // A picture that came to it after it was handed on.
    await db.sql`UPDATE question_payloads SET payload = payload || '{"image": "https://pictures.example/a.png"}' WHERE question_id = ${id}`;
    expect(await turn(['ok', 'ok'])).toEqual(['person', 'It has a picture, and the checkers see only text']);
    await db.sql`UPDATE question_payloads SET payload = payload - 'image' WHERE question_id = ${id}`;
    // Its two days count from the report, not from the night it was handed on.
    await db.sql`UPDATE harness.question_watch SET asked_at = 'epoch', doubts = 1 WHERE question_id = ${id}`;
    await db.sql`UPDATE harness.report_items SET state = 'asked', decided_at = NULL, asked_at = now(), waiting_since = now() - interval '47 hours'`;
    await playerReports.runDue(NIGHT);
    expect((await items())[0].state).toBe('asked');
    await db.sql`UPDATE harness.report_items SET waiting_since = now() - interval '49 hours'`;
    await playerReports.runDue(NIGHT);
    expect((await items())[0]).toMatchObject({ state: 'person', said: 'The checkers did not get to it in 2 days' });
    await db.sql`UPDATE harness.report_items SET state = 'asked', decided_at = NULL, asked_at = now() - interval '1 hour'`;
    await db.sql`UPDATE questions SET status = 'archived' WHERE id = ${id}`;
    await db.sql`UPDATE harness.question_watch SET asked_at = now(), doubts = 2, off_at = now(), off_reason = 'Codex: wrong' WHERE question_id = ${id}`;
    await playerReports.runDue(NIGHT);
    expect((await items())[0]).toMatchObject({ state: 'out', said: 'Codex: wrong' });
  });

  it('sends a Kick Off question to the checkers when players’ answers say it is wrong, once, and never over a person', async () => {
    const add = async (n: string, picks: number[], enabled = true) => {
      const id = `rep-df-strange-${n}`;
      const payload = { prompt: text(`Which club wears violet ${n}`), options: ['North Field', 'Mossford', 'Grana', 'Velmar'].map(text), correctIndex: 1, category: { id: 'c', name: text('Clubs') } };
      await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags, enabled) VALUES ('zone_match', ${id}, 'easy', ${id}, ${db.sql.json(payload)}, ARRAY['mcq'], ${enabled})`;
      await db.sql`INSERT INTO room_item_crowd (game, item_id, picks) VALUES ('zone_match', ${id}, ${picks})`;
      return id;
    };
    try {
      const nobody = await add('nobody', [14, 2, 14, 10]);
      const same = await add('same', [21, 15, 2, 2]);
      await add('hard', [14, 12, 10, 4]); await add('few', [20, 0, 5, 4]); await add('off', [40, 0, 0, 0], false);
      const person = await add('person', [40, 0, 0, 0]);
      await db.sql`INSERT INTO harness.report_items (game, shelf, item_id, kinds, players, first_at, last_at, state, decided_at, decided_by) VALUES ('zone-match', 'kickoff', ${person}, ARRAY['question_wrong'], 1, now(), now(), 'fine', now(), 'Milo')`;
      // An editor called it fine before anybody reported it.
      const fine = await add('fine', [40, 0, 0, 0]);
      await contentMarks.set('zone-match', 'kickoff', { itemId: fine, mark: 'good', reasons: [], note: '', title: 'Invented', lines: [], tags: [], madeBy: '' }, 'u');
      expect(await takeStrange(db.sql)).toBe(2);
      await db.sql`DELETE FROM harness.content_marks WHERE item_id = ${fine}`;
      await db.sql`UPDATE room_pool SET enabled = false WHERE item_id = ${fine}`;
      expect((await items()).filter((i) => i.kinds.includes('strange'))).toMatchObject([{ item_id: nobody, state: 'waiting', players: 0 }, { item_id: same, state: 'waiting' }]);
      expect((await playerReports.list({ page: 0, state: 'waiting' })).items.find((i) => i.itemId === same)).toMatchObject({ picked: { right: 15, wrong: 21, all: 40 } });
      // Called right: it is only hard, and is not asked again.
      await db.sql`UPDATE harness.report_items SET state = 'fine', decided_at = now() WHERE item_id = ${nobody}`;
      expect(await takeStrange(db.sql)).toBe(0);
      expect((await items()).find((i) => i.item_id === nobody)!.state).toBe('fine');
      // One a player had reported and the checkers called fine is opened again.
      await db.sql`UPDATE harness.report_items SET kinds = ARRAY['question_wrong'] WHERE item_id = ${nobody}`;
      expect(await takeStrange(db.sql)).toBe(1);
      expect((await items()).find((i) => i.item_id === nobody)).toMatchObject({ state: 'waiting', kinds: ['question_wrong', 'strange'] });
      // A person who decides at that very moment is not overruled.
      await db.sql`UPDATE harness.report_items SET kinds = ARRAY['question_wrong'], state = 'fine', decided_at = now(), decided_by = NULL WHERE item_id = ${nobody}`;
      const hand = await db.sql.reserve();
      try {
        await hand`BEGIN`;
        await hand`UPDATE harness.report_items SET said = 'Milo called it fine', decided_by = 'Milo' WHERE item_id = ${nobody}`;
        const reader = takeStrange(db.sql);
        await vi.waitFor(async () => expect((await hand`SELECT 1 FROM pg_locks WHERE NOT granted`).length).toBeGreaterThan(0), { timeout: 5000 });
        await hand`COMMIT`;
        expect(await reader).toBe(0);
      } finally { hand.release(); }
      expect((await items()).find((i) => i.item_id === nobody)).toMatchObject({ state: 'fine', kinds: ['question_wrong'] });
      await db.sql`UPDATE harness.report_items SET decided_by = NULL WHERE item_id = ${nobody}`;
      expect(await takeStrange(db.sql)).toBe(1);
      // By night the reader hands them on by itself: these are no copies of a bank question, so they are asked in a round.
      await playerReports.runDue(NIGHT);
      expect((await items()).filter((i) => i.state === 'asked').map((i) => i.item_id)).toEqual([nobody, same]);
      // It takes new ones only when somebody has switched that on.
      const late = await add('late', [30, 2, 2, 2]);
      const nextNight = () => db.sql`UPDATE harness.makers SET last_ok_at = NULL, finished_at = NULL WHERE id = 'report-reader'`;
      const taken = async () => (await items()).some((i) => i.item_id === late);
      await nextNight();
      await playerReports.runDue(NIGHT);
      expect(await taken()).toBe(false);
      await db.sql`INSERT INTO harness.policies (key, value, note) VALUES ('reports.strange', 'true', 'test')`;
      await nextNight();
      await playerReports.runDue(NIGHT);
      expect(await taken()).toBe(true);
      // Once a night: what comes up later the same night waits for the next.
      const later = await add('later', [30, 2, 2, 2]);
      await playerReports.runDue(NIGHT);
      expect((await items()).some((i) => i.item_id === later)).toBe(false);
    } finally {
      await db.sql`DELETE FROM harness.policies WHERE key = 'reports.strange'`;
      await db.sql`DELETE FROM room_item_crowd WHERE item_id LIKE 'rep-df-strange-%'`;
    }
  });

  it('gives a reported question with a picture to a person: the checkers see only text', async () => {
    const [id, me, attempt] = [await question(), await user(), randomUUID()];
    await db.sql`UPDATE question_payloads SET payload = payload || '{"image": "https://pictures.example/a.png"}' WHERE question_id = ${id}`;
    await db.sql`INSERT INTO daily_challenge_attempts (id, user_id, challenge_type, challenge_day, locale, header, current_index, items, item_states) VALUES (${attempt}, ${me.userId}, 'moneyDrop', current_date, 'en', '{}', 0, ${db.sql.json([{ id }])}, '[null]')`;
    await file({ game: 'daily-challenges', place: 'solo', context: attempt, round: 0 }, me);
    await playerReports.runDue(NIGHT);
    expect((await items())[0]).toMatchObject({ state: 'person', said: 'It has a picture, and the checkers see only text' });
  });

  /** The question had its turn since it was handed on, and both makers call it right. */
  const bothAgree = async (id: string) => {
    for (const [checker, model] of [['codex', 'gpt-6.3-astra'], ['claude', 'claude-opus-5-6']] as const) {
      await db.sql`INSERT INTO content_checks (game, item_id, checker, model, content_hash, verdict, how) VALUES ('bank', ${id}, ${checker}, ${model}, ${await hashNow(id)}, 'ok', 'known') ON CONFLICT DO NOTHING`;
    }
    await db.sql`UPDATE harness.report_items SET state = 'asked', decided_at = NULL, asked_at = now() - interval '1 hour'`;
    await db.sql`UPDATE harness.question_watch SET asked_at = now(), doubts = 0 WHERE question_id = ${id}`;
  };

  it('takes a yes to the bank question for its Kick Off copy only when both say the same', async () => {
    const id = await question();
    const [{ copy }] = await db.sql<Array<{ copy: string }>>`SELECT 'zq-' || left(encode(sha256(convert_to(${id}::text, 'UTF8')), 'hex'), 16) AS copy`;
    await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags, enabled)
      SELECT 'zone_match', ${copy}, 'easy', ${copy}, jsonb_build_object('prompt', q.prompt, 'options', (SELECT jsonb_agg(o -> 'text' ORDER BY n) FROM jsonb_array_elements(p.payload -> 'options') WITH ORDINALITY x(o, n)), 'correctIndex', 0, 'category', jsonb_build_object('id', q.category_id)), ARRAY['mcq'], true
        FROM questions q JOIN question_payloads p ON p.question_id = q.id WHERE q.id = ${id}`;
    try {
      await db.sql`INSERT INTO harness.report_items (game, shelf, item_id, kinds, players, first_at, last_at) VALUES ('zone-match', 'kickoff', ${copy}, ARRAY['question_wrong'], 1, now(), now())`;
      await playerReports.runDue(NIGHT);
      expect((await items())[0].state).toBe('asked');
      await bothAgree(id);
      await playerReports.runDue(NIGHT);
      expect((await items())[0]).toMatchObject({ state: 'fine', said: 'Both checkers call it right' });
      // One language of the copy was put right, or wrong, by itself: before it is handed on, and after.
      const other = { state: 'person', said: 'Kick Off asks it in other words than the question bank, and the checkers read the bank' };
      await db.sql`UPDATE room_pool SET payload = jsonb_set(payload, '{prompt,ka}', '"another text"') WHERE item_id = ${copy}`;
      await bothAgree(id);
      await playerReports.runDue(NIGHT);
      expect((await items())[0]).toMatchObject(other);
      await db.sql`DELETE FROM harness.question_watch WHERE question_id = ${id}`;
      await db.sql`UPDATE harness.report_items SET state = 'waiting', said = '', decided_at = NULL`;
      await playerReports.runDue(NIGHT);
      expect((await items())[0]).toMatchObject(other);
      expect(await db.sql`SELECT 1 FROM harness.question_watch WHERE question_id = ${id}`).toHaveLength(0);
    } finally { await db.sql`DELETE FROM room_pool WHERE item_id = ${copy}`; }
  });

  it('leaves what a player wrote himself to a person, whatever the checkers say of the question', async () => {
    const [id, me, attempt] = [await question(), await user(), randomUUID()];
    await db.sql`INSERT INTO daily_challenge_attempts (id, user_id, challenge_type, challenge_day, locale, header, current_index, items, item_states) VALUES (${attempt}, ${me.userId}, 'moneyDrop', current_date, 'en', '{}', 0, ${db.sql.json([{ id }])}, '[null]')`;
    await file({ game: 'daily-challenges', place: 'solo', context: attempt, round: 0, comment: 'he left the year before' }, me);
    await playerReports.runDue(NIGHT);
    expect((await items())[0]).toMatchObject({ state: 'asked', kinds: ['question_wrong'] });
    await bothAgree(id);
    await playerReports.runDue(NIGHT);
    expect((await items())[0]).toMatchObject({ state: 'person', said: expect.stringContaining('read it') });
  });

  it('looks at one that only a country is dealt as long as nobody has taken it out there, also when the report itself shuts its gate', async () => {
    const [id, me, attempt] = [await question(), await user(), randomUUID()];
    try {
      await db.sql`UPDATE questions SET visibility = 'local', ranked_eligible = false WHERE id = ${id}`;
      await db.sql`INSERT INTO daily_home_items (challenge_type, market, question_id, why, ready_at) VALUES ('moneyDrop', 'ge', ${id}, 'Of Tarnwick', now())`;
      await db.sql`INSERT INTO harness.policies (key, value) VALUES ('local_desk.gate.ge', '"spot_check"') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
      const open = async () => (await db.sql<Array<{ yes: boolean }>>`SELECT harness.local_item_open('moneyDrop', 'ge', ${id}) AS yes`)[0]!.yes;
      expect(await open()).toBe(true);
      await db.sql`INSERT INTO daily_challenge_attempts (id, user_id, challenge_type, challenge_day, locale, header, current_index, items, item_states) VALUES (${attempt}, ${me.userId}, 'moneyDrop', current_date, 'en', '{}', 0, ${db.sql.json([{ id }])}, '[null]')`;
      await file({ game: 'daily-challenges', place: 'solo', context: attempt, round: 0 }, me);
      expect(await open()).toBe(false);
      await playerReports.runDue(NIGHT);
      expect((await items())[0]).toMatchObject({ item_id: id, state: 'asked' });
      expect(await db.sql`SELECT 1 FROM harness.question_watch WHERE question_id = ${id}`).toHaveLength(1);
      // One that only a show may use is no game's, whatever stands in the list.
      await db.sql`DELETE FROM harness.question_watch WHERE question_id = ${id}`;
      await db.sql`UPDATE harness.report_items SET state = 'waiting', said = '', decided_at = NULL`;
      await db.sql`UPDATE questions SET visibility = 'wl_private' WHERE id = ${id}`;
      await playerReports.runDue(NIGHT);
      expect((await items())[0]).toMatchObject({ state: 'gone' });
      await db.sql`UPDATE questions SET visibility = 'local' WHERE id = ${id}`;
      // Taken out for its country, nothing deals it any more.
      await db.sql`DELETE FROM harness.question_watch WHERE question_id = ${id}`;
      await db.sql`UPDATE harness.report_items SET state = 'waiting', said = '', decided_at = NULL`;
      await db.sql`UPDATE daily_home_items SET out_at = now() WHERE question_id = ${id}`;
      await playerReports.runDue(NIGHT);
      expect((await items())[0]).toMatchObject({ state: 'gone' });
    } finally {
      await db.sql`DELETE FROM daily_home_items WHERE question_id = ${id}`;
      await db.sql`UPDATE harness.policies SET value = '"wait_for_good"' WHERE key = 'local_desk.gate.ge'`;
    }
  });

  it('lets nobody rewrite a question while its report is being decided', async () => {
    const id = await question();
    await db.sql`INSERT INTO harness.report_items (game, shelf, item_id, kinds, players, first_at, last_at) VALUES ('ranked', 'bank', ${id}, ARRAY['question_wrong'], 1, now(), now())`;
    const row = { game: 'ranked', shelf: 'bank', item_id: id, state: 'waiting', kinds: ['question_wrong'], players: 1, tries: 0, asked_at: null } as const;
    const edit = (table: 'questions' | 'question_payloads') => db.sql.begin(async (t) => {
      await t`SET LOCAL lock_timeout = '200ms'`;
      await (table === 'questions' ? t`UPDATE questions SET prompt = prompt WHERE id = ${id}` : t`UPDATE question_payloads SET payload = payload WHERE question_id = ${id}`);
    }).then(() => 'written', (err: { code?: string }) => err.code);
    const tried = await db.sql.begin(async (t) => {
      expect(await handToChecker(t as never, [{ ...row, kinds: [...row.kinds] }], new Map([[`ranked|bank|${id}`, id]]), new Date())).toBe(1);
      return [await edit('questions'), await edit('question_payloads')];
    });
    expect(tried).toEqual(['55P03', '55P03']);
    expect(await edit('questions')).toBe('written');
  });

  it('gives a reported question to a person when a person has kept exactly these words before', async () => {
    const [id, me, attempt] = [await question(), await user(), randomUUID()];
    await db.sql`INSERT INTO content_checks (game, item_id, checker, content_hash, verdict, how, note) VALUES ('bank', ${id}, 'person', ${await hashNow(id)}, 'ok', 'known', 'Kept by Ana')`;
    await db.sql`INSERT INTO daily_challenge_attempts (id, user_id, challenge_type, challenge_day, locale, header, current_index, items, item_states) VALUES (${attempt}, ${me.userId}, 'moneyDrop', current_date, 'en', '{}', 0, ${db.sql.json([{ id }])}, '[null]')`;
    await file({ game: 'daily-challenges', place: 'solo', context: attempt, round: 0 }, me);
    await playerReports.runDue(NIGHT);
    expect((await items())[0]).toMatchObject({ state: 'person', said: 'A person kept it before, exactly as it reads now' });
    // No doubt is raised: the checkers' answers would not count.
    expect(await db.sql`SELECT 1 FROM harness.question_watch WHERE question_id = ${id}`).toHaveLength(0);
    // They changed it since: the checkers' again.
    await db.sql`UPDATE content_checks SET content_hash = 'of an older text' WHERE item_id = ${id}`;
    await db.sql`UPDATE harness.report_items SET state = 'waiting', decided_at = NULL`;
    await playerReports.runDue(NIGHT);
    expect((await items())[0].state).toBe('asked');
  });
  it('leaves a bank question waiting while the Question Checker is off', async () => {
    const [id, me, attempt] = [await question(), await user(), randomUUID()];
    await db.sql`UPDATE harness.policies SET value = 'false' WHERE key = 'content_check.bank.on'`;
    await db.sql`INSERT INTO daily_challenge_attempts (id, user_id, challenge_type, challenge_day, locale, header, current_index, items, item_states) VALUES (${attempt}, ${me.userId}, 'moneyDrop', current_date, 'en', '{}', 0, ${db.sql.json([{ id }])}, '[null]')`;
    await file({ game: 'daily-challenges', place: 'solo', context: attempt, round: 0 }, me);
    await playerReports.runDue(NIGHT);
    expect((await items())[0].state).toBe('waiting');
    expect(await db.sql`SELECT 1 FROM harness.question_watch WHERE question_id = ${id}`).toHaveLength(0);
    // Nobody got to it in two days: a person looks. What it is said again meanwhile changes nothing.
    const waited = (hours: number) => db.sql`UPDATE harness.report_items SET waiting_since = now() - make_interval(hours => ${hours}) WHERE item_id = ${id}`;
    const again = async (kind: string) => {
      const [who, theirs] = [await user(), randomUUID()];
      await db.sql`INSERT INTO daily_challenge_attempts (id, user_id, challenge_type, challenge_day, locale, header, current_index, items, item_states) VALUES (${theirs}, ${who.userId}, 'moneyDrop', current_date, 'en', '{}', 0, ${db.sql.json([{ id }])}, '[null]')`;
      expect(await file({ game: 'daily-challenges', place: 'solo', context: theirs, round: 0, kind }, who)).toBe(true);
    };
    const late = { state: 'person', said: 'The checkers did not get to it in 2 days' };
    await waited(47);
    await again('question_wrong');
    await playerReports.runDue(NIGHT);
    expect((await items())[0]).toMatchObject({ state: 'waiting', players: 2 });
    await waited(49);
    await again('question_wrong');
    // The checker is on again this very night: too late for this one, it is not handed on for two more days.
    await db.sql`UPDATE harness.policies SET value = 'true' WHERE key = 'content_check.bank.on'`;
    await playerReports.runDue(NIGHT);
    expect((await items())[0]).toMatchObject({ ...late, players: 3 });
    expect(await db.sql`SELECT 1 FROM harness.question_watch WHERE question_id = ${id}`).toHaveLength(0);
    // Opened again by another kind of complaint: its two days begin now.
    await db.sql`UPDATE harness.policies SET value = 'false' WHERE key = 'content_check.bank.on'`;
    await again('translation_wrong');
    await playerReports.runDue(NIGHT);
    expect((await items())[0].state).toBe('waiting');
  });

  it('finds what waited too long behind any number of others', async () => {
    await db.sql`UPDATE harness.policies SET value = 'false' WHERE key = 'content_check.bank.on'`;
    const ids = await Promise.all(Array.from({ length: 201 }, () => question()));
    const last = ids[200]!;
    // Two hundred that more players reported go before it every night.
    await db.sql`INSERT INTO harness.report_items (game, shelf, item_id, title, kinds, players, first_at, last_at, waiting_since)
      SELECT 'ranked', 'bank', x.id, 'q', ARRAY['question_wrong'], CASE WHEN x.id = ${last} THEN 1 ELSE 5 END, now(), now(), CASE WHEN x.id = ${last} THEN now() - interval '49 hours' ELSE now() END FROM unnest(${ids}::text[]) AS x(id)`;
    await playerReports.runDue(NIGHT);
    expect((await items()).filter((i) => i.state !== 'waiting').map((i) => [i.item_id, i.state])).toEqual([[last, 'person']]);
    // More of them than one step takes, and the checker is on again: the rest wait for the next step, none is handed on.
    await db.sql`UPDATE harness.policies SET value = 'true' WHERE key = 'content_check.bank.on'`;
    await db.sql`UPDATE harness.report_items SET waiting_since = now() - interval '49 hours'`;
    await playerReports.runDue(NIGHT);
    const states = (await items()).map((i) => i.state);
    expect(['person', 'waiting', 'asked'].map((s) => states.filter((x) => x === s).length)).toEqual([51, 150, 0]);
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

  it('never overrules a person who called it fine before anybody reported it', async () => {
    const bad = () => db.sql`SELECT 1 FROM harness.content_marks WHERE member_id = 'report-reader'`;
    const good = (game: string, shelf: string, itemId: string) => contentMarks.set(game, shelf, { itemId, mark: 'good', reasons: [], note: '', title: 'Invented', lines: [], tags: [], madeBy: '' }, 'u');
    await good('dato-falso', 'room', 'dato_falso:rep-df0');
    await reportCards();
    await playerReports.runDue(NIGHT);
    await answer((await open())[0], () => false);
    await playerReports.runDue(NIGHT);
    expect((await items()).map((i) => i.state)).toEqual(['person', 'out', 'person']);
    expect((await items())[0].said).toMatch(/^Milo called it fine, and both checkers object\. /);
    expect(await bad()).toHaveLength(1);
    // A bank question is not handed to the Question Checker, which would take it off.
    const [id, me, attempt] = [await question(), await user(), randomUUID()];
    await db.sql`INSERT INTO daily_challenge_attempts (id, user_id, challenge_type, challenge_day, locale, header, current_index, items, item_states) VALUES (${attempt}, ${me.userId}, 'moneyDrop', current_date, 'en', '{}', 0, ${db.sql.json([{ id }])}, '[null]')`;
    await file({ game: 'daily-challenges', place: 'solo', context: attempt, round: 0 }, me);
    const [r] = await db.sql<Array<{ game: string; shelf: string }>>`SELECT game, shelf FROM game_reports WHERE item_id = ${id}`;
    await good(r.game, r.shelf, id);
    await playerReports.runDue(NIGHT);
    expect((await items()).find((i) => i.item_id === id)).toMatchObject({ state: 'person', said: 'Milo called it fine before' });
    expect(await db.sql`SELECT 1 FROM harness.question_watch WHERE question_id = ${id}`).toHaveLength(0);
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

  it('holds back the highest price before a round: what a failed run hid, and what a dear one cost', async () => {
    await reportCards();
    const spend = async (cents: number, status: string, asked: number, game = 'player_reports') => {
      const [round] = await db.sql<Array<{ id: string }>>`INSERT INTO harness.content_rounds (game, status, asked, finished_at) VALUES (${game}, 'done', ${db.sql.json(Array.from({ length: asked }, () => ({})) as never)}, now()) RETURNING id`;
      const [job] = await db.sql<Array<{ id: string }>>`INSERT INTO harness.jobs (kind, agent_slug, content_round_id, input) VALUES ('content_check', 'answer-checker-codex', ${round.id}, '{}') RETURNING id`;
      await db.sql`INSERT INTO harness.runs (job_id, agent_slug, provider, model, prompt_version, worker, status, cost_cents) VALUES (${job.id}, 'answer-checker-codex', 'codex', 'm', 'v', 'w', ${status}, ${cents})`;
      return round.id;
    };
    expect(await spentToday(db.sql as never)).toEqual({ cents: 0, perItem: ITEM_CENTS });
    await spend(0, 'timeout', 2);
    expect((await spentToday(db.sql as never)).cents).toBe(Math.ceil(2 * ITEM_CENTS * SAFETY));
    // Another line's round tells the price, and is not this one's money. A small round's price is not a question's.
    const small = await spend(48, 'succeeded', 1, 'rep_other');
    expect((await spentToday(db.sql as never)).perItem).toBe(ITEM_CENTS);
    const dear = await spend(320, 'succeeded', 8, 'rep_other');
    expect(await spentToday(db.sql as never)).toEqual({ cents: 2 * 40 * SAFETY, perItem: 40 });
    await playerReports.runDue(NIGHT);
    expect(await open()).toHaveLength(0);
    await db.sql`DELETE FROM harness.content_rounds WHERE id IN ${db.sql([dear, small])}`;
    await playerReports.runDue(NIGHT);
    const [round] = await open();
    expect(round.asked).toHaveLength(2);
    expect((await db.sql`SELECT DISTINCT max_attempts FROM harness.jobs WHERE content_round_id = ${round.id}`)[0].max_attempts).toBe(1);
  });

  it('orders nothing more in a night after a round that cost over twice what was expected', async () => {
    await reportCards();
    await playerReports.runDue(NIGHT);
    const [round] = await db.sql<Array<{ id: string; asked: Array<{ cents: number }> }>>`SELECT id, asked FROM harness.content_rounds WHERE game = 'player_reports'`;
    const expected = round.asked.reduce((sum, a) => sum + a.cents, 0);
    expect(expected).toBeCloseTo(2 * 4 * ITEM_CENTS, 0);
    const cost = async (cents: number) => {
      await db.sql`DELETE FROM harness.runs WHERE job_id IN (SELECT id FROM harness.jobs WHERE content_round_id = ${round.id})`;
      await db.sql`INSERT INTO harness.runs (job_id, agent_slug, provider, model, prompt_version, worker, status, cost_cents) SELECT id, agent_slug, 'x', 'm', 'v', 'w', 'succeeded', ${cents} FROM harness.jobs WHERE content_round_id = ${round.id}`;
    };
    await db.sql`UPDATE harness.content_rounds SET status = 'failed', finished_at = now() WHERE id = ${round.id}`;
    await db.sql`UPDATE harness.report_items SET state = 'waiting', round_id = NULL WHERE state = 'asked'`;
    // Expected at a cent a question, so that neither the day's money nor the dearest price holds the next one back.
    await db.sql`UPDATE harness.content_rounds SET created_at = ${NIGHT}, asked = (SELECT jsonb_agg(a || '{"cents": 1}') FROM jsonb_array_elements(asked) a) WHERE id = ${round.id}`;
    await cost(3);
    await playerReports.runDue(NIGHT);
    expect(await open()).toHaveLength(0);
    await cost(2);
    await playerReports.runDue(NIGHT);
    expect(await open()).toHaveLength(1);
  });

  it('settles an item by a person’s Good or Bad, and shows what players wrote of it', async () => {
    const me = await user();
    const id = await roomMatch('dato_falso', ['rep-df0'], [me.userId]);
    await file({ context: id, round: 0, kind: 'other', comment: 'the shirt is violet' }, me);
    await playerReports.runDue(NIGHT);
    const shown = async () => (await playerReports.list({ page: 0 })).items.map((i) => [i.state, i.said, i.comments, i.title]);
    expect(await shown()).toEqual([['person', 'Players say something else is wrong with it', ['the shirt is violet'], 'Milo Vantar 0']]);
    const mark = (word: 'good' | 'bad') => contentMarks.set('dato-falso', 'room', { itemId: 'dato_falso:rep-df0', mark: word, reasons: [], note: '', title: 'Milo Vantar 0', lines: [], tags: [], madeBy: '' }, me.userId);
    await db.sql`INSERT INTO harness.content_marks (game, shelf, item_id, mark, reasons, note, title, lines, tags, made_by, member, member_id) VALUES ('dato-falso', 'room', 'dato_falso:rep-df0', 'bad', '{wrong}', '', 'Milo Vantar 0', '[]', '{}', '', 'Report Reader', 'report-reader')`;
    const bad = async () => (await db.sql`SELECT member_id FROM harness.content_marks WHERE item_id = 'dato_falso:rep-df0' AND mark = 'bad'`).map((m) => m.member_id);
    expect(await bad()).toEqual(['report-reader']);
    await mark('good');
    expect((await shown())[0]!.slice(0, 2)).toEqual(['fine', 'Milo called it fine']);
    expect(await bad()).toEqual([]);
    await mark('bad');
    expect((await shown())[0]!.slice(0, 2)).toEqual(['out', 'Milo called it wrong']);
    // Calling it fine on this list takes the person's own Bad mark back, and leaves a Good one.
    const row = { game: 'dato-falso', shelf: 'room', itemId: 'dato_falso:rep-df0' };
    await playerReports.fine(row, me.userId);
    expect(await bad()).toEqual([]);
    expect((await shown())[0]!.slice(0, 2)).toEqual(['fine', 'Milo called it fine']);
    // Nothing is taken back for a report that is not there.
    await contentMarks.set('dato-falso', 'room', { itemId: 'dato_falso:rep-df9', mark: 'bad', reasons: [], note: '', title: 'Milo Vantar 9', lines: [], tags: [], madeBy: '' }, me.userId);
    await expect(playerReports.fine({ ...row, itemId: 'dato_falso:rep-df9' }, me.userId)).rejects.toThrow('not found');
    expect(await db.sql`DELETE FROM harness.content_marks WHERE item_id = 'dato_falso:rep-df9' RETURNING mark`).toMatchObject([{ mark: 'bad' }]);
    await mark('good');
    await playerReports.fine(row, me.userId);
    expect(await db.sql`SELECT mark FROM harness.content_marks WHERE member_id = ${hq.member.id}`).toMatchObject([{ mark: 'good' }]);
    await db.sql`DELETE FROM harness.content_marks WHERE member_id = ${hq.member.id}`;
  });

  it('never writes over what a person decided, also while it is reading', async () => {
    const [a, b] = [await user(), await user()];
    const id = await roomMatch('dato_falso', ['rep-df0'], [a.userId, b.userId]);
    const row = { game: 'dato-falso', shelf: 'room', itemId: 'dato_falso:rep-df0' };
    await file({ context: id, round: 0 }, a);
    await playerReports.runDue(NIGHT);
    expect((await items())[0].state).toBe('asked');
    expect(await playerReports.fine(row, a.userId)).toEqual({ state: 'fine', said: 'Milo called it fine' });
    // The checkers answer after that: their word changes nothing, and nothing is marked bad.
    await answer((await open())[0], () => false);
    await playerReports.runDue(new Date('2026-12-26T12:00:00Z'));
    expect((await items())[0]).toMatchObject({ state: 'fine', said: 'Milo called it fine' });
    expect(await db.sql`SELECT 1 FROM harness.content_marks WHERE member_id = 'report-reader'`).toHaveLength(0);
    // Somebody else, with another complaint: not before a month.
    await file({ context: id, round: 0, kind: 'translation_wrong' }, b);
    await db.sql.begin((t) => groupReports(t as never));
    expect((await items())[0]).toMatchObject({ state: 'fine', players: 2 });
    await db.sql`UPDATE harness.report_items SET decided_at = now() - interval '31 days'`;
    await db.sql`UPDATE game_reports SET read_at = NULL`;
    await db.sql.begin((t) => groupReports(t as never));
    expect((await db.sql`SELECT state, decided_at, decided_by FROM harness.report_items`)[0]).toEqual({ state: 'waiting', decided_at: null, decided_by: null });
    // The click comes in the middle of the night's step: it waits for it, and has the last word.
    let click: Promise<unknown> = Promise.resolve();
    await db.sql.begin(async (t) => {
      await t`SELECT 1 FROM harness.report_items WHERE item_id = ${row.itemId} FOR UPDATE`;
      click = playerReports.fine(row, a.userId);
      await new Promise((r) => setTimeout(r, 50));
      await t`UPDATE harness.report_items SET state = 'asked', asked_at = now() WHERE item_id = ${row.itemId}`;
    });
    await click;
    expect((await items())[0].state).toBe('fine');
    // And the other way round: a row a person is deciding is left for the next night.
    await db.sql`UPDATE harness.report_items SET state = 'waiting', decided_at = NULL, decided_by = NULL`;
    const other = postgres(url!, { max: 1 });
    await other.begin(async (t) => {
      await t`UPDATE harness.report_items SET state = 'fine', decided_at = now(), decided_by = 'Milo' WHERE item_id = ${row.itemId}`;
      await playerReports.runDue(NIGHT);
    });
    await other.end();
    expect((await items())[0].state).toBe('fine');
  });

  it('waits for the Question Checker before it holds a question, so that neither breaks the other off', async () => {
    const [id, me, attempt] = [await question(), await user(), randomUUID()];
    await db.sql`INSERT INTO daily_challenge_attempts (id, user_id, challenge_type, challenge_day, locale, header, current_index, items, item_states) VALUES (${attempt}, ${me.userId}, 'moneyDrop', current_date, 'en', '{}', 0, ${db.sql.json([{ id }])}, '[null]')`;
    await file({ game: 'daily-challenges', place: 'solo', context: attempt, round: 0 }, me);
    const other = postgres(url!, { max: 1 });
    let step: Promise<unknown> = Promise.resolve();
    try {
      await other.begin(async (t) => {
        await t`SELECT pg_advisory_xact_lock(hashtext('harness_content_round'))`;
        step = playerReports.runDue(NIGHT);
        const waits = () => t`SELECT l.pid FROM pg_locks l JOIN pg_database d ON d.oid = l.database AND d.datname = current_database() WHERE l.locktype = 'advisory' AND NOT l.granted`;
        await vi.waitFor(async () => expect(await waits()).toHaveLength(1), { timeout: 20_000, interval: 50 });
        // Its own round is ordered by then: the Question Checker is not kept waiting for it.
        expect(await t`SELECT 1 FROM pg_locks WHERE pid = ${(await waits())[0]!.pid} AND relation = 'harness.content_rounds'::regclass`).not.toHaveLength(0);
        // Nothing is handed on before the other is done.
        expect((await t`SELECT state FROM harness.report_items WHERE item_id = ${id}`).map((i) => i.state)).not.toContain('asked');
        // As the Question Checker holds the questions of its round.
        expect(await t`SELECT 1 FROM questions WHERE id = ${id}::uuid FOR NO KEY UPDATE NOWAIT`).toHaveLength(1);
      });
    } finally { await step; await other.end(); }
    expect((await items()).find((i) => i.item_id === id)).toMatchObject({ state: 'asked' });
  }, 60_000);

  it('lists every row, a page at a time, each with words and a way to close it', async () => {
    const me = await user();
    await db.sql`INSERT INTO game_reports (game, place, context, round, shelf, item_id, kind, locale, user_id) SELECT 'dato-falso', 'room', 'm' || g, 0, 'room', 'dato_falso:rep-none' || g, 'question_wrong', 'en', ${me.userId}::uuid FROM generate_series(1, 25) g`;
    await db.sql`INSERT INTO game_reports (game, place, context, round, kind, locale, user_id) VALUES ('draft', 'daily', '2020-03-02', NULL, 'other', 'en', ${me.userId}), ('name-chain', 'daily', '2020-03-02', 2, 'question_wrong', 'en', ${me.userId})`;
    await playerReports.runDue(NIGHT);
    const [one, two] = [await playerReports.list({ page: 0 }), await playerReports.list({ page: 1 })];
    expect([one.total, one.items.length, two.items.length]).toEqual([27, 25, 2]);
    const all = [...one.items, ...two.items];
    expect(new Set(all.map((i) => i.itemId)).size).toBe(27);
    for (const i of all) expect(i.title, i.itemId).not.toBe('');
    expect(all.filter((i) => i.shelf === 'none').map((i) => [i.title, i.state, i.canMark]).sort()).toEqual([['The day 2020-03-02, round 3', 'person', false], ['The day 2020-03-02', 'person', false]]);
    expect(all.find((i) => i.shelf === 'room')!.title).toMatch(/^No longer in HQ: dato_falso:rep-none/);
    for (const { game, shelf, itemId } of all) expect((await playerReports.fine({ game, shelf, itemId }, me.userId)).state).toBe('fine');
    expect(await playerReports.list({ page: 0, state: 'person' })).toMatchObject({ total: 0, items: [] });
    await expect(playerReports.fine({ game: 'draft', shelf: 'none', itemId: 'nothing' }, me.userId)).rejects.toThrow('not found');
  });

  it('finds a deleted player’s and guest’s reports by an index', async () => {
    for (const column of ['user_id', 'guest_id']) {
      const plan = await db.sql.begin(async (t) => { await t`SET LOCAL enable_seqscan = off`; return t.unsafe(`EXPLAIN DELETE FROM game_reports WHERE ${column} = '${randomUUID()}'`); });
      expect(plan.map((r) => r['QUERY PLAN']).join(' ')).toMatch(new RegExp(`Index Cond: \\(${column} =`));
    }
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
