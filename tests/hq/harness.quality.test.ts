import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import '../setup.js';

/** The second half is opt-in, on real PostgreSQL with every migration: QUALITY_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_quality */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres>, down: false }));
const member = vi.hoisted(() => vi.fn());
vi.mock('../../src/db/index.js', async (original) => ({ ...(await original<object>()), get sql() { if (db.down) throw new Error('down'); return db.sql; } }));
vi.mock('../../src/modules/hq/hq.service.js', () => ({ hqService: { actingMember: member } }));
const url = process.env.QUALITY_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:5432\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local test database required');

const { asOne, nextPlaces, placeKey, qualityOf, qualityReader, readText, readWords } = await import('../../src/modules/harness/harness.quality.js');
const { config } = await import('../../src/core/config.js');
const { NOT_READ, READ_PLACES } = await import('../../src/modules/harness/harness.quality-rules.js');
const { GAME_SHELVES, LINES, questionLines, SHELVES } = await import('../../src/modules/harness/harness.game-shelves.js');
const { footballGridHqService } = await import('../../src/modules/football-grid/football-grid-hq.service.js');
const { readWhole } = await import('../../src/modules/harness/harness.doubts.items.js');
const { englishHash } = await import('../../src/modules/room/content-checks.js');
const { SAME_AS } = await import('../../src/modules/harness/harness.games.js');
const { contentMarks, setMarkBodySchema } = await import('../../src/modules/harness/harness.marks.js');

const item = (id: string, over: object = {}) => ({ id, title: `Moon ${id}`, lines: [{ text: 'Vexor', mark: 'right' as const }, { text: 'Pell', mark: 'wrong' as const }], tags: ['easy'], missing: [], madeBy: 'A script', madeAt: null, live: true, sources: [], note: '', ...over });

