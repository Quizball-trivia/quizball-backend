import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

/**
 * Opt-in, real PostgreSQL with every migration applied, filled with invented content:
 *   DAILY_MAKERS_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_room_test_<name>
 * Foreign keys are off on this connection (session_replication_role = replica), so a Tic Tac Toe match needs only its own rows.
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', async (original) => ({ ...(await original<object>()), get sql() { return db.sql; }, withStatementTimeout: (read: (tx: unknown) => Promise<unknown>) => db.sql.begin(read) }));
vi.mock('../../src/modules/hq/hq.service.js', () => ({ hqService: { actingMember: async () => ({ id: 'm-1', name: 'Milo', kind: 'human', status: 'active' }) } }));
const url = process.env.DAILY_MAKERS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:5432\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');

const { ruleStep, georgianDay, PARKED, reopenRuled } = await import('../../src/modules/harness/harness.report-rules.js');
const { groupReports, playerReports } = await import('../../src/modules/harness/harness.player-reports.js');

const NOW = new Date();
const today = georgianDay(NOW);
const dayFrom = (days: number) => new Date(Date.parse(`${today}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);
const text = (en: string) => Object.fromEntries(['es', 'en', 'ka', 'tr'].map((l) => [l, en]));
const list = (topicKey: string, values: number[]) => ({ id: topicKey, kind: 'player', release: 'r-test', matcher: 1, tier: 'easy', topicKey, title: text('Goals in Vantaria'), note: null, asOf: null,
  slots: values.map((value, i) => ({ eid: `vantar-${i}`, figure: { value, unit: 'goals' } })) });

describe.skipIf(!url)('report rules on real Postgres', { timeout: 60_000 }, () => {
  const step = () => db.sql.begin((tx) => ruleStep(tx as never, NOW));
  const on = (value: boolean) => db.sql`UPDATE harness.policies SET value = ${JSON.stringify(value)}::text::jsonb WHERE key = 'reports.rules.on'`;
  // What waits for a person was left there by the reader two days ago, unless a test says otherwise.
  const item = (game: string, shelf: string, itemId: string, over: { state?: string; decided_by?: string; since?: string; last?: string; said?: string } = {}) => db.sql`
    INSERT INTO harness.report_items (game, shelf, item_id, kinds, players, first_at, last_at, state, said, decided_at, decided_by)
    VALUES (${game}, ${shelf}, ${itemId}, ARRAY['other'], 1, now(), now() - ${over.last ?? '0 hours'}::interval, ${over.state ?? 'person'}, ${over.said ?? 'Waits for a person'}, now() - ${over.since ?? '2 days'}::interval, ${over.decided_by ?? null})`;
  const report = async (game: string, shelf: string, itemId: string, over: { place?: string; context?: string; round?: number; at?: Date; kind?: string; by?: string } = {}) => {
    const [{ id }] = await db.sql<[{ id: string }]>`INSERT INTO game_reports (game, place, context, round, shelf, item_id, kind, locale, created_at, read_at, user_id)
      VALUES (${game}, ${over.place ?? 'daily'}, ${over.context ?? randomUUID()}, ${over.round ?? null}, ${shelf}, ${itemId}, ${over.kind ?? 'other'}, 'en', ${over.at ?? ago(1)}, now(), ${over.by ?? me}) RETURNING id`;
    return id;
  };
  const complaint = (game: string, shelf: string, itemId: string, reportId: string, klass: string) => db.sql`
    INSERT INTO harness.report_complaints (game, shelf, item_id, report_id, n, class, route, why) VALUES (${game}, ${shelf}, ${itemId}, ${reportId}, 1, ${klass}, 'person', 'A player says something')`;
  const reported = async (game: string, shelf: string, itemId: string, klass: string, over: Parameters<typeof report>[3] = {}, state?: string, rest: Parameters<typeof item>[3] = {}) => {
    await item(game, shelf, itemId, { state, ...rest });
    await complaint(game, shelf, itemId, await report(game, shelf, itemId, over), klass);
  };
  const rowOf = async (game: string, shelf: string, itemId: string) => (await db.sql<Array<Record<string, any>>>`SELECT * FROM harness.report_items WHERE game = ${game} AND shelf = ${shelf} AND item_id = ${itemId}`)[0]!;
  const openOf = async (itemId: string) => (await db.sql<[{ n: number }]>`SELECT count(*)::int AS n FROM harness.report_complaints WHERE item_id = ${itemId} AND closed_at IS NULL`)[0].n;

  // Tic Tac Toe: one board, one match on it, and a footballer.
  const board = randomUUID(), match = randomUUID(), strangers = randomUUID(), player = randomUUID(), other = randomUUID(), version = randomUUID();
  // The reporter, and the other player of the match.
  const me = randomUUID(), rival = randomUUID();
  const rows = [randomUUID(), randomUUID(), randomUUID()], cols = [randomUUID(), randomUUID(), randomUUID()], rowDef = randomUUID(), colDef = randomUUID();
  const attempt = (over: { cell?: number; outcome: string; reason: string | null; player?: string | null; at?: Date; count?: number; by?: string; method?: string; typed?: string }) => db.sql<[{ id: string }]>`
    INSERT INTO football_grid_attempts (inbox_id, match_id, actor_user_id, turn_number, cell_index, locale, outcome, resolved_player_id, admitted_at, resolved_at, resolution_diagnostics, submitted_text)
    VALUES (${randomUUID()}, ${match}, ${over.by ?? me}, 3, ${over.cell ?? 2}, 'en', ${over.outcome}, ${over.outcome === 'correct' ? over.player ?? player : null}, ${over.at ?? ago(3)}, ${over.at ?? ago(3)},
            ${db.sql.json({ version: 1, reason: over.reason, method: over.method ?? 'exact', candidatePlayerIds: over.player === null ? [] : [over.player ?? player], candidateCount: over.count ?? 1, candidatesTruncated: false, cellCandidateCount: 0 })},
            ${over.typed ?? 'Pim Dovarel'}) RETURNING id`;
  const ttt = (cell: number) => reported('football-grid', 'boards', `${board}:${cell}`, 'answer_refused', { place: 'match', context: match, round: cell });

  const clean = async () => {
    // (No cascade on this connection.)
    await db.sql`DELETE FROM harness.report_complaints`;
    await db.sql`DELETE FROM harness.report_items`;
    await db.sql`DELETE FROM game_reports`;
    await db.sql`DELETE FROM harness.report_rule_counts`;
    await db.sql`DELETE FROM harness.events WHERE type = 'report_rule' OR data->>'check' = 'top10-ties'`;
    await db.sql`DELETE FROM tenable_days WHERE list->>'topicKey' LIKE 'rules-test-%'`;
    await db.sql`DELETE FROM room_pool WHERE game = 'tenable' AND item_id LIKE 'rules-test-%'`;
    await db.sql`DELETE FROM minuto_days WHERE goals @> '[{"scorer": {"name": {"en": "Milo Vantar"}}}]'`;
    await db.sql`DELETE FROM football_grid_attempts WHERE match_id IN (${match}, ${strangers})`;
    await db.sql`DELETE FROM football_grid_claims WHERE match_id = ${match}`;
  };

  beforeAll(async () => {
    db.sql = postgres(url!, { max: 3, onnotice: () => undefined, connection: { session_replication_role: 'replica' } as never });
    await db.sql`UPDATE football_grid_judge_versions SET status = 'ready' WHERE status = 'active'`;
    await db.sql`INSERT INTO football_grid_judge_versions (id, label, status, ready_at, activated_at) VALUES (${version}, 'rules-test-v1', 'active', now() - interval '2 days', now() - interval '1 day')`;
    await db.sql`INSERT INTO football_grid_boards (id, release_id, version, row_criteria, column_criteria, difficulty, familiarity_score, canonical_checksum, approved_by, published_at)
      VALUES (${board}, ${randomUUID()}, 1, ${rows}::uuid[], ${cols}::uuid[], 'easy', 50, ${'c'.repeat(40)}, 'test', now())`;
    await db.sql`INSERT INTO football_grid_criterion_bindings (judge_version_id, criterion_id, definition_id, status, reason) VALUES (${version}, ${rows[0]!}, ${rowDef}, 'bound', 'test'), (${version}, ${cols[2]!}, ${colDef}, 'bound', 'test')`;
    // The two clues of square 2, by the keys the ledger knows a square by.
    await db.sql`INSERT INTO football_grid_criteria (id, release_id, criterion_key, family, subtype, label_en, label_ka, difficulty, familiarity_score)
      VALUES (${rows[0]!}, ${randomUUID()}, 'rules-test-row', 'club', 'club', 'Moon FC', 'Moon FC', 'easy', 50), (${cols[2]!}, ${randomUUID()}, 'rules-test-col', 'club', 'club', 'Star FC', 'Star FC', 'easy', 50)`;
    // He meets the row of square 2 and not its column.
    await db.sql`INSERT INTO football_grid_criterion_players (judge_version_id, definition_id, football_player_id, proof_ref) VALUES (${version}, ${rowDef}, ${player}, 'm:1')`;
    await db.sql`INSERT INTO football_grid_matches (match_id, pairing_token, board_id, content_release_id, alias_release_id, resolver_policy_version, board_checksum, status, phase, origin, opener_user_id)
      VALUES (${match}, ${randomUUID()}, ${board}, ${randomUUID()}, ${randomUUID()}, 1, 'x', 'completed', 'terminal', 'random', ${randomUUID()}),
             (${strangers}, ${randomUUID()}, ${board}, ${randomUUID()}, ${randomUUID()}, 1, 'x', 'completed', 'terminal', 'random', ${randomUUID()})`;
  });
  afterAll(async () => {
    if (!db.sql) return;
    await clean();
    await on(false);
    await db.sql`DELETE FROM football_grid_matches WHERE match_id IN (${match}, ${strangers})`;
    await db.sql`DELETE FROM football_grid_criterion_players WHERE judge_version_id = ${version}`;
    await db.sql`DELETE FROM football_grid_criterion_bindings WHERE judge_version_id = ${version}`;
    await db.sql`DELETE FROM football_grid_boards WHERE id = ${board}`;
    await db.sql`DELETE FROM football_grid_criteria WHERE criterion_key LIKE 'rules-test-%'`;
    await db.sql`DELETE FROM football_grid_judge_versions WHERE id = ${version}`;
    await db.sql.end();
  });
  beforeEach(async () => { await clean(); await on(true); });

  it('changes nothing at all while the switch is off', async () => {
    await on(false);
    await db.sql`INSERT INTO tenable_days (day, number, content_version, list) VALUES (${dayFrom(-3)}, 9001, 1, ${db.sql.json(list('rules-test-a', [9, 8, 7, 6, 5, 4, 3, 2, 1, 0]))})`;
    await reported('tenable', 'days', `${dayFrom(-3)}:0`, 'picture_or_name');
    await ttt(2);
    expect(await step()).toEqual({ closed: 0, sample: 0, parked: 0 });
    expect((await rowOf('tenable', 'days', `${dayFrom(-3)}:0`)).state).toBe('person');
  });

  it('closes a closed Top 10 day whose list is used nowhere else, with its complaints, under the rule\'s name', async () => {
    await db.sql`INSERT INTO tenable_days (day, number, content_version, list) VALUES (${dayFrom(-3)}, 9001, 1, ${db.sql.json(list('rules-test-a', [9, 8, 7, 6, 5, 4, 3, 2, 1, 0]))})`;
    await reported('tenable', 'days', `${dayFrom(-3)}:0`, 'picture_or_name');
    expect(await step()).toMatchObject({ closed: 1 });
    const row = await rowOf('tenable', 'days', `${dayFrom(-3)}:0`);
    expect(row).toMatchObject({ state: 'fine', decided_by: 'rule:closed-day' });
    expect(row.said).toMatch(/^Closed by rule closed-day: closed day, no change/);
    expect(await openOf(`${dayFrom(-3)}:0`)).toBe(0);
    expect((await db.sql`SELECT closed_by FROM harness.report_complaints WHERE item_id = ${`${dayFrom(-3)}:0`}`)[0]).toMatchObject({ closed_by: 'rule:closed-day' });
    // A new kind of complaint opens it again: the rule is no person.
    await report('tenable', 'days', `${dayFrom(-3)}:0`, { kind: 'translation_wrong' });
    await db.sql`UPDATE game_reports SET read_at = NULL WHERE kind = 'translation_wrong'`;
    await db.sql.begin((tx) => groupReports(tx as never));
    expect(await rowOf('tenable', 'days', `${dayFrom(-3)}:0`)).toMatchObject({ state: 'waiting', decided_by: null });
  });

  it('leaves a closed day to a person when its content is in a room, or on a day to come', async () => {
    await db.sql`INSERT INTO tenable_days (day, number, content_version, list) VALUES (${dayFrom(-3)}, 9001, 1, ${db.sql.json(list('rules-test-b', [9, 8, 7, 6, 5, 4, 3, 2, 1, 0]))})`;
    await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, enabled) VALUES ('tenable', 'rules-test-b-r2', 'easy', 'rules-test-b-r2', ${db.sql.json(list('rules-test-b', [1, 1, 1, 1, 1, 1, 1, 1, 1, 0]))}, true)`;
    await reported('tenable', 'days', `${dayFrom(-3)}:0`, 'fact_or_question_wrong');
    const goal = (id: string) => ({ id, fingerprint: `fp-${id}`, scorer: { name: { en: 'Milo Vantar' } }, minute: { base: 11 } });
    await db.sql`INSERT INTO minuto_days (day, number, content_version, goals) VALUES (${dayFrom(-4)}, 9002, 1, ${db.sql.json([goal('g-1'), goal('g-2')])}), (${dayFrom(5)}, 9003, 1, ${db.sql.json([goal('g-2')])})`;
    await reported('minuto', 'days', `${dayFrom(-4)}:1`, 'picture_or_name');
    await reported('minuto', 'days', `${dayFrom(-4)}:0`, 'picture_or_name');
    expect(await step()).toMatchObject({ closed: 1 });
    expect((await rowOf('tenable', 'days', `${dayFrom(-3)}:0`)).state).toBe('person');
    expect((await rowOf('minuto', 'days', `${dayFrom(-4)}:1`)).state).toBe('person');
    expect(await rowOf('minuto', 'days', `${dayFrom(-4)}:0`)).toMatchObject({ state: 'fine', decided_by: 'rule:closed-day' });
  });

  // What the ledger does after the readers judged a handed-over answer: it links the report to its verdict.
  const verdictFor = async (attemptId: string, verdict: string, reason: string, state = 'found', owner = '', stateBy: string | null = null) => {
    const id = randomUUID().replace(/-/g, '').slice(0, 24);
    await db.sql`INSERT INTO harness.refused_answers (id, day, game, question, answer, players, verdict, reason, cause, action, owner, state, state_by)
      VALUES (${id}, current_date, 'tic-tac-toe', 'Moon League × Forward', 'Pim Dovarel', 1, ${verdict}, ${reason}, '', '', ${owner}, ${state}, ${stateBy})`;
    await db.sql`UPDATE game_reports SET refusal_pair_id = ${id} WHERE source_ref = ${`attempt:${attemptId}`}`;
  };
  const handed = async () => db.sql<Array<Record<string, any>>>`SELECT * FROM game_reports WHERE source_ref LIKE 'attempt:%'`;
  afterAll(async () => { if (db.sql) await db.sql`DELETE FROM harness.refused_answers WHERE question = 'Moon League × Forward'`; });

  it('a refused answer of the reporter goes to the readers as the game stored it, waits, and ends by their verdict with their reason', async () => {
    const [{ id }] = await attempt({ cell: 2, outcome: 'wrong', reason: 'recognized_not_in_cell', typed: '  Pim   Dovarel ' });
    await ttt(2);
    expect(await step()).toMatchObject({ closed: 0 });
    const [given] = await handed();
    // As a typed answer is kept, and the square by the keys of its two clues, as handOver makes it.
    expect(given).toMatchObject({ kind: 'answer_right', typed: 'Pim Dovarel', refusal_checked: true, user_id: me, item_id: `${board}:2`, read_at: null, locale: 'en', subject: 'rules-test-row|rules-test-col' });
    expect((await rowOf('football-grid', 'boards', `${board}:2`)).state).toBe('person');
    // Handed over once only.
    await step();
    expect(await handed()).toHaveLength(1);

    // Paired by nobody within two days: it ends as not read, never as wrong.
    // Not while the ledger has not fetched it, nor while it sends no links: an outage closes nothing.
    await db.sql`UPDATE game_reports SET created_at = now() - interval '3 days' WHERE source_ref LIKE 'attempt:%'`;
    await db.sql`INSERT INTO harness.policies (key, value, note) VALUES ('reports.answers.links', 'false'::jsonb, 'test') ON CONFLICT (key) DO UPDATE SET value = 'false'::jsonb`;
    expect(await step()).toMatchObject({ closed: 0 });
    await db.sql`UPDATE game_reports SET read_at = now() - interval '3 days' WHERE source_ref LIKE 'attempt:%'`;
    expect(await step()).toMatchObject({ closed: 0 });
    await db.sql`UPDATE harness.policies SET value = 'true'::jsonb WHERE key = 'reports.answers.links'`;
    expect(await step()).toMatchObject({ closed: 1 });
    expect(await rowOf('football-grid', 'boards', `${board}:2`)).toMatchObject({ state: 'fine', decided_by: 'rule:not-read' });
    expect((await rowOf('football-grid', 'boards', `${board}:2`)).said).toMatch(/^Could not be read: /);
    await db.sql`UPDATE harness.report_items SET state = 'person', decided_by = NULL, decided_at = now() - interval '2 days' WHERE item_id = ${`${board}:2`}`;
    await db.sql`UPDATE harness.report_complaints SET closed_at = NULL, closed_by = NULL WHERE item_id = ${`${board}:2`}`;
    await db.sql`UPDATE game_reports SET created_at = now(), read_at = NULL WHERE source_ref LIKE 'attempt:%'`;
    // A verdict a person holds closes nothing.
    await verdictFor(id, 'wrong', 'Held back.', 'held');
    expect(await step()).toMatchObject({ closed: 0 });
    await db.sql`UPDATE game_reports SET refusal_pair_id = NULL WHERE source_ref LIKE 'attempt:%'`;
    await verdictFor(id, 'wrong', 'He never played for a club of that league. Source: the league page.');
    expect(await step()).toMatchObject({ closed: 1 });
    const row = await rowOf('football-grid', 'boards', `${board}:2`);
    expect(row).toMatchObject({ state: 'fine', decided_by: 'rule:reader-wrong' });
    expect(row.said).toBe('Read and wrong: He never played for a club of that league. Closed by rule reader-wrong');
    expect(await openOf(`${board}:2`)).toBe(0);

    await clean(); await on(true);
    const [{ id: two }] = await attempt({ cell: 2, outcome: 'wrong', reason: 'recognized_not_in_cell' });
    await ttt(2); await step();
    await verdictFor(two, 'right', 'He played there in 2031.');
    await step();
    expect((await rowOf('football-grid', 'boards', `${board}:2`)).said).toMatch(/^You were right: He played there in 2031\./);
  });

  it('nobody can say which man was meant ends as unclear only by the readers\' fixed word, never by a person\'s rejection or a question back', async () => {
    const [{ id }] = await attempt({ cell: 2, outcome: 'wrong', reason: 'recognized_not_in_cell', typed: 'Pim' });
    await ttt(2); await step();
    const unpair = () => db.sql`UPDATE game_reports SET refusal_pair_id = NULL WHERE source_ref LIKE 'attempt:%'`;
    // The game asked which man; a person rejected it; a rejection with no fixed word: nothing closes.
    await verdictFor(id, 'unsure', 'The game does not refuse it: it asks which man.', 'rejected', 'asks');
    expect(await step()).toMatchObject({ closed: 0 });
    await unpair(); await verdictFor(id, 'unsure', 'Nobody can say which man is meant.', 'rejected', 'unclear', 'Moon Tato');
    expect(await step()).toMatchObject({ closed: 0 });
    await unpair(); await verdictFor(id, 'unsure', 'Nobody can say which man is meant.', 'rejected');
    expect(await step()).toMatchObject({ closed: 0 });
    // Readers who disagree hold it for a person, whatever the word.
    await unpair(); await verdictFor(id, 'unsure', 'The readers disagree.', 'held', 'unclear');
    expect(await step()).toMatchObject({ closed: 0 });
    await unpair(); await verdictFor(id, 'unsure', 'Nobody can say which man is meant: several share the name.', 'rejected', 'unclear');
    expect(await step()).toMatchObject({ closed: 1 });
    const row = await rowOf('football-grid', 'boards', `${board}:2`);
    expect(row).toMatchObject({ state: 'fine', decided_by: 'rule:reader-unclear' });
    expect(row.said).toBe('Nobody can say which player: only a first name, or too unclear: nobody can say which footballer was meant. Closed by rule reader-unclear');
    expect(await openOf(`${board}:2`)).toBe(0);
  });

  it('the reporter\'s own "my answer was right" of the same answer stands for it: nothing is handed over twice, and its verdict ends the report', async () => {
    await attempt({ cell: 2, outcome: 'wrong', reason: 'recognized_not_in_cell', typed: 'Ollo Brindle' });
    await ttt(2);
    const own = await report('football-grid', 'boards', `${board}:2`, { place: 'match', context: match, round: 2, kind: 'answer_right' });
    await db.sql`UPDATE game_reports SET typed = 'ollo brindle', refusal_checked = true WHERE id = ${own}`;
    expect(await step()).toMatchObject({ closed: 0 });
    expect(await handed()).toHaveLength(0);
    const pair = randomUUID().replace(/-/g, '').slice(0, 24);
    await db.sql`INSERT INTO harness.refused_answers (id, day, game, question, answer, players, verdict, reason, cause, action, owner, state)
      VALUES (${pair}, current_date, 'tic-tac-toe', 'Moon League × Forward', 'Ollo Brindle', 1, 'wrong', 'He never played there.', '', '', '', 'found')`;
    await db.sql`UPDATE game_reports SET refusal_pair_id = ${pair} WHERE id = ${own}`;
    expect(await step()).toMatchObject({ closed: 1 });
    expect((await rowOf('football-grid', 'boards', `${board}:2`)).decided_by).toBe('rule:reader-wrong');
  });

  it('already used ends by the match only for a name read as that man exactly; a guess goes to the readers', async () => {
    const claimed = randomUUID();
    await db.sql`INSERT INTO football_grid_claims (match_id, cell_index, football_player_id, claimant_user_id, turn_number, submitted_locale, created_at) VALUES (${match}, 5, ${claimed}, ${rival}, 1, 'en', ${ago(10)})`;
    await attempt({ cell: 4, outcome: 'already_used', reason: 'player_already_used', player: claimed });
    await ttt(4);
    expect(await step()).toMatchObject({ closed: 1 });
    expect(await rowOf('football-grid', 'boards', `${board}:4`)).toMatchObject({ state: 'fine', decided_by: 'rule:already-used' });
    expect((await rowOf('football-grid', 'boards', `${board}:4`)).said).toMatch(/^Already placed: /);
    expect(await handed()).toHaveLength(0);

    await clean(); await on(true);
    await db.sql`INSERT INTO football_grid_claims (match_id, cell_index, football_player_id, claimant_user_id, turn_number, submitted_locale, created_at) VALUES (${match}, 5, ${claimed}, ${rival}, 1, 'en', ${ago(10)})`;
    await attempt({ cell: 4, outcome: 'already_used', reason: 'player_already_used', player: claimed, method: 'name_form' });
    await ttt(4);
    expect(await step()).toMatchObject({ closed: 0 });
    expect(await handed()).toHaveLength(1);
  });

  it('no answer of the reporter on the square is a fault of the app (not fine); an accepted one counted; the opponent\'s answers prove nothing', async () => {
    await attempt({ cell: 6, outcome: 'correct', reason: 'accepted', player: other });
    await attempt({ cell: 8, outcome: 'wrong', reason: 'recognized_not_in_cell', by: rival });
    await ttt(8);
    await attempt({ cell: 1, outcome: 'correct', reason: 'accepted', player: other });
    await ttt(1);
    expect(await step()).toMatchObject({ closed: 2 });
    expect(await rowOf('football-grid', 'boards', `${board}:8`)).toMatchObject({ state: 'bug', decided_by: 'rule:not-recorded' });
    expect((await rowOf('football-grid', 'boards', `${board}:8`)).said).toMatch(/^Answer not recorded: /);
    expect(await rowOf('football-grid', 'boards', `${board}:1`)).toMatchObject({ state: 'fine', decided_by: 'rule:counted' });
    expect(await handed()).toHaveLength(0);

    // Refused on another square of the same match: not the app's fault, it stays open.
    await clean(); await on(true);
    await attempt({ cell: 5, outcome: 'wrong', reason: 'recognized_not_in_cell' });
    await ttt(8);
    expect(await step()).toMatchObject({ closed: 0 });
    expect((await rowOf('football-grid', 'boards', `${board}:8`)).state).toBe('person');
  });

  it('a refusal with another complaint, or a person\'s word, leaves it alone', async () => {
    await attempt({ cell: 3, outcome: 'wrong', reason: 'no_matching_alias' });
    await ttt(3);
    await complaint('football-grid', 'boards', `${board}:3`, await report('football-grid', 'boards', `${board}:3`, { place: 'match', context: match, round: 3, kind: 'question_wrong' }), 'fact_or_question_wrong');
    await item('football-grid', 'boards', `${board}:7`, { state: 'fine', decided_by: 'Milo' });
    expect(await step()).toMatchObject({ closed: 0 });
    expect((await rowOf('football-grid', 'boards', `${board}:3`)).state).toBe('person');
    expect(await rowOf('football-grid', 'boards', `${board}:7`)).toMatchObject({ state: 'fine', decided_by: 'Milo' });
  });

  it('of what waits for a person, touches only what the reader left there a day ago and no member has marked', async () => {
    await db.sql`INSERT INTO tenable_days (day, number, content_version, list) VALUES (${dayFrom(-3)}, 9001, 1, ${db.sql.json(list('rules-test-p', [9, 8, 7, 6, 5, 4, 3, 2, 1, 0]))})`;
    await reported('tenable', 'days', `${dayFrom(-3)}:0`, 'picture_or_name', {}, 'person', { since: '1 hour' });
    await reported('football-grid', 'boards', `${board}:8`, 'answer_refused', { place: 'match', context: match, round: 8 });
    await db.sql`INSERT INTO harness.content_marks (member_id, member, game, shelf, item_id, mark) VALUES (${randomUUID()}, 'Milo', 'football-grid', 'boards', ${`${board}:8`}, 'bad')`;
    expect(await step()).toEqual({ closed: 0, sample: 0, parked: 0 });
    expect((await rowOf('tenable', 'days', `${dayFrom(-3)}:0`)).state).toBe('person');
    await db.sql`DELETE FROM harness.content_marks WHERE item_id = ${`${board}:8`}`;
  });

  it('closes a parked report that names nothing to look at after a week without a new one, as not checked; a fault of the app stays; every 10th goes to a person', async () => {
    const words = `${PARKED}: only the player's words could say more, and nobody can act without them`;
    const card = randomUUID(), broken = randomUUID(), fresh = randomUUID();
    await reported('auction', 'packs', card, 'unclear', {}, 'person', { said: words, last: '8 days' });
    await reported('auction', 'packs', broken, 'app_fault', {}, 'person', { said: words, last: '8 days' });
    await reported('auction', 'packs', fresh, 'unclear', {}, 'person', { said: words, last: '2 days' });
    expect(await step()).toMatchObject({ closed: 1 });
    const row = await rowOf('auction', 'packs', card);
    expect(row).toMatchObject({ state: 'fine', decided_by: 'rule:nothing-to-check' });
    expect(row.said).toMatch(/^Nothing to check: .*the player was not found wrong$/);
    expect(await openOf(card)).toBe(0);
    expect((await rowOf('auction', 'packs', broken)).state).toBe('person');
    expect((await rowOf('auction', 'packs', fresh)).state).toBe('person');

    await clean(); await on(true);
    await db.sql`INSERT INTO harness.report_rule_counts (rule, n) VALUES ('nothing-to-check', 9)`;
    await reported('auction', 'packs', card, 'unclear', {}, 'person', { said: words, last: '8 days' });
    expect(await step()).toMatchObject({ closed: 0, sample: 1 });
    expect((await rowOf('auction', 'packs', card)).said).toMatch(/^Sample of rule nothing-to-check/);
    expect((await db.sql`SELECT count(*)::int AS n FROM harness.events WHERE type = 'report_rule' AND data->>'kind' = 'sample'`)[0]!.n).toBe(1);
  });

  it('a person opens again what a rule closed: it waits for them, with its complaints open, and no rule takes it again', async () => {
    await db.sql`INSERT INTO tenable_days (day, number, content_version, list) VALUES (${dayFrom(-3)}, 9001, 1, ${db.sql.json(list('rules-test-o', [9, 8, 7, 6, 5, 4, 3, 2, 1, 0]))})`;
    await reported('tenable', 'days', `${dayFrom(-3)}:0`, 'picture_or_name');
    await step();
    const at = { game: 'tenable', shelf: 'days', item_id: `${dayFrom(-3)}:0` };
    expect(await db.sql.begin((tx) => reopenRuled(tx as never, at, 'Ada'))).toBe(true);
    const row = await rowOf('tenable', 'days', `${dayFrom(-3)}:0`);
    expect(row).toMatchObject({ state: 'person', decided_by: null });
    expect(row.said).toMatch(/^Opened again by Ada: rule:closed-day taken back/);
    expect(await openOf(`${dayFrom(-3)}:0`)).toBe(1);
    await db.sql`UPDATE harness.report_items SET decided_at = now() - interval '2 days'`;
    expect(await step()).toEqual({ closed: 0, sample: 0, parked: 0 });
    expect(await db.sql.begin((tx) => reopenRuled(tx as never, at, 'Ada'))).toBe(false);
  });

  it('every 10th closure of a rule goes to a person as a sample, with what is open still open', async () => {
    await db.sql`INSERT INTO harness.report_rule_counts (rule, n) VALUES ('closed-day', 9)`;
    await db.sql`INSERT INTO tenable_days (day, number, content_version, list) VALUES (${dayFrom(-3)}, 9001, 1, ${db.sql.json(list('rules-test-c', [9, 8, 7, 6, 5, 4, 3, 2, 1, 0]))})`;
    await reported('tenable', 'days', `${dayFrom(-3)}:0`, 'picture_or_name');
    expect(await step()).toMatchObject({ closed: 0, sample: 1 });
    const row = await rowOf('tenable', 'days', `${dayFrom(-3)}:0`);
    expect(row).toMatchObject({ state: 'person', decided_by: null, out_why: null });
    expect(row.said).toMatch(/^Sample of rule closed-day/);
    expect(await openOf(`${dayFrom(-3)}:0`)).toBe(1);
    // Not taken again by the next step.
    expect(await step()).toEqual({ closed: 0, sample: 0, parked: 0 });
  });

  it('parks what only the words could explain, and HQ lists it after the rest', async () => {
    await reported('auction', 'packs', randomUUID(), 'app_fault');
    await reported('auction', 'packs', 'rules-test-card', 'picture_or_name');
    await item('draft', 'none', `match:${randomUUID()}`);
    expect(await step()).toMatchObject({ parked: 2 });
    const { items } = await playerReports.list({ page: 0 });
    expect(items.map((i) => i.parked)).toEqual([false, true, true]);
    expect(items[1]!.said.startsWith(PARKED)).toBe(true);
    expect(items[0]!.itemId).toBe('rules-test-card');
  });
});
