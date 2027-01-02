import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ImportUndo } from '../../scripts/desk-questions-import.lib.js';
import { ALL_PASSED, LANGS, byHand, line, noIdeasToday, oldOrder, open, order, question, throwaway, wipe, seenOf } from './desk-line.js';

// Questions made by hand: from their file onto the shelf and Tato's page, whatever the switch of the orders says, and to a
// player only the way every desk question goes.

const TEST_DB = process.env.DESK_IMPORT_TEST_DATABASE_URL;
if (TEST_DB) process.env.DATABASE_URL = throwaway(TEST_DB);
// Only now: what it brings along reads the address of the database once.
const { importQuestions, lineTo, readChecks, readQuestions, refusedByDatabase, undoImport } = await import('../../scripts/desk-questions-import.lib.js');

const TATO = { id: '00000000-0000-4000-8000-00000000d001', name: 'Tarn Editor', isAdmin: false };
type Hand = ReturnType<typeof byHand>;
const FINALS = ['arlen', 'brosk', 'celmo', 'dovir', 'estan'];
const file = (path: string) => readFile(new URL(`../../supabase/${path}`, import.meta.url), 'utf8');

describe('the two files', () => {
  const one = () => byHand('zorp', 'g01');
  it('are taken whole or not at all, and the reason is said', () => {
    expect(readQuestions([one()])).toHaveLength(1);
    const wrong = (change: (q: Hand) => void) => { const q = one(); change(q); return () => readQuestions([q]); };
    expect(wrong((q) => { delete (q.content.prompt as Record<string, string>).ka; })).toThrow(/prompt\.ka/);
    expect(wrong((q) => { q.content.payload.options[0]!.text.ka = '  '; })).toThrow(/text\.ka/);
    expect(wrong((q) => { q.content.payload.options[0]!.is_correct = true; })).toThrow(/one right option/);
    expect(wrong((q) => { q.content.payload.options[0]!.text.tr = q.content.payload.options[1]!.text.tr!; })).toThrow(/the same in tr/);
    expect(wrong((q) => { q.market = 'zz'; })).toThrow(/no country/);
    expect(wrong((q) => { q.type = 'countdown'; })).toThrow(/type/);
    expect(wrong((q) => { q.content.id = randomUUID(); })).toThrow(/another id/);
    expect(wrong((q) => { q.quotes = []; })).toThrow(/quotes/);
    expect(wrong((q) => { q.quotes.reverse(); q.quotes[0]!.quote = 'too short'; })).toThrow(/first quote/);
    expect(wrong((q) => { q.quotes[0]!.url = 'http://orvel.example'; })).toThrow(/url/);
    const q = one();
    expect(() => readQuestions([q, { ...byHand('other', 'g02'), id: q.id, content: { ...byHand('other', 'g02').content, id: q.id } }])).toThrow(/Twice/);
  });
  it('the checks are of exactly these questions', () => {
    const q = readQuestions([one()]);
    expect(readChecks({ [q[0]!.id]: ALL_PASSED }, q).get(q[0]!.id)).toEqual({ source: { state: 'passed' }, blind: { state: 'passed', by: 'gpt-test', note: 'answered it alone' }, language: { state: 'passed' }, repeat: { state: 'passed', by: 'gpt-test' } });
    expect(() => readChecks({}, q)).toThrow(/Without checks: g01/);
    expect(() => readChecks({ [q[0]!.id]: ALL_PASSED, [randomUUID()]: ALL_PASSED }, q)).toThrow(/no question here/);
    expect(() => readChecks({ [q[0]!.id]: { source: 'passed', blind: 'yes', language: 'passed' } }, q)).toThrow(/blind/);
    expect(() => readChecks({ [q[0]!.id]: { source: 'passed', blind: 'passed' } }, q)).toThrow(/language/);
    // Whether the bank asks the fact already: never left out, and never without who looked.
    const { repeat: _, ...without } = ALL_PASSED;
    expect(() => readChecks({ [q[0]!.id]: without }, q)).toThrow(/repeat/);
    expect(() => readChecks({ [q[0]!.id]: { ...ALL_PASSED, repeat: 'passed' } }, q)).toThrow(/say who looked/);
    expect(() => readChecks({ [q[0]!.id]: { ...ALL_PASSED, repeat: 'not done' } }, q)).toThrow(/look first/);
  });
});