describe('what is read', () => {
  it('has a word on every list of every game: read, and how it is judged, or not, and why', () => {
    const said = new Set([...READ_PLACES.map((p) => `${p.game}:${p.shelf}`), ...Object.keys(NOT_READ).map((k) => k.split(':').slice(0, 2).join(':'))]);
    const lists = Object.entries(GAME_SHELVES).filter(([game]) => !SAME_AS[game] && game !== 'ultimo').flatMap(([game, shelves]) => shelves.map((s) => `${game}:${s}`));
    expect(lists.filter((l) => !said.has(l))).toEqual([]);
    expect([...said].filter((s) => !lists.includes(s))).toEqual([]);
  });

  it('reads whole Tic Tac Toe boards, the ones of coming days and the ones in the game', () => {
    expect(READ_PLACES.filter((p) => ['grid-daily', 'football-grid'].includes(p.game)).map((p) => placeKey(p))).toEqual(['grid-daily:days:', 'football-grid:boards:']);
  });

  it('starts with what was never read, then the longest ago, and rests between', () => {
    const now = Date.parse('2027-01-10T00:00:00Z');
    const open = new Set(['squad-spin', 'aproximado', 'minuto']);
    const asked = [{ place: 'squad-spin:spins:', at: new Date(now - 3 * 86_400_000) }, { place: 'minuto:days:', at: new Date(now - 3_600_000) }];
    expect(nextPlaces(asked, open, now, new Map()).map((p) => p.game)).toEqual(['aproximado', 'squad-spin']);
    expect(nextPlaces(asked, open, now, new Map([['aproximado:room:', now - 3_600_000]])).map((p) => p.game)).toEqual(['squad-spin']);
  });

  it('gives a day that is one puzzle as one, and marks the right answer only where there are others', () => {
    const [whole] = asOne([item('d:0', { title: 'Moons', lines: [{ text: 'Vexor', mark: null }] }), item('d:1', { title: 'Craters', lines: [{ text: 'Dru', mark: null }, { text: 'Ool', mark: null }] })]);
    expect(whole).toMatchObject({ id: 'd:0', title: 'Moons', lines: [{ text: 'Vexor' }, { text: 'Craters: Dru, Ool' }] });
    expect(asOne([])).toEqual([]);
    expect(readText(item('a'))).toBe('Moon a\n   *Vexor\n   Pell');
    expect(readText(item('a', { lines: [{ text: 'Vexor', mark: 'right' }] }))).toBe('Moon a\n   Vexor');
  });

  it('never lets a list look complete that is not', () => {
    const answers = (n: number) => questionLines('countdown_list', { answer_groups: Array.from({ length: n }, (_, i) => ({ display: { en: `Vexor ${i + 1}` } })) });
    expect(answers(LINES)).toHaveLength(LINES);
    expect(answers(LINES).at(-1)).toEqual({ text: `Vexor ${LINES}`, mark: 'right' });
    expect(answers(LINES + 5)).toHaveLength(LINES);
    expect(answers(LINES + 5).at(-1)).toEqual({ text: 'and 6 more', mark: 'right' });
    expect(readText(item('a', { lines: answers(LINES + 5) }))).toMatch(/Vexor 59\n {3}and 6 more$/);
    const names = Array.from({ length: 60 }, (_, i) => `Pell Vexor ${i}`).join(', ');
    expect(readText(item('a', { lines: [{ text: names, mark: 'right' }] }))).toBe(`Moon a\n   ${names}`);
    expect(readText(item('a', { lines: [{ text: 'x'.repeat(2000), mark: 'right' }] }))).toMatch(/x… \(cut here, it goes on\)$/);
  });

  it('shows a line-up as the player sees it: the older ones are stored mirrored', () => {
    const slot = (number: number, name: string, position: string, x: number, y: number) => ({ number, name: { en: name }, position, x, y });
    const slots = [slot(1, 'Vexor', 'GK', 50, 90), slot(2, 'Pell', 'LB', 10, 70), slot(5, 'Dru', 'CB', 35, 70), slot(6, 'Ool', 'CB', 65, 70), slot(3, 'Zib', 'RB', 90, 70), slot(9, 'Quo', 'CF', 50, 20)];
    const seen = (p: object) => questionLines('missing_xi', { slots, ...p }).map((l) => l.text);
    expect(seen({ verified: { source: 'uefa' } })).toEqual(['1 Vexor GK', '2 Pell RB', '5 Dru CB', '6 Ool CB', '3 Zib LB', '9 Quo CF']);
    for (const right of [{ verified: { source: 'uefa' }, layout_version: 2 }, { verified: { source: 'other' } }, {}]) expect(seen(right)[1]).toBe('2 Pell LB');
    expect(questionLines('missing_xi', { verified: { source: 'uefa' }, slots: [{ number: 4, name: { en: 'Moss' }, position: 'CB' }] })).toEqual([{ text: '4 Moss CB', mark: 'right' }]);
  });

  it('is a new thing to read with other words, another right answer or another option, not with other spaces', () => {
    const now = item('a');
    expect(readWords(item('a', { title: ' Moon a ' }))).toBe(readWords(now));
    expect(readWords(item('a', { title: 'Moon b' }))).not.toBe(readWords(now));
    expect(readWords(item('a', { lines: [{ text: 'Vexor', mark: 'wrong' }, { text: 'Pell', mark: 'right' }] }))).not.toBe(readWords(now));
    expect(readWords(item('a', { lines: [now.lines[0]!, { text: 'Dru', mark: 'wrong' }] }))).not.toBe(readWords(now));
  });

  it('adds up a game', () => {
    const last = new Date('2027-01-01T00:00:00Z');
    const found = qualityOf([
      { game: 'moon', verdict: 'good', reasons: [], doubts: 1, n: 7, last }, { game: 'moon', verdict: 'bad', reasons: ['boring fact', 'too obscure'], doubts: 0, n: 2, last: new Date('2027-01-02T00:00:00Z') },
      { game: 'moon', verdict: 'bad', reasons: ['boring fact'], doubts: 0, n: 1, last },
    ]).get('moon');
    expect(found).toEqual({ read: 10, good: 7, medium: 0, bad: 3, doubts: 1, checking: 0, person: 0, maker: 0, lastAt: '2027-01-02T00:00:00.000Z', why: [{ reason: 'boring fact', n: 3 }, { reason: 'too obscure', n: 2 }] });
    // Who settles what looks untrue. With the Doubt Checker switched off nobody checks the rest.
    const open = [{ game: 'moon', verdict: 'good' as const, reasons: [], doubts: 9, person: 2, maker: 3, n: 9, last }, { game: 'moon', verdict: 'medium' as const, reasons: [], doubts: 1, person: 0, maker: 0, n: 1, last }];
    expect(qualityOf(open, true).get('moon')).toMatchObject({ doubts: 10, checking: 5, person: 2, maker: 3 });
    expect(qualityOf(open).get('moon')).toMatchObject({ doubts: 10, checking: 0, person: 2, maker: 3 });
  });
});