describe('what the checks of the pull request found', () => {
  const shouted = (q: Hand): Hand => ({ ...q, id: q.id.toUpperCase(), content: { ...q.content, id: q.id.toUpperCase() } });

  it('capital letters in an id are the same id, in both files, and a key that is there twice is said', () => {
    const q = byHand('zorp', 'g01');
    const [one] = readQuestions([shouted(q)]);
    expect([one!.id, one!.content.id]).toEqual([q.id, q.id]);
    for (const key of [q.id, q.id.toUpperCase()]) expect([...readChecks({ [key]: ALL_PASSED }, [one!]).keys()]).toEqual([q.id]);
    expect(() => readChecks({ [q.id]: ALL_PASSED, [q.id.toUpperCase()]: { ...ALL_PASSED, source: 'failed' } }, [one!])).toThrow(/Twice in the file of checks/);
    const two = byHand('quax', 'g02'); two.id = q.id.toUpperCase(); two.content.id = two.id;
    expect(() => readQuestions([q, two])).toThrow(/Twice in the file of questions/);
    const mixed = byHand('zorp', 'g01'); mixed.content.payload.options[0]!.id = mixed.content.payload.options[1]!.id.toUpperCase();
    expect(() => readQuestions([mixed])).toThrow(/two options with one id/);
  });

  it('a proof longer than the shelf takes is refused when the file is read, so in a dry run too, with its length', () => {
    const long = byHand('zorp', 'g01');
    long.quotes = Array.from({ length: 10 }, () => ({ url: 'https://orvel.example/final', title: 'x', heading: 'h'.repeat(1000), columns: 'c'.repeat(1000), quote: 'q'.repeat(1000) })) as never;
    expect(() => readQuestions([long])).toThrow(/30038 letters together, the shelf takes 20000/);
  });

  it('only the database itself can say that nothing was written', () => {
    const said = (code: string) => Object.assign(new postgres.PostgresError({ message: 'x' } as never), { code });
    for (const code of ['23505', '23514', 'P0001', '40001', '40P01', '55P03', '57014', '42501', '25006', '25P03']) expect(refusedByDatabase(said(code)), code).toBe(true);
    // The server went down, the pooler lost it, or it says itself that it does not know.
    for (const code of ['57P01', '57P02', '08006', '08P01', 'XX000', '40003', '53100', '58030']) expect(refusedByDatabase(said(code)), code).toBe(false);
    for (const code of ['EPIPE', 'ECONNRESET', 'ETIMEDOUT', 'EPERM', 'CONNECTION_CLOSED', 'CONNECTION_ENDED', undefined, 23505]) expect(refusedByDatabase(Object.assign(new Error('x'), { code })), String(code)).toBe(false);
    expect([refusedByDatabase(null), refusedByDatabase('EPIPE')]).toEqual([false, false]);
  });

  describe('the certificate of the database', () => {
    let dir: string;
    const make = (name: string) => {
      execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost', '-keyout', path.join(dir, `${name}.key`), '-out', path.join(dir, `${name}.pem`)], { stdio: 'ignore' });
      return { key: readFileSync(path.join(dir, `${name}.key`), 'utf8'), cert: readFileSync(path.join(dir, `${name}.pem`), 'utf8') };
    };
    let ours: ReturnType<typeof make>;
    let theirs: ReturnType<typeof make>;
    beforeAll(() => { dir = mkdtempSync(path.join(tmpdir(), 'desk-ca-')); ours = make('ours'); theirs = make('theirs'); });
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    it('is asked for when an issuer is set, as text or as a file; without one all is as before, and said', () => {
      expect(lineTo('local', { DATABASE_CA: 'x' })).toEqual({ ssl: false, say: null });
      for (const env of [{}, { DATABASE_CA: ' ' }]) expect(lineTo('production', env)).toEqual({ ssl: 'require', say: expect.stringMatching(/DATABASE_CA is not set/) });
      for (const set of [ours.cert, ours.cert.replaceAll('\n', '\\n'), path.join(dir, 'ours.pem')]) {
        const { ssl, say } = lineTo('staging', { DATABASE_CA: set });
        expect([say, (ssl as { rejectUnauthorized: boolean }).rejectUnauthorized, (ssl as { ca: string }).ca.trim()]).toEqual([null, true, ours.cert.trim()]);
      }
      // Set and not to be read: never in silence back to the unchecked line.
      for (const set of ['/nowhere/orvel.pem', 'yes', path.join(dir, 'ours.key')]) expect(() => lineTo('production', { DATABASE_CA: set })).toThrow(/neither a certificate nor a file/);
    });

    it('a server with another certificate gets no word of ours', async () => {
      // As much of a database as it takes to be spoken to: yes to encryption, then its certificate.
      let words = 0;
      const server = net.createServer((socket) => {
        socket.on('error', () => undefined);
        socket.once('data', () => {
          socket.write('S');
          const safe = new tls.TLSSocket(socket, { isServer: true, key: ours.key, cert: ours.cert });
          safe.on('error', () => undefined);
          safe.on('data', () => {
            words += 1;
            const no = Buffer.from('SFATAL\0C28P01\0Mwho are you\0\0');
            const length = Buffer.alloc(4); length.writeInt32BE(no.length + 4);
            safe.end(Buffer.concat([Buffer.from('E'), length, no]));
          });
        });
      });
      await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
      const ask = async (env: NodeJS.ProcessEnv): Promise<string> => {
        words = 0;
        const one = postgres(`postgres://x:y@localhost:${(server.address() as net.AddressInfo).port}/x`, { max: 1, connect_timeout: 5, ssl: lineTo('staging', env).ssl, onnotice: () => undefined });
        try { await one`SELECT 1`; return 'answered'; } catch (error) { return String((error as { code?: string }).code); } finally { await one.end({ timeout: 1 }); }
      };
      try {
        expect([await ask({ DATABASE_CA: theirs.cert }), words]).toEqual([expect.stringMatching(/SELF_SIGNED|UNABLE_TO|CERT/), 0]);
        // The right one, and none at all as today: both come to the point of saying who we are.
        for (const env of [{ DATABASE_CA: ours.cert }, {}]) { expect(await ask(env)).toBe('28P01'); expect(words).toBeGreaterThan(0); }
      } finally { server.close(); }
    });
  });
});