describe.skipIf(!url)('on real Postgres', { timeout: 30_000 }, () => {
  const rule = (key: string, value: unknown) => db.sql`INSERT INTO harness.policies (key, value, note) VALUES (${key}, ${db.sql.json(value as never)}, 'test') ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
  const jobs = () => db.sql<Array<{ id: string; agent_slug: string; status: string; input: { place: string; game: string; shelf: string; about: string; items: Array<{ id: string; title: string; text: string }> } }>>`SELECT id, agent_slug, status, input FROM harness.jobs WHERE kind = 'quality_read' ORDER BY created_at`;
  const card = (id: string, enabled = true) => db.sql`
    INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, enabled) VALUES ('aproximado', ${id}, 'easy', ${`fp-${id}`}, ${db.sql.json({ kind: 'height', prompt: { en: `How tall is ${id}?` }, value: 12, unit: { en: 'm' } })}, ${enabled})`;
  /** The worker takes the job, asks its model and saves the answer. */
  const answer = async (id: string, items: object[], over: { token?: string; run?: string; status?: string } = {}) => {
    const [job] = await db.sql<Array<{ token: string }>>`UPDATE harness.jobs SET status = 'running', started_at = now() - interval '1 minute', lease_owner = 'w', lease_token = gen_random_uuid(), lease_until = now() + interval '5 minutes' WHERE id = ${id} RETURNING lease_token AS token`;
    const [run] = await db.sql<Array<{ id: string }>>`INSERT INTO harness.runs (job_id, agent_slug, provider, model, prompt_version, account_id, worker, status, started_at) VALUES (${id}, 'quality-reader', 'claude', 'claude-opus-5-6', 'v1', 'a', 'w', ${over.status ?? 'succeeded'}, now()) RETURNING id`;
    const [r] = await db.sql<Array<{ ok: boolean }>>`SELECT harness.quality_read_done(${id}, ${over.token ?? job!.token}, ${run!.id}, ${db.sql.json(items as never)}) AS ok`;
    return r!.ok;
  };
  beforeAll(() => { db.sql = postgres(url!, { max: 3, onnotice: () => undefined, connection: { session_replication_role: 'replica' } as never }); });
  afterAll(async () => { if (!db.sql) return; db.down = false; await rule('quality.on', false); await db.sql`DELETE FROM harness.jobs WHERE kind = 'quality_read'`; await db.sql.end(); });
  beforeEach(async () => {
    db.down = false;
    member.mockReset().mockResolvedValue({ kind: 'human', status: 'active', id: 'm1', name: 'Tester' });
    await db.sql`DELETE FROM harness.runs WHERE agent_slug = 'quality-reader'`;
    await db.sql`DELETE FROM harness.jobs WHERE kind = 'quality_read'`;
    await db.sql`DELETE FROM harness.quality_readings`;
    await db.sql`DELETE FROM harness.content_marks`;
    await db.sql`DELETE FROM room_pool WHERE game = 'aproximado'`;
    await rule('quality.on', true);
    await rule('quality.per_day', 3);
  });

  const until = async (place: string) => {
    // Every other part of a game in this database has been read a moment ago.
    for (const p of READ_PLACES) {
      const key = [p.game, p.shelf, p.group ?? ''].join(':');
      if (key !== place) await db.sql`INSERT INTO harness.jobs (kind, agent_slug, priority, status, input, created_at) VALUES ('quality_read', 'quality-reader', 6, 'done', ${db.sql.json({ place: key, items: [] })}, now() - interval '10 hours')`;
    }
    await rule('quality.per_day', 40 + READ_PLACES.length);
  };

  it('does nothing while it is off', async () => {
    await rule('quality.on', false);
    expect(await qualityReader.runDue()).toBeNull();
    expect(await jobs()).toEqual([]);
  });

  it('gives whole Tic Tac Toe boards that can be dealt to the reader, and none that failed or was switched off', async () => {
    const id = (n: number) => `00000000-0000-4000-8000-0000000b0a${String(n).padStart(2, '0')}`;
    const clean = async () => {
      await db.sql`DELETE FROM football_grid_content_quarantines WHERE actor = 'moon'`;
      await db.sql`DELETE FROM football_grid_board_certifications WHERE judge_version_id = ${id(90)}`;
      await db.sql`DELETE FROM football_grid_judge_versions WHERE id = ${id(90)}`;
      await db.sql`DELETE FROM football_grid_boards WHERE release_id IN (${id(80)}, ${id(81)})`;
      await db.sql`DELETE FROM football_grid_content_releases WHERE id IN (${id(80)}, ${id(81)})`;
    };
    await clean();
    // A game that is switched off is not read.
    const was = { FOOTBALL_GRID_CONTENT_ENABLED: config.FOOTBALL_GRID_CONTENT_ENABLED, FOOTBALL_GRID_QUEUE_ENABLED: config.FOOTBALL_GRID_QUEUE_ENABLED };
    Object.assign(config, { FOOTBALL_GRID_CONTENT_ENABLED: true, FOOTBALL_GRID_QUEUE_ENABLED: true });
    for (const [n, release] of [[1, 80], [2, 80], [3, 80], [4, 81]] as const) {
      await db.sql`INSERT INTO football_grid_boards (id, release_id, version, row_criteria, column_criteria, difficulty, familiarity_score, canonical_checksum, approved_by, published_at, theme)
        VALUES (${id(n)}, ${id(release)}, 1, ${[id(11), id(12), id(13)]}::uuid[], ${[id(14), id(15), id(16)]}::uuid[], 'easy', 1, ${`moon-${n}`.padEnd(64, '0')}, 'moon', now(), 'spain')`;
      await db.sql`INSERT INTO football_grid_board_certifications (judge_version_id, board_id, status) VALUES (${id(90)}, ${id(n)}, ${n === 2 ? 'rejected' : 'certified'})`;
    }
    for (const release of [80, 81]) await db.sql`INSERT INTO football_grid_content_releases (id, version, status, alias_version, resolver_policy_version, manifest_checksum, approved_by, approved_at, published_at) VALUES (${id(release)}, ${900 + release}, 'published', 1, 1, ${`moon-${release}`.padEnd(40, '0')}, 'moon', now(), now())`;
    await db.sql`INSERT INTO football_grid_judge_versions (id, label, status, ready_at) VALUES (${id(90)}, 'moon', 'active', now())`;
    await db.sql`INSERT INTO football_grid_content_quarantines (release_id, board_id, action, reason, actor) VALUES (${id(80)}, ${id(3)}, 'disable', 'test', 'moon'), (${id(81)}, NULL, 'disable', 'test', 'moon')`;
    const asked = vi.spyOn(footballGridHqService, 'boards').mockImplementation(async ({ ids }) => {
      const found = ids ?? [];
      return { total: found.length, boards: found.map((b) => ({ id: b, rows: ['Moon Rovers', 'Crater City', 'Moonland'], columns: ['Moon Cup', 'Defender', 'Zorb'], cells: [1, 2, 3, 4, 5, 6, 7, 8, 9], difficulty: 'easy', state: 'live', offReason: null, blockedWhy: [] })) } as never;
    });
    try {
      await until('football-grid:boards:');
      expect(await qualityReader.runDue()).toBe('Tic Tac Toe: 1 given to the Quality Reader');
      const [item] = (await jobs()).find((j) => j.input.place === 'football-grid:boards:')!.input.items;
      expect(item).toMatchObject({ id: id(1), title: 'Moon Rovers, Crater City, Moonland × Moon Cup, Defender, Zorb' });
      expect(item!.text).toContain('Crater City: Moon Cup 4, Defender 5, Zorb 6');
    } finally { Object.assign(config, was); asked.mockRestore(); await clean(); }
  });

  it('gives the board of a coming day with its headings, and nothing when it has none', async () => {
    const day = new Date(Date.now() + 9 * 86_400_000).toISOString().slice(0, 10);
    await db.sql`DELETE FROM grid_daily_days`;
    await db.sql`INSERT INTO grid_daily_days (day, number, content_version, board) VALUES (${day}, 9009, 1, ${db.sql.json({ boardId: 'moon-board' })})`;
    const headings = vi.spyOn(footballGridHqService, 'headings').mockResolvedValue(null);
    try {
      await until('grid-daily:days:');
      expect(await qualityReader.runDue()).toBeNull();
      headings.mockResolvedValue({ rows: ['Moon Rovers', 'Crater City', 'Moonland'], columns: ['Moon Cup', 'Defender', 'Zorb'], cells: [1, 2, 3, 4, 5, 6, 7, 8, 9] });
      const whole = await readWhole(db.sql as never, 'grid-daily', 'days', `${day}:0`);
      expect(headings).toHaveBeenLastCalledWith('moon-board');
      expect(whole).toMatchObject({ title: 'Moon Rovers, Crater City, Moonland × Moon Cup, Defender, Zorb', lines: ['Moon Rovers: Moon Cup 1, Defender 2, Zorb 3', 'Crater City: Moon Cup 4, Defender 5, Zorb 6', 'Moonland: Moon Cup 7, Defender 8, Zorb 9'] });
      const page = await SHELVES.days.items('grid-daily', { group: day, page: 0 });
      expect(page.items.map((i) => i.title)).toEqual([whole!.title]);
    } finally { headings.mockRestore(); await db.sql`DELETE FROM grid_daily_days`; }
  });

  it('gives what is in the game to the reader once, and keeps what it said', async () => {
    for (const id of ['vexor', 'pell', 'dru']) await card(id);
    await card('ool', false);
    await until('aproximado:room:');
    expect(await qualityReader.runDue()).toBe('Closest Wins: 3 given to the Quality Reader');
    expect(await qualityReader.runDue()).toBeNull();
    const job = (await jobs()).find((j) => j.status === 'queued')!;
    expect(job).toMatchObject({ agent_slug: 'quality-reader', input: { place: 'aproximado:room:', game: 'aproximado', shelf: 'room' } });
    expect(job.input.items.map((i) => i.text).sort()).toEqual(['How tall is dru?\n   12 m', 'How tall is pell?\n   12 m', 'How tall is vexor?\n   12 m']);

    const said = [{ id: 'aproximado:vexor', verdict: 'bad', reasons: ['boring fact'], right: 20, doubt: '', why: 'Nobody cares' }, { id: 'aproximado:pell', verdict: 'good', reasons: [], right: 60, doubt: 'He is 13 m', why: '' }, { id: 'someone-else', verdict: 'good' }];
    expect(await answer(job.id, said, { token: '00000000-0000-4000-8000-000000000000' })).toBe(false);
    expect(await answer(job.id, said, { status: 'failed' })).toBe(false);
    expect(await answer(job.id, said)).toBe(true);
    await db.sql`UPDATE harness.jobs SET status = 'done' WHERE id = ${job.id}`;

    const page = await qualityReader.onPage('aproximado', 'room', await SHELVES.room.items('aproximado', { page: 0 }));
    expect(Object.fromEntries(page.items.map((i) => [i.id, i.quality && [i.quality.verdict, i.quality.right, i.quality.doubt]]))).toEqual({ 'aproximado:vexor': ['bad', 20, ''], 'aproximado:pell': ['good', 60, 'He is 13 m'], 'aproximado:dru': undefined, 'aproximado:ool': undefined });
    expect((await qualityReader.byGame()).get('aproximado')).toMatchObject({ read: 2, good: 1, bad: 1, doubts: 1, why: [{ reason: 'boring fact', n: 1 }] });
  });

  it('keeps what the judge of Kick Off said with the rest, once, and again when he read it again', async () => {
    await db.sql`DELETE FROM room_pool WHERE game = 'zone_match' AND item_id LIKE 'moon-%'`;
    const asked = (id: string) => ({ prompt: { en: `Who scored on ${id}?` }, options: [{ en: 'Vexor' }, { en: 'Pell' }], correctIndex: 1, category: { name: { en: 'Moons' } } });
    const put = (id: string, verdict: string, enabled = true) => db.sql`
      WITH p AS (INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, enabled) VALUES ('zone_match', ${id}, 'easy', ${`fp-${id}`}, ${db.sql.json(asked(id))}, ${enabled}) RETURNING 1)
      INSERT INTO content_quality (game, item_id, text_hash, verdict, reasons, models) VALUES ('zone_match', ${id}, ${englishHash(asked(id))}, ${verdict}, '{}', '{one,two}') ON CONFLICT (game, item_id) DO UPDATE SET verdict = excluded.verdict, judged_at = now()`;
    await rule('quality.on', false);
    await put('moon-a', 'good');
    await put('moon-b', 'medium');
    await put('moon-c', 'good', false);
    await qualityReader.runDue();
    expect((await qualityReader.byGame()).get('zone-match')).toMatchObject({ read: 2, good: 1, medium: 1 });
    expect(await qualityReader.copyKickOff()).toBe(0);
    const { items } = await SHELVES.judged.items('zone-match', { group: 'medium', page: 0 });
    expect(items).toMatchObject([{ id: 'moon-b', shelf: 'kickoff', title: 'Who scored on moon-b?', tags: ['Moons', 'easy'], quality: { verdict: 'medium', right: null } }]);
    await db.sql`UPDATE content_quality SET verdict = 'bad', judged_at = now() + interval '1 second' WHERE item_id = 'moon-b'`;
    expect(await qualityReader.copyKickOff()).toBe(1);
    expect((await qualityReader.byGame()).get('zone-match')).toMatchObject({ read: 2, bad: 1 });
    // Reworded since: his word was about the other wording.
    await db.sql`UPDATE room_pool SET payload = jsonb_set(payload, '{prompt,en}', '"Who missed on moon-b?"') WHERE item_id = 'moon-b'`;
    await db.sql`UPDATE content_quality SET judged_at = now() + interval '2 seconds' WHERE item_id = 'moon-b'`;
    expect(await qualityReader.copyKickOff()).toBe(0);
    const shown = await qualityReader.onPage('zone-match', 'kickoff', await SHELVES.kickoff.items('zone-match', { page: 0 }));
    expect(Object.fromEntries(shown.items.filter((i) => i.id.startsWith('moon-')).map((i) => [i.id, i.quality?.verdict]))).toEqual({ 'moon-a': 'good', 'moon-b': undefined, 'moon-c': undefined });
    // Out of the game: not counted, until it is back.
    await db.sql`UPDATE room_pool SET enabled = false WHERE item_id = 'moon-b'`;
    expect(await qualityReader.markGone()).toBe(1);
    expect((await qualityReader.byGame()).get('zone-match')).toMatchObject({ read: 1, good: 1, bad: 0 });
    expect((await SHELVES.judged.items('zone-match', { page: 0 })).items.map((i) => i.id)).toEqual(['moon-a']);
    await db.sql`UPDATE room_pool SET enabled = true WHERE item_id = 'moon-b'`;
    expect(await qualityReader.markGone()).toBe(1);
    expect((await qualityReader.byGame()).get('zone-match')).toMatchObject({ read: 2 });
    await db.sql`DELETE FROM content_quality WHERE item_id LIKE 'moon-%'`;
    await db.sql`DELETE FROM room_pool WHERE game = 'zone_match' AND item_id LIKE 'moon-%'`;
  });

  it('reads one again when its text changed, and not before', async () => {
    await card('vexor');
    const read = (title: string) => db.sql`INSERT INTO harness.quality_readings (game, shelf, item_id, title, lines, verdict, doubt, model) VALUES ('aproximado', 'room', 'aproximado:vexor', ${title}, ${db.sql.json([{ mark: 'right', text: '12 m' }])}, 'good', 'He is 13 m', 'm')`;
    await read('How tall is vexor?');
    await until('aproximado:room:');
    expect(await qualityReader.runDue()).toBeNull();
    const word = async () => (await qualityReader.onPage('aproximado', 'room', await SHELVES.room.items('aproximado', { page: 0 }))).items[0]!.quality?.doubt;
    expect(await word()).toBe('He is 13 m');
    // Somebody corrected the number: what was said of it goes.
    await db.sql`UPDATE room_pool SET payload = jsonb_set(payload, '{value}', '13') WHERE game = 'aproximado'`;
    expect(await word()).toBeUndefined();
    vi.setSystemTime(Date.now() + 21 * 3_600_000);
    expect(await qualityReader.runDue()).toMatch(/^Closest Wins: 1 /);
    vi.useRealTimers();
  });

  it('forgets what was said of a question that was corrected, and only that', async () => {
    await card('vexor');
    await card('pell');
    const said = (id: string, metres: string, verdict = 'good', doubt = '') => db.sql`INSERT INTO harness.quality_readings (game, shelf, item_id, title, lines, verdict, doubt, model) VALUES ('aproximado', 'room', ${`aproximado:${id}`}, ${`How tall is ${id}?`}, ${db.sql.json([{ mark: 'right', text: metres }])}, ${verdict}, ${doubt}, 'm')`;
    await said('vexor', '11 m', 'good', 'He is 12 m');
    await said('pell', '12 m', 'bad');
    await said('gone', '9 m', 'bad');
    expect(await qualityReader.dropOld()).toBe(1);
    expect((await db.sql`SELECT item_id FROM harness.quality_readings ORDER BY 1`).map((r) => r.item_id)).toEqual(['aproximado:gone', 'aproximado:pell']);
  });

  it('keeps a doubt about a list that only grew, and drops it when an answer was taken out', async () => {
    const sky = (question: string, names: string[]) => db.sql.json({ kind: 'people', question: { en: question }, rule: { en: 'Any moon' }, open: false, answers: names.map((n) => ({ id: n, name: { en: n } })) } as never);
    await db.sql`DELETE FROM sky_shot_questions WHERE id IN ('moon-a', 'moon-b')`;
    await db.sql`INSERT INTO sky_shot_questions (id, status, source, content) VALUES ('moon-a', 'ready', 'owner', ${sky('Name a moon', ['Vexor', 'Pell'])}), ('moon-b', 'ready', 'owner', ${sky('Name a green moon', ['Vexor'])})`;
    const { items } = await SHELVES.sky.items('sky-shot', { page: 0, ids: ['moon-a', 'moon-b'] });
    for (const i of items) await db.sql`INSERT INTO harness.quality_readings (game, shelf, item_id, title, lines, verdict, doubt, model) VALUES ('sky-shot', 'sky', ${i.id}, ${i.title}, ${db.sql.json(i.lines)}, 'good', 'Pell is no moon', 'm')`;
    await db.sql`UPDATE sky_shot_questions SET content = ${sky('Name a moon', ['Vexor', 'Pell', 'Dru'])} WHERE id = 'moon-a'`;
    await db.sql`UPDATE sky_shot_questions SET content = ${sky('Name a blue moon', ['Vexor'])} WHERE id = 'moon-b'`;
    expect(items).toHaveLength(2);
    expect(await qualityReader.dropOld()).toBe(1);
    expect(await db.sql`SELECT item_id FROM harness.quality_readings`).toEqual([{ item_id: 'moon-a' }]);
    await db.sql`UPDATE sky_shot_questions SET content = ${sky('Name a moon', ['Vexor'])} WHERE id = 'moon-a'`;
    expect(await qualityReader.dropOld()).toBe(1);
    await db.sql`DELETE FROM sky_shot_questions WHERE id IN ('moon-a', 'moon-b')`;
  });

  it('reads again what was called weak or untrue before the rules of its game changed', async () => {
    const said = (game: string, shelf: string, id: string, at: string, verdict: string, doubt = '', tags: string[] = []) =>
      db.sql`INSERT INTO harness.quality_readings (game, shelf, item_id, title, lines, tags, verdict, doubt, model, read_at) VALUES (${game}, ${shelf}, ${id}, 'Moon', '[]', ${tags}, ${verdict}, ${doubt}, 'm', ${at})`;
    const [before, after] = ['2026-12-24T10:00:00Z', '2026-12-26T10:00:00Z'];
    await said('minuto', 'days', 'weak', before, 'bad');
    await said('minuto', 'days', 'doubted', before, 'good', 'Which goal of his?');
    await said('minuto', 'days', 'good', before, 'good');
    await said('minuto', 'days', 'new', after, 'bad');
    await said('duels', 'duel', 'minuto:1', before, 'bad');
    await said('duels', 'duel', 'pistas:1', before, 'bad');
    await said('daily-challenges', 'types', 'list', before, 'bad', '', ['easy', 'Countdown Challenge']);
    await said('daily-challenges', 'types', 'other', before, 'bad', '', ['easy', 'High Low']);
    expect(await qualityReader.dropOutdated()).toBe(4);
    expect((await db.sql`SELECT item_id FROM harness.quality_readings ORDER BY 1`).map((r) => r.item_id)).toEqual(['good', 'new', 'other', 'pistas:1']);
  });

  it('asks every list kept in a table for some of its questions by name', async () => {
    const id = '00000000-0000-4000-8000-00000000000f';
    for (const [shelf, game] of [['bank', 'ranked'], ['types', 'daily-challenges'], ['partner', 'partner-games'], ['kickoff', 'zone-match'], ['room', 'tenable'], ['duel', 'duels'], ['duel', 'pistas'], ['sky', 'sky-shot'], ['packs', 'auction'], ['cards', 'auction'], ['spins', 'squad-spin'], ['goals', 'guess-the-goal']] as const) {
      expect(await SHELVES[shelf].items(game, { page: 0, ids: [id] }), shelf).toEqual({ total: 0, items: [] });
    }
  });

  it('shows the footballers of the Auction packs with their figures', async () => {
    const [pack] = await db.sql<Array<{ id: string }>>`INSERT INTO auction_packs (slug, title, status, audience_countries, audience_languages) VALUES ('moon-men', ${db.sql.json({ en: 'Moon men' })}, 'active', ARRAY['GE'], ARRAY['ka']) RETURNING id`;
    const [man] = await db.sql<Array<{ id: string }>>`INSERT INTO football_players (transfermarkt_id, name, position_group, current_club, nationality, current_value_eur, peak_value_eur, auction_rating, auction_prime_rating) VALUES (990000001, 'Vexor Dru', 'FWD', 'Moon Rovers', 'Moon', 25000, 80000000, 71, 91) RETURNING id`;
    await db.sql`INSERT INTO auction_pack_cards (pack_id, football_player_id) VALUES (${pack!.id}, ${man!.id})`;
    const groups = await SHELVES.packs.groups('auction');
    const { items } = await SHELVES.packs.items('auction', { group: 'moon-men', q: 'vexor', page: 0 });
    const [same] = (await SHELVES.packs.items('auction', { page: 0, ids: [items[0]!.id] })).items;
    await db.sql`DELETE FROM auction_packs WHERE id = ${pack!.id}`;
    await db.sql`DELETE FROM football_players WHERE id = ${man!.id}`;
    expect(groups.find((g) => g.key === 'moon-men')).toMatchObject({ name: 'Moon men', live: 1, note: 'For players in GE or who read ka' });
    expect(items).toMatchObject([{ title: 'Vexor Dru', tags: ['Moon men'], live: true, lines: [{ text: 'forward, Moon Rovers, Moon' }, { text: 'Worth €25,000 now, €80 million at his best, rating 71, rating at his best 91' }] }]);
    expect(same).toEqual(items[0]);
  });

  it('lists what was said, the untrue first, and a mark made there counts at the question itself', async () => {
    await db.sql`INSERT INTO harness.quality_readings (game, shelf, item_id, title, verdict, reasons, doubt, model) VALUES ('ranked', 'bank', 'q1', 'Which moon is green?', 'good', '{}', 'It is blue', 'm'), ('ranked', 'bank', 'q2', 'Which moon is old?', 'bad', '{too obvious}', '', 'm')`;
    expect((await SHELVES.judged.groups('friendly')).map((g) => [g.key, g.live])).toEqual([['doubt', 1], ['bad', 1], ['good', 1]]);
    const { items } = await SHELVES.judged.items('friendly', { group: 'doubt', page: 0 });
    expect(items).toMatchObject([{ id: 'q1', shelf: 'bank', quality: { doubt: 'It is blue' } }]);
    await contentMarks.set('ranked', 'bank', setMarkBodySchema.parse({ itemId: 'q1', mark: 'bad', reasons: ['wrong'], title: 'Which moon is green?' }), 'u');
    const page = await contentMarks.onPage('friendly', 'judged', await SHELVES.judged.items('friendly', { page: 0 }), 'u');
    expect(page.items.map((i) => [i.id, i.marks?.length])).toEqual([['q1', 1], ['q2', 0]]);
  });

  it('finds the word on a day that is one puzzle, and on a round friends duel on, also under the game itself', async () => {
    const day = { total: 2, items: [item('2027-01-01:0', { title: 'Ten moons', lines: [{ text: 'Vexor', mark: null }] }), item('2027-01-01:1', { title: 'The rule', lines: [{ text: 'By size', mark: null }] })] };
    const [whole] = asOne(day.items);
    await db.sql`INSERT INTO harness.quality_readings (game, shelf, item_id, title, lines, verdict, model) VALUES ('tenable', 'days', '2027-01-01:0', 'Ten moons', ${db.sql.json(whole!.lines)}, 'good', 'm'),
      ('duels', 'duel', 'pistas:p1', 'Moon a', ${db.sql.json(item('a').lines)}, 'bad', 'm')`;
    expect((await qualityReader.onPage('tenable', 'days', day)).items.map((i) => i.quality?.verdict)).toEqual(['good', undefined]);
    const other = { total: 2, items: [day.items[0]!, { ...day.items[1]!, lines: [{ text: 'By age', mark: null }] }] };
    expect((await qualityReader.onPage('tenable', 'days', other)).items.map((i) => i.quality?.verdict)).toEqual([undefined, undefined]);
    const round = { total: 1, items: [item('pistas:p1', { title: 'Moon a' })] };
    for (const game of ['duels', 'pistas']) expect((await qualityReader.onPage(game, 'duel', round)).items[0]!.quality?.verdict).toBe('bad');
  });

  it('opens a page without it when the table cannot be read', async () => {
    const page = { total: 1, items: [item('a')] };
    db.down = true;
    expect(await qualityReader.onPage('aproximado', 'room', page)).toBe(page);
  });
});