(TEST_DB ? describe : describe.skip)('questions made by hand on Postgres', () => {
  let sql: typeof import('../../src/db/index.js').sql;
  let desk: typeof import('../../src/modules/harness/harness.local-desk.js').localDesk;
  let raw: postgres.Sql;
  let undo: ImportUndo | null = null;

  beforeAll(async () => {
    ({ sql } = await import('../../src/db/index.js'));
    ({ localDesk: desk } = await import('../../src/modules/harness/harness.local-desk.js'));
    raw = postgres(TEST_DB!, { max: 1, onnotice: () => undefined });
    expect((await sql<Array<{ db: string }>>`SELECT current_database() AS db`)[0]!.db).toBe(new URL(TEST_DB!).pathname.slice(1));
  });
  beforeEach(async () => {
    await wipe(sql); undo = null;
    // What a test before put into the bank would look like the questions of this one.
    await sql`DELETE FROM daily_home_items WHERE question_id IN (SELECT id FROM questions WHERE visibility = 'local')`;
    await sql`DELETE FROM questions WHERE visibility = 'local'`;
    await sql`TRUNCATE harness.local_desk_summaries, harness.home_item_checks`;
    await sql`DELETE FROM harness.policies WHERE key LIKE 'local-content.%' OR key LIKE 'local_desk.%'`;
    // The desk is on, and nobody has opened the orders.
    await sql`INSERT INTO harness.policies (key, value) VALUES ('local_desk.on', 'true')`;
    await sql`INSERT INTO harness.local_desk_summaries (market, game, items_total, items_ready, items_open, items_soft) VALUES ('ge', 'moneyDrop', 5, 2, 3, 5)`;
  });
  afterAll(async () => { await raw?.end(); await (await import('../../src/db/index.js')).disconnectDb(); });

  const load = (hand: Hand[], checks: Record<string, unknown> = {}, how: Partial<Parameters<typeof importQuestions>[3]> = {}) => {
    const questions = readQuestions(hand);
    return importQuestions(raw, questions, readChecks(Object.fromEntries(hand.map((q) => [q.id, checks[q.key] ?? ALL_PASSED])), questions), { write: true, target: 'local', keep: (u) => { undo = JSON.parse(JSON.stringify(u)) as ImportUndo; }, ...how });
  };
  const queue = async (filter: 'open' | 'failed' = 'open', country = 'ge') => (await desk.read(TATO, { country, filter })).reviewQueue;
  const everything = async () => JSON.stringify([
    await sql`SELECT * FROM harness.local_desk_questions ORDER BY id`, await sql`SELECT * FROM harness.local_desk_cards ORDER BY question_id`, await sql`SELECT * FROM harness.local_desk_summaries ORDER BY market`,
    await sql`SELECT * FROM harness.content_marks ORDER BY item_id`, await sql`SELECT * FROM harness.home_item_checks ORDER BY question_id`,
  ].map((rows) => rows.map(({ updated_at: _, ...r }) => r)));
  const three = () => [byHand('zorp one', 'g01'), byHand('zorp two', 'g02', { difficulty: 'easy' }), byHand('zorp three', 't01', { market: 'tr' })];

  it('are on the checking page of every editor while the orders are off, with all their proof and what nobody has checked', async () => {
    const hand = three();
    expect(await load(hand, { g02: { ...ALL_PASSED, blind: 'not done', language: { state: 'failed', note: 'the Turkish has a slip' } } })).toMatchObject({ added: hand.map((q) => q.id), ready: 2, open: 0, failed: 1 });
    expect((await desk.read(TATO, {})).canOrder).toBe(false);
    const [card, ...more] = await queue();
    expect(more).toHaveLength(0);
    expect(card).toMatchObject({
      id: hand[0]!.id, game: 'moneyDrop', level: 'easy', previewEn: { prompt: 'Who scored twice for Tarnwick in the zorp one final?', expected: 'Teo Varga zorp one' }, previewKa: { expected: 'ka Teo Varga zorp one' },
      proof: { sourceTitle: 'The final', sourceUrl: 'https://orvel.example/final', pages: [{ url: 'https://orvel.example/final', title: 'The final' }, { url: 'https://orvel.example/squads', title: 'Squads' }] },
    });
    expect(card).not.toHaveProperty('order');
    expect((card!.proof as { quote: string }).quote).toBe('The final > Second half\nTeo Varga zorp one scored both goals for Tarnwick.\n\nSquads > Tarnwick\nNo. | Player | Club\n9 | Teo Varga | Tarnwick');
    // Nobody looked at the country and the level: that is said.
    expect(card!.checks.map((c) => [c.key, c.state])).toEqual([['a', 'passed'], ['b', 'passed'], ['c', 'open'], ['d', 'passed'], ['e', 'open'], ['f', 'passed']]);
    const [failed] = await queue('failed');
    expect(failed).toMatchObject({ id: hand[1]!.id, blockedReason: 'Failed: languages' });
    expect(await queue('open', 'tr')).toHaveLength(1);
    expect((await sql`SELECT writer_maker, writer_model, state, order_id FROM harness.local_desk_questions WHERE id = ${hand[0]!.id}`)[0]).toEqual({ writer_maker: 'claude', writer_model: 'agent helper', state: 'ready', order_id: null });
    expect(await sql`SELECT 1 FROM public.questions WHERE id = ANY(${sql.array(hand.map((q) => q.id))}::uuid[])`).toHaveLength(0);
  });

  it('come in the order of the file, before what is there, and the stock counts them', async () => {
    const hand = Array.from({ length: 5 }, (_, i) => byHand(`zorp ${FINALS[i]}`, `g0${i}`));
    const have = async () => (await desk.read(TATO, { country: 'ge' })).needs.find((n) => n.country === 'ge' && n.game === 'moneyDrop')?.have ?? 0;
    const before = await have();
    await load(hand, { g03: { ...ALL_PASSED, blind: 'failed' } });
    expect((await queue()).map((c) => c.id)).toEqual([0, 1, 2, 4].map((i) => hand[i]!.id));
    expect(await have()).toBe(before + 4);
  });

  it('a second import stands before the first, in every country by itself, also before what the bank has there', async () => {
    await sql`INSERT INTO harness.local_desk_cards (challenge_type, market, question_id, difficulty, sort_order, all_passed, has_failed, preview_en, preview_ka, proof, checks) VALUES ('moneyDrop', 'tr', ${randomUUID()}, 'easy', -40, false, false, '{}', '{}', '{}', '[]')`;
    const first = Array.from({ length: 5 }, (_, i) => byHand(`zorp ${FINALS[i]}`, `g0${i}`));
    await load(first);
    const second = [byHand('quax arlen', 'g10'), byHand('quax celmo', 't10', { market: 'tr' }), byHand('quax brosk', 'g11')];
    // The first ones again in the same file: they stay where they are.
    await load([first[2]!, ...second]);
    expect((await queue()).map((c) => c.id)).toEqual([second[0]!, second[2]!, ...first].map((q) => q.id));
    expect((await queue('open', 'tr'))[0]!.id).toBe(second[1]!.id);
    const last = byHand('quax c', 'g12');
    await load([last]);
    expect((await queue())[0]!.id).toBe(last.id);
    expect((await sql`SELECT count(*)::int AS n, count(DISTINCT sort_order)::int AS places FROM harness.local_desk_cards WHERE market = 'ge'`)[0]).toEqual({ n: 8, places: 8 });
  });

  it('a file with capital letters: again it changes nothing, and its undo takes it back', async () => {
    const empty = await everything();
    const q = byHand('zorp', 'g01');
    const shouted = { ...q, id: q.id.toUpperCase(), content: { ...q.content, id: q.id.toUpperCase() } };
    expect((await load([shouted])).added).toEqual([q.id]);
    expect(undo!.added[0]!.id).toBe(q.id);
    expect(await load([shouted])).toMatchObject({ added: [], rechecked: [], same: [q.id] });
    expect(await load([q])).toMatchObject({ added: [], same: [q.id] });
    expect(await undoImport(raw, { ...undo!, added: undo!.added.map((a) => ({ ...a, id: a.id.toUpperCase() })) }, { write: true, target: 'local' })).toEqual({ removed: 1, rechecked: 0 });
    expect(await everything()).toBe(empty);
  });

  it('the longest proof that is let through is one that the shelf takes, whole', async () => {
    const q = byHand('zorp', 'g01');
    q.quotes = Array.from({ length: 10 }, (_, i) => ({ url: 'https://orvel.example/final', title: 'x', heading: 'h'.repeat(998), quote: (i < 9 ? '𝕢' : 'q').repeat(i < 9 ? 500 : 1000) })) as never;
    // 9 × (998 + 1 + 500) + 998 + 1 + 1000 letters and 9 gaps of two; the column names fill it up to the last letter.
    const room = 20_000 - (9 * 1499 + 1999 + 18);
    for (let left = room, i = 0; left > 0; i += 1) { const n = Math.min(1000, left - 1); (q.quotes[i] as { columns?: string }).columns = 'c'.repeat(n); left -= n + 1; }
    await load([q]);
    expect((await sql`SELECT length(passage) AS n FROM harness.local_desk_questions`)[0]!.n).toBe(20_000);
    const more = structuredClone(q); (more.quotes[0] as { heading: string }).heading += 'h';
    expect(() => readQuestions([more])).toThrow(/20001 letters/);
  });

  it('the line breaks behind the last word: the questions are there, and nobody says they are not', async () => {
    const to = new URL(TEST_DB!);
    const proxy = net.createServer((client) => {
      const server = net.connect(Number(to.port || 5432), to.hostname);
      let over = false;
      for (const s of [client, server]) s.on('error', () => undefined);
      client.on('data', (d) => { if (/commit/i.test(d.toString('latin1'))) over = true; server.write(d); });
      // The database has done it; its answer never comes through.
      server.on('data', (d) => { if (over) { client.destroy(); server.end(); } else client.write(d); });
      client.on('close', () => server.end());
    });
    await new Promise<void>((resolve) => { proxy.listen(0, '127.0.0.1', resolve); });
    const via = new URL(TEST_DB!); via.hostname = '127.0.0.1'; via.port = String((proxy.address() as net.AddressInfo).port);
    const one = postgres(via.href, { max: 1, prepare: false, onnotice: () => undefined });
    const q = readQuestions([byHand('zorp', 'g01')]);
    try {
      const error = await importQuestions(one, q, readChecks({ [q[0]!.id]: ALL_PASSED }, q), { write: true, target: 'local' }).then(() => null, (e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect(refusedByDatabase(error)).toBe(false);
      expect(await sql`SELECT 1 FROM harness.local_desk_questions`).toHaveLength(1);
    } finally { await one.end({ timeout: 1 }); proxy.close(); }
  });

  it('the script itself: a refusal of the database sets the undo file aside, a good end keeps it', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'desk-import-'));
    const q = byHand('zorp', 'g01');
    writeFileSync(path.join(dir, 'q.json'), JSON.stringify([q]));
    writeFileSync(path.join(dir, 'c.json'), JSON.stringify({ [q.id]: ALL_PASSED }));
    const script = () => spawnSync('npx', ['tsx', 'scripts/desk-questions-import.ts', '--file', path.join(dir, 'q.json'), '--checks', path.join(dir, 'c.json'), '--target', 'local', '--write', '--undo', path.join(dir, 'undo.json')], { encoding: 'utf8', env: { ...process.env, DATABASE_URL: TEST_DB! } });
    try {
      await sql.unsafe(`CREATE FUNCTION harness.zorp_no() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'zorp says no'; END $f$; CREATE TRIGGER zorp_no BEFORE INSERT ON harness.local_desk_cards FOR EACH ROW EXECUTE FUNCTION harness.zorp_no()`);
      const no = script();
      expect([no.status, no.stderr]).toEqual([1, expect.stringContaining('zorp says no')]);
      expect(no.stderr).not.toContain('not known');
      expect(readdirSync(dir).filter((f) => f.startsWith('undo'))).toEqual(['undo.json.not-written']);
      await sql.unsafe('DROP TRIGGER zorp_no ON harness.local_desk_cards');
      expect(script()).toMatchObject({ status: 0, stdout: expect.stringContaining('New: 1.') });
      expect(readdirSync(dir)).toContain('undo.json');
    } finally {
      await sql.unsafe('DROP FUNCTION IF EXISTS harness.zorp_no() CASCADE');
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('dry run writes nothing; the same files again change nothing; a wrong number of new ones stops it', async () => {
    const hand = three();
    const empty = await everything();
    expect(await load(hand, {}, { write: false })).toMatchObject({ added: hand.map((q) => q.id) });
    await expect(load(hand, {}, { expect: 2 })).rejects.toThrow(/3 would be new, not 2/);
    expect([await everything(), undo]).toEqual([empty, null]);
    await load(hand, {}, { expect: 3 });
    const full = await everything();
    undo = null;
    expect(await load(hand)).toMatchObject({ added: [], rechecked: [], same: hand.map((q) => q.id) });
    expect([await everything(), undo]).toEqual([full, null]);
  });

  it('refuses all of them for one that is in the bank, is asked already, or is there with another text', async () => {
    const [category, id] = [randomUUID(), randomUUID()];
    await sql`INSERT INTO categories (id, slug, name, is_active) VALUES (${category}, ${`tarnwick-${category}`}, '{"en": "Tarnwick"}', true)`;
    const inBank = byHand('zorp bank', 'g01');
    await sql`INSERT INTO questions (id, category_id, type, difficulty, status, prompt) VALUES (${id}, ${category}, 'mcq_single', 'easy', 'published', ${sql.json({ en: inBank.content.prompt.en!.toUpperCase() })})`;
    await expect(load([byHand('zorp free', 'g02'), inBank])).rejects.toThrow(/g01: the question bank asks it word for word/);
    const sameId = byHand('zorp id', 'g03'); sameId.id = id; sameId.content.id = id;
    await expect(load([sameId])).rejects.toThrow(/g03: its id is in the question bank/);
    expect(await sql`SELECT 1 FROM harness.local_desk_questions`).toHaveLength(0);

    const hand = byHand('zorp', 'g04');
    await load([hand]);
    const changed = structuredClone(hand); changed.content.payload.options[0]!.text.ka = 'სხვა';
    await expect(load([changed])).rejects.toThrow(/g04: it is on the shelf with another text/);
    await expect(load([byHand('zorp', 'g05')])).rejects.toThrow(/g05: the desk asks it word for word/);
    // The other way round: the bank takes none of them.
    await expect(sql`INSERT INTO questions (id, category_id, type, difficulty, status, prompt) VALUES (${hand.id}, ${category}, 'mcq_single', 'easy', 'published', '{"en": "x"}')`).rejects.toThrow(/stays out of the question bank/);
    await sql`DELETE FROM questions WHERE id = ${id}`;
  });

  it.each([
    ['good', { action: 'good' as const }, 1], ['an edit', { action: 'change' as const, note: 'shorter, please' }, 1], ['a no for the country', { action: 'not_good' as const, reason: 'too_hard' as const }, 1], ['a wrong fact', { action: 'not_good' as const, reason: 'fact_wrong' as const, note: 'It was Orvel' }, 0],
  ])('%s, and its undo, work as on every other card and leave everything as it was', async (_what, decision, still) => {
    const [hand] = [byHand('zorp', 'g01')];
    await load([hand!]);
    const before = await everything();
    const done = await desk.review(hand!.id, { game: 'moneyDrop', market: 'ge', note: '', seen: await seenOf(sql, hand!.id), ...decision }, TATO);
    expect(done.desk!.reviewQueue).toHaveLength(0);
    expect(await sql`SELECT 1 FROM harness.local_desk_cards WHERE out_at IS NULL`).toHaveLength(still);
    // The counters are of the question bank: they do not move.
    expect((await sql`SELECT items_total, items_ready, items_open, items_soft FROM harness.local_desk_summaries`)[0]).toEqual({ items_total: 5, items_ready: 2, items_open: 3, items_soft: 5 });
    await expect(desk.review(hand!.id, { game: 'moneyDrop', market: 'ge', action: 'good', note: '', seen: await seenOf(sql, hand!.id) }, TATO)).rejects.toThrow();
    expect((await desk.undoDecision(done.decisionId, TATO)).desk!.reviewQueue.map((c) => c.id)).toEqual([hand!.id]);
    expect(await everything()).toBe(before);
  });

  it('go to a player only when ready, called good and switched on; a check that says no later takes one back', async () => {
    const hand = [byHand('zorp ready', 'g01'), byHand('zorp unread', 'g02'), byHand('zorp unseen', 'g03')];
    const unread = { ...ALL_PASSED, blind: 'not done' };
    await load(hand, { g02: unread });
    const user = randomUUID();
    await sql`INSERT INTO users (id, email, nickname, role, country) VALUES (${user}, ${`${user}@example.invalid`}, ${user.slice(0, 12)}, 'user', 'GE')`;
    const joined = () => sql`SELECT harness.local_shelf_joins()`;
    const plays = async () => (await Promise.all(hand.map(async (q) => (await sql<Array<{ yes: boolean }>>`SELECT harness.local_plays(${user}, 'moneyDrop', ${q.id}, harness.local_parts(${q.id}) ->> 'v') AS yes`)[0]!.yes)));
    const drawn = async () => (await sql<Array<{ id: string }>>`SELECT id FROM harness.local_draw(${user}, 'moneyDrop')`).map((r) => r.id);
    for (const q of hand.slice(0, 2)) await desk.review(q.id, { game: 'moneyDrop', market: 'ge', action: 'good', note: '', seen: await seenOf(sql, q.id) }, TATO);
    expect([await plays(), await drawn()]).toEqual([[false, false, false], []]);
    await sql`INSERT INTO harness.policies (key, value) VALUES ('local-content.on', 'true'), ('local-content.market.ge.on', 'true'), ('local-content.places.money-drop', '5')`;
    // Not from the shelf: from the bank, once it is there.
    expect([await plays(), await drawn()]).toEqual([[false, false, false], []]);
    await joined();
    expect(await plays()).toEqual([true, false, false]);
    // The blind answer came, and it was ours: Tato's Good counts now. The other one's proof fell.
    await load(hand, { g01: { ...ALL_PASSED, source: { state: 'failed', note: 'the page says something else' } } });
    await joined();
    expect(await plays()).toEqual([false, true, false]);
    expect(await drawn()).toEqual([hand[1]!.id]);
    expect((await sql`SELECT has_failed FROM harness.local_desk_cards WHERE question_id = ${hand[0]!.id}`)[0]!.has_failed).toBe(true);
    // The database itself calls nothing ready that is not checked.
    await expect(sql`UPDATE harness.local_desk_questions SET state = 'ready' WHERE id = ${hand[0]!.id}`).rejects.toThrow(/by_hand_ready/);
    for (const extra of ['country', 'repeat']) {
      await load(hand, { g01: ALL_PASSED }); await load(hand, { g01: { ...ALL_PASSED, [extra]: 'failed' } });
      expect((await plays())[0], extra).toBe(false);
    }
  });

  it('one that looks like a question of the shelf or the bank stops the import until somebody says why not', async () => {
    const one = byHand('zorp bank', 'g01');
    await load([one]);
    const again = byHand('zorp bank', 'g02');
    again.content.prompt.en = 'In the zorp bank final, who scored twice for Tarnwick?';
    for (const write of [false, true]) await expect(load([again], {}, { write })).rejects.toThrow(new RegExp(`g02: it looks like ${one.id}, "Who scored twice for Tarnwick in the zorp bank final\\?"`));
    // The same of one in the bank, on a quiz page or not.
    const [category, id] = [randomUUID(), randomUUID()];
    await sql`INSERT INTO categories (id, slug, name, is_active, campaign_only) VALUES (${category}, ${`tarnwick-${category}`}, '{"en": "Tarnwick"}', true, true)`;
    await sql`INSERT INTO questions (id, category_id, type, difficulty, status, prompt) VALUES (${id}, ${category}, 'mcq_single', 'easy', 'published', ${sql.json({ en: 'In the final of the zorp bank, who scored twice for Tarnwick?' })})`;
    await sql`INSERT INTO question_payloads (question_id, payload) VALUES (${id}, ${sql.json(one.content.payload as never)})`;
    // A reason is about one question: no general note, and not the reason for another one, lets it through.
    const not = (ids: string[]) => ({ g02: { ...ALL_PASSED, repeat: { state: 'passed', by: 'gpt-test', note: 'nothing like it', not_same_as: Object.fromEntries(ids.map((i) => [i, 'another final'])) } } });
    await expect(load([again], not([]))).rejects.toThrow(one.id);
    await expect(load([again], not([one.id]))).rejects.toThrow(new RegExp(`imported:\\s+g02: it looks like ${id}[^\\n]*$`));
    await expect(load([again], not([id, randomUUID()]))).rejects.toThrow(new RegExp(`imported:\\s+g02: it looks like ${one.id}[^\\n]*$`));
    expect(await load([again], not([one.id, id]))).toMatchObject({ added: [again.id], ready: 1 });
    await sql`DELETE FROM questions WHERE id = ${id}`;
    // Two of one file: the reason may stand with either.
    const [left, right] = [byHand('quax tower', 'g03'), byHand('quax tower', 'g04')];
    right.content.prompt.en = 'In the quax tower final, who scored twice for Tarnwick?';
    await expect(load([left, right])).rejects.toThrow(/it looks like g0[34] \(/);
    expect(await load([left, right], { g03: { ...ALL_PASSED, repeat: { ...ALL_PASSED.repeat, not_same_as: { [right.id]: 'another tower' } } } })).toMatchObject({ ready: 2 });
  });

  it('an import and the round that puts the shelf into the bank never run beside each other: a check that failed meanwhile keeps its question out', async () => {
    const hand = [byHand('zorp race', 'g01')];
    await load(hand);
    // The import that says it failed is on its way, and not finished.
    const other = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => undefined });
    try {
      await other`BEGIN`; await other`SELECT pg_advisory_xact_lock(hashtext('local-desk-load'))`;
      expect((await sql<Array<{ n: number }>>`SELECT harness.local_shelf_joins() AS n`)[0]!.n).toBe(0);
      await expect(load(hand, { g01: { ...ALL_PASSED, source: { state: 'failed', note: 'x' } } })).rejects.toThrow(/try again/);
      await other`COMMIT`;
      await load(hand, { g01: { ...ALL_PASSED, source: { state: 'failed', note: 'x' } } });
      expect((await sql<Array<{ n: number }>>`SELECT harness.local_shelf_joins() AS n`)[0]!.n).toBe(0);
      expect(await sql`SELECT 1 FROM questions WHERE id = ${hand[0]!.id} AND status = 'published'`).toHaveLength(0);
    } finally { await other.end(); }
  });

  it('one import is taken back whole, until somebody has decided, a player has had one, or a later import changed it', async () => {
    const empty = await everything();
    const hand = three();
    await load(hand);
    const first = undo!;
    const loaded = await everything();
    expect(await undoImport(raw, first, { write: false, target: 'local' })).toEqual({ removed: 3, rechecked: 0 });
    expect(await everything()).toBe(loaded);
    await expect(undoImport(raw, first, { write: true, target: 'staging' })).rejects.toThrow(/undo file is of local/);

    await load(hand, { g02: { ...ALL_PASSED, language: 'failed' } });
    const second = undo!;
    expect([second.added.length, second.rechecked.length]).toEqual([0, 1]);
    await expect(undoImport(raw, first, { write: true, target: 'local' })).rejects.toThrow(/g02: it has changed since/);
    expect(await undoImport(raw, second, { write: true, target: 'local' })).toEqual({ removed: 0, rechecked: 1 });
    expect(await everything()).toBe(loaded);

    const { decisionId } = await desk.review(hand[0]!.id, { game: 'moneyDrop', market: 'ge', action: 'good', note: '', seen: await seenOf(sql, hand[0]!.id) }, TATO);
    await expect(undoImport(raw, first, { write: true, target: 'local' })).rejects.toThrow(/g01: somebody has decided on it/);
    await desk.undoDecision(decisionId, TATO);
    await sql`DELETE FROM harness.local_desk_decisions`;
    await sql`INSERT INTO harness.local_desk_served (user_id, question_id, day) VALUES (${randomUUID()}, ${hand[2]!.id}, current_date)`;
    await expect(undoImport(raw, first, { write: true, target: 'local' })).rejects.toThrow(/t01: a player has had it/);
    expect(await sql`SELECT 1 FROM harness.local_desk_questions`).toHaveLength(3);
    await sql`DELETE FROM harness.local_desk_served`;
    await undoImport(raw, first, { write: true, target: 'local' });
    expect(await everything()).toBe(empty);
  });

  it('new checks are not taken back once somebody has decided on them, or a player has had the question', async () => {
    const hand = three();
    await load(hand, { g02: { ...ALL_PASSED, language: 'failed' } });
    await load(hand);
    const recheck = undo!;
    expect([recheck.added.length, recheck.rechecked.length]).toEqual([0, 1]);
    const { decisionId } = await desk.review(hand[1]!.id, { game: 'moneyDrop', market: 'ge', action: 'good', note: '', seen: await seenOf(sql, hand[1]!.id) }, TATO);
    const decided = await everything();
    for (const write of [false, true]) await expect(undoImport(raw, recheck, { write, target: 'local' })).rejects.toThrow(/g02: somebody has decided on it/);
    expect(await everything()).toBe(decided);

    await desk.undoDecision(decisionId, TATO);
    await sql`DELETE FROM harness.local_desk_decisions`;
    await sql`INSERT INTO harness.local_desk_served (user_id, question_id, day) VALUES (${randomUUID()}, ${hand[1]!.id}, current_date)`;
    await expect(undoImport(raw, recheck, { write: true, target: 'local' })).rejects.toThrow(/g02: a player has had it/);
    await sql`DELETE FROM harness.local_desk_served`;
    // What was said of a question it does not touch is no matter.
    await desk.review(hand[0]!.id, { game: 'moneyDrop', market: 'ge', action: 'good', note: '', seen: await seenOf(sql, hand[0]!.id) }, TATO);
    expect(await undoImport(raw, recheck, { write: true, target: 'local' })).toEqual({ removed: 0, rechecked: 1 });
    expect((await sql`SELECT state FROM harness.local_desk_questions WHERE id = ${hand[1]!.id}`)[0]!.state).toBe('written');
  });

  it('also once they are in the bank for their country: the same file again changes nothing, a failed check takes one out, and an import is taken back whole unless one was changed there', async () => {
    const hand = three();
    await load(hand);
    const first = undo!;
    const joined = (await sql<Array<{ n: number }>>`SELECT harness.local_shelf_joins() AS n`)[0]!.n;
    expect(joined).toBe(3);
    const bank = () => sql<Array<{ status: string; visibility: string }>>`SELECT status, visibility FROM questions WHERE id = ANY(${hand.map((q) => q.id)}::uuid[]) ORDER BY status`;
    expect(await load(hand)).toMatchObject({ added: [], rechecked: [] });
    await load(hand, { g02: { ...ALL_PASSED, language: 'failed' } });
    expect((await bank()).map((q) => q.status)).toEqual(['archived', 'published', 'published']);
    expect(await undoImport(raw, undo!, { write: true, target: 'local' })).toEqual({ removed: 0, rechecked: 1 });
    // Its checks are as before. Whether it is asked again is for a person: until then the import counts as touched.
    await expect(undoImport(raw, first, { write: true, target: 'local' })).rejects.toThrow(/g02: it was changed or taken out in the question bank/);
    await sql`UPDATE questions SET status = 'published' WHERE id = ${hand[1]!.id}`;
    // Somebody corrects one while it is taken back: it waits for them, sees it, and takes nothing.
    let let_go!: () => void; const held = new Promise<void>((ok) => { let_go = ok; });
    let began!: () => void; const holds = new Promise<void>((ok) => { began = ok; });
    const edit = sql.begin(async (tx) => { await tx`UPDATE questions SET prompt = prompt || '{"en": "Corrected meanwhile?"}' WHERE id = ${hand[0]!.id}`; began(); await held; });
    await holds;
    const undoing = undoImport(raw, first, { write: true, target: 'local' }).then(() => 'taken', (e: Error) => e.message);
    await new Promise((ok) => { setTimeout(ok, 300); });
    let_go(); await edit;
    expect(await undoing).toMatch(/g01: it was changed or taken out in the question bank/);
    expect(await bank()).toHaveLength(3);
    await sql`UPDATE questions q SET prompt = d.prompt FROM harness.local_desk_questions d WHERE d.id = q.id`;
    expect(await undoImport(raw, first, { write: true, target: 'local' })).toEqual({ removed: 3, rechecked: 0 });
    expect(await bank()).toHaveLength(0);
    expect(await sql`SELECT 1 FROM daily_home_items WHERE question_id = ANY(${hand.map((q) => q.id)}::uuid[])`).toHaveLength(0);
  });

  it('an ordered question keeps every rule it had, and the line never asks one of these again', async () => {
    await open(sql); await noIdeasToday(sql);
    const w = line(sql);
    const hand = byHand('zorp', 'g01');
    await load([hand]);
    const made = await oldOrder(sql, order(2), TATO);
    const write = (await w.claim())!;
    await w.run(write);
    await w.done(write, { questions: [question('zorp'), question('quax')] });
    // The first of the two is word for word the one made by hand.
    expect((await sql`SELECT prompt ->> 'en' AS en FROM harness.local_desk_questions WHERE order_id = ${made.id}`).map((q) => q.en)).toEqual([question('quax').prompt.en]);
    expect(JSON.stringify((await sql`SELECT harness.local_desk_asked('desk', '') AS all`)[0]!.all)).toContain(hand.id);
    const [ordered] = await sql<Array<{ id: string }>>`SELECT id FROM harness.local_desk_questions WHERE order_id = ${made.id}`;
    await expect(sql`UPDATE harness.local_desk_questions SET state = 'ready' WHERE id = ${ordered!.id}`).rejects.toThrow(/_ready|_checked/);
    for (const column of ['order_id', 'brief_id', 'writer_run']) await expect(sql`UPDATE harness.local_desk_questions SET ${sql(column)} = NULL WHERE id = ${ordered!.id}`, column).rejects.toThrow(/origin/);
    await expect(sql`UPDATE harness.local_desk_cards SET order_id = ${made.id} WHERE question_id = ${hand.id}`).rejects.toThrow(/one_origin/);
    await expect(sql`UPDATE harness.local_desk_questions SET prompt = prompt - 'ka' WHERE id = ${hand.id}`).rejects.toThrow(/origin/);
  });

  it('says which release is missing, on a database without the shelf, and goes with its own rollback', async () => {
    const hand = byHand('zorp', 'g01');
    await load([hand]);
    await sql`INSERT INTO harness.local_desk_served (user_id, question_id, day) VALUES (${randomUUID()}, ${hand.id}, current_date)`;
    await raw.unsafe(await file('rollbacks/20261231290100_desk_questions_by_hand_rollback.sql'));
    expect([await sql`SELECT 1 FROM harness.local_desk_questions`, await sql`SELECT 1 FROM harness.local_desk_cards`].map((r) => r.length)).toEqual([0, 0]);
    await expect(load([hand])).rejects.toThrow(/release the backend with the migrations .*20261231290100 first/);
    await raw.begin(async (tx) => { await tx.unsafe(await file('migrations/20261231290100_desk_questions_by_hand.sql')); });
    expect((await load([hand])).added).toEqual([hand.id]);
    expect(LANGS).toHaveLength(12);
  });

  it('its settings end with its transaction', async () => {
    const one = postgres(TEST_DB!, { max: 1, onnotice: () => undefined });
    try {
      const settings = async () => (await one`SELECT current_setting('lock_timeout') AS a, current_setting('statement_timeout') AS b, current_setting('row_security') AS c, current_setting('default_transaction_read_only') AS d, current_setting('transaction_read_only') AS e`)[0];
      const before = await settings();
      const q = readQuestions([byHand('zorp', 'g01')]);
      for (const write of [false, true]) await importQuestions(one, q, readChecks({ [q[0]!.id]: ALL_PASSED }, q), { write, target: 'local' });
      expect(await settings()).toEqual(before);
    } finally { await one.end(); }
  });
});
