import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';
import { ConflictError } from '../../src/core/errors.js';
import { CLIP, DRAWN, FILE, KNOWN, LOOK, MEASURED, READ, clipAt, goal as invented, named } from './goal-boards.fixtures.js';
import { hostedGoalClip } from '../../src/modules/guess-the-goal/guess-the-goal.video.js';
import type { Goal } from '../../src/modules/harness/harness.goal-boards.rules.js';

/**
 * The Goal maker on real Postgres: a day's goals are drawn, compared and looked up, answered through the function the
 * worker calls; a person puts them in the game and takes them out. Invented goals only.
 *   GOAL_BOARDS_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_goals
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
const url = process.env.GOAL_BOARDS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');
db.sql = postgres(url ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 4, onnotice: () => undefined });
/** The store of the clips; `down`: it does not answer; `file`: the bytes that lie there now, when they are not those of the name; `copied`: what got a name of its own; `loose`: the bytes at an address that does not name them. */
const store = vi.hoisted(() => ({ down: false, copied: [] as string[], file: null as string | null, loose: 'c'.repeat(64), asked: [] as string[], gone: '', meanwhile: null as null | (() => Promise<unknown>) }));
vi.mock('../../src/modules/harness/harness.goal-clip.js', async (real) => {
  const actual = await real<typeof import('../../src/modules/harness/harness.goal-clip.js')>();
  return {
    ...actual,
    fixedClip: async (slug: string, clip: string) => {
      if (store.down) throw new Error('The clip could not be copied');
      if (actual.clipSha(clip)) return clip;
      store.copied.push(clip);
      return `${clip.split('/goal-clips/')[0]}/goal-clips/${slug}-${actual.bytesNamed(clip) ?? store.loose}.mp4`;
    },
    clipStands: async (clip: string, from: string | null = null) => {
      await store.meanwhile?.(); store.asked.push(clip);
      if (store.down || (store.gone && clip.includes(store.gone))) throw new Error('The clip could not be read');
      if (store.file && store.file !== actual.clipSha(clip)) throw new Error('Another file lies at the address of the clip');
      if (from && !actual.bytesNamed(from) && store.loose !== actual.clipSha(clip)) throw new ConflictError('Somebody put another video at the address of this goal');
      return true;
    },
  };
});
const { goalBoards } = await import('../../src/modules/harness/harness.goal-boards.js');
const { editorPages } = await import('../../src/modules/harness/harness.editor-pages.js');
const { agentWork } = await import('../../src/modules/harness/harness.agent-work.js');
const { goalSteps, madeToday } = await import('../../src/modules/harness/harness.made.js');

type J = Record<string, any>;
type Say = (step: string, input: J) => J | null | undefined | Promise<J | null | undefined>;
const late = (days = 0) => new Date(`${new Date(Date.now() + days * 86_400_000).toLocaleDateString('en-CA', { timeZone: 'Asia/Tbilisi' })}T19:30:00Z`);
const OTHER_MAN = { ...KNOWN, scorer: 'Oro Crater', shirt: 6, names: { ...KNOWN.names, scorer: named('Oro Crater') } };
/** Where the clips of new goals lie: no address the game plays. */
const RELEASED = CLIP.replace(/moon-\w+\.mp4$/, `releases/${'a'.repeat(64)}/${'b'.repeat(64)}.mp4`);
/** And where they lay before that: anybody can put another file there. */
const LOOSE = CLIP.replace(`-${FILE}`, '');
const NEW_STEPS = DRAWN.steps.map((s) => ({ ...s, duration: s.duration + 0.1 }));

describe.skipIf(!url)('the Goal maker on real Postgres', () => {
  let perDay = 4;
  const s = () => db.sql;
  const set = (key: string, value: unknown) => s()`UPDATE harness.policies SET value = ${s().json(value as never)} WHERE key = ${key}`;
  let n = 0;
  async function add(over: Partial<Goal> & { source?: string } = {}): Promise<string> {
    n += 1;
    const g = invented(over);
    const [r] = await s()<Array<{ id: string }>>`
      INSERT INTO goal_choreographies (slug, status, difficulty, title, options, fun_fact, bonus, players, steps, scorer, match_label, year, mirrored_url, source)
      VALUES (${`moon-goal-${n}`}, ${g.status}, ${g.difficulty}, ${s().json(g.title as never)}, ${s().json(g.options as never)}, ${s().json(g.fun_fact as never)}, ${s().json(g.bonus as never)}, ${s().json(g.players as never)}, ${s().json(g.steps as never)}, ${g.scorer}, ${`${g.match_label}, round ${n}`}, ${g.year}, ${g.mirrored_url}, ${over.source ?? 'agent'}) RETURNING id`;
    return r!.id;
  }
  const goalNow = async (id: string) => (await s()<J[]>`SELECT * FROM goal_choreographies WHERE id = ${id}`)[0]!;
  /** A person's word on the drawing as it stands now; `at` for one who has an older page open. */
  const cardOf = async (id: string) => (await goalBoards.view()).cards.find((c) => c.id === id);
  const decide = async (id: string, what: { action: 'publish' | 'again' | 'refuse' | 'bonus'; note?: string; at?: string }, by: string) => {
    const [r] = await s()<J[]>`SELECT updated_at FROM harness.goal_boards WHERE id = ${id}`;
    return goalBoards.decide(id, { at: (await cardOf(id))?.at ?? r!.updated_at.toISOString(), ...what }, by);
  };
  const undo = async (id: string, at?: string) => goalBoards.undo(id, at ?? (await s()<J[]>`SELECT updated_at FROM harness.goal_boards WHERE id = ${id}`)[0]!.updated_at.toISOString(), 'Moon editor');
  const callBad = (id: string) => s()`INSERT INTO harness.content_marks (game, shelf, item_id, mark, member, member_id) VALUES ('guess-the-goal', 'goals', ${id}, 'bad', 'Moon editor', 'm1')`;
  const line = async (id: string) => (await s()<J[]>`SELECT * FROM harness.goal_boards WHERE goal_id = ${id} ORDER BY created_at DESC LIMIT 1`)[0]!;
  /** As the worker says it: the sha256 of the clip it got. */
  const fileOf = (input: J) => /([0-9a-f]{64})\.mp4$/.exec(input.clip as string)?.[1] ?? FILE;
  const right = (step: string, input: J): J => step === 'read' ? { ...READ, file: fileOf(input) } : step === 'look' ? { ...LOOK, of: input.of, file: fileOf(input) } : step === 'draw' ? { board: { measured: true, begins: 'move', missing: '' }, game: { ...DRAWN, steps: NEW_STEPS }, faults: [], why: 'Seen from the main camera', close: 8, file: fileOf(input) } : step === 'check' ? { pass: true, fixes: [], footage_problems: '', why: 'The same', close: 9, file: fileOf(input) }
    : { items: [{ id: input.board, claims: input.items[0].claims.map((_: unknown, i: number) => ({ c: i + 1, verdict: 'true', is: '', url: 'https://records.moonleague.org/cup', seen: true })) }] };
  /** Every waiting job is done as the worker does it; `say` changes an answer, or leaves it out with null. */
  async function work(say: Say = () => undefined): Promise<string[]> {
    const jobs = await s()<J[]>`UPDATE harness.jobs SET status = 'running', lease_owner = 't', lease_token = gen_random_uuid(), lease_until = now() + interval '5 min', started_at = clock_timestamp() WHERE starts_with(kind, 'goal_') AND status = 'queued' RETURNING id, kind, input, lease_token, agent_slug`;
    for (const job of jobs) {
      const step = job.kind.slice(5) as string;
      const other = step === 'read' || step === 'look';
      const [run] = await s()<J[]>`INSERT INTO harness.runs (job_id, agent_slug, provider, model, prompt_version, worker, status, started_at) VALUES (${job.id}, ${job.agent_slug}, ${other ? 'codex' : 'claude'}, ${other ? 'gpt-blind' : `claude-${step}`}, 't', 't', 'succeeded', clock_timestamp()) RETURNING id`;
      const said = await say(step, job.input);
      if (said !== null) {
        const [{ ok }] = await s()<[{ ok: boolean }]>`SELECT harness.goal_done(${job.id}, ${job.lease_token}, ${run!.id}, ${s().json({ ...right(step, job.input), ...said } as never)}) AS ok`;
        expect(ok).toBe(true);
      }
      await s()`UPDATE harness.jobs SET status = 'done', finished_at = now(), lease_token = NULL, result = '{"saved": true, "done": 1}' WHERE id = ${job.id}`;
    }
    return jobs.map((j) => j.kind.slice(5) as string);
  }
  async function through(say?: Say, now = late()): Promise<string[]> {
    const steps: string[] = [];
    for (let i = 0; i < 20; i += 1) { await goalBoards.runDue(now); const done = await work(say); if (!done.length) break; steps.push(...done); }
    return steps;
  }

  // The people of these tests are HQ's people: what one of them took in hand stays with a person.
  beforeAll(async () => { for (const [slug, name] of [['t-moon-editor', 'Moon editor'], ['t-another-editor', 'Another editor'], ['t-another', 'Another'], ['t-moon-tato', 'Moon Tato']]) await s()`INSERT INTO hq.members (slug, kind, name, runtime) VALUES (${slug}, 'human', ${name}, 'none') ON CONFLICT (slug) DO NOTHING`; });
  beforeAll(async () => { for (const [slug, provider] of [['fact-checker', 'codex']] as const) await s().begin(async (tx) => { await tx`SET LOCAL session_replication_role = replica`; await tx`INSERT INTO harness.agents (slug, name, team, description, provider, model, primary_account, fallback_accounts) VALUES (${slug}, ${slug}, 'foundation', 'test', ${provider}, 'test-model', 'none', '{}') ON CONFLICT (slug) DO NOTHING`; }); });
  afterAll(async () => {
    // Another suite on this database would find these goals among the day's work.
    await s()`DELETE FROM harness.jobs WHERE starts_with(kind, 'goal_')`; await s()`DELETE FROM harness.goal_boards`; await s()`DELETE FROM goal_choreographies WHERE slug LIKE 'moon-goal-%'`; await s()`DELETE FROM harness.goal_calls`;
    await s()`DELETE FROM hq.members WHERE slug IN ('t-moon-editor', 't-another-editor', 't-another', 't-moon-tato')`;
    await db.sql?.end();
  });
  beforeEach(async () => {
    await s()`DELETE FROM harness.jobs WHERE starts_with(kind, 'goal_')`; await s()`DELETE FROM harness.goal_boards`; await s()`DELETE FROM harness.content_marks WHERE game = 'guess-the-goal'`; await s()`DELETE FROM harness.events WHERE type = 'goal_boards'`;
    await s()`DELETE FROM goal_choreographies WHERE slug LIKE 'moon-goal-%'`; await s()`UPDATE goal_choreographies SET status = 'archived'`;
    // Another number each time: a server looks for a day's goals once.
    perDay += 1; store.down = false; store.copied = []; store.file = null; store.loose = 'c'.repeat(64); store.gone = ''; store.asked = []; store.meanwhile = null;
    await set('goals.on', true); await set('goals.per_day', perDay); await set('goals.auto', false); await set('goals.auto_per_day', 2);
    await s()`DELETE FROM harness.goal_calls`; await set('goals.calls_per_goal', 25); await set('goals.calls_per_day', 60); await s()`DELETE FROM harness.goal_clip_looks`; await set('goals.most_waiting', 12);
    agentWork.clearCache();
  });

  /** What somebody saw of this goal in that clip. */
  const looked = (id: string, clip: string, shows: string, cut = false) => s()`INSERT INTO harness.goal_clip_looks (goal_id, clip, shows, cut, looked_by) VALUES (${id}, ${clip}, ${shows}, ${cut}, 'test')`;
  const own = (letter: string) => CLIP.replace(/[0-9a-f]{64}/, letter.repeat(64));

  it('draws from the good clips first and from none without the live move', async () => {
    const [late1, unseen, replays, none, whole] = [await add({ mirrored_url: own('1') }), await add({ mirrored_url: own('2') }), await add({ mirrored_url: own('3') }), await add({ mirrored_url: own('4') }), await add({ mirrored_url: own('5') })];
    await looked(late1, own('1'), 'late'); await looked(replays, own('3'), 'replays'); await looked(none, own('4'), 'none'); await looked(whole, own('5'), 'whole');
    expect((await goalBoards.view()).stock).toMatchObject({ next: 3, noClip: 2 });
    const drawn: string[] = [];
    for (let i = 1; i <= 5; i += 1) { await goalBoards.takeDay(i, late()); drawn.push(...(await s()<J[]>`SELECT goal_id FROM harness.goal_boards WHERE goal_id <> ALL(${drawn})`).map((r) => r.goal_id)); }
    expect(drawn).toEqual([whole, unseen, late1]);
    // Marked in the same moment, so that nothing said of the clip later takes it off.
    expect([(await line(whole)).said.hand, (await line(late1)).said.hand]).toEqual([undefined, 'clip']);
    expect((await goalBoards.view()).stock).toMatchObject({ next: 0, noClip: 2 });
    // With another clip nobody has looked at, it is one like any other.
    await s()`UPDATE goal_choreographies SET mirrored_url = ${own('6')} WHERE id = ${none}`;
    expect((await goalBoards.view()).stock).toMatchObject({ next: 1, noClip: 1 });
  });

  it('keeps what a clip shows apart for two goals of one video', async () => {
    const [there, notThere] = [await add({ mirrored_url: own('1') }), await add({ mirrored_url: own('1') })];
    await looked(there, own('1'), 'whole'); await looked(notThere, own('1'), 'none');
    expect(await goalBoards.takeDay(perDay, late())).toBe(1);
    expect([(await line(there))?.state, await line(notThere)]).toEqual(['draw', undefined]);
  });

  it('counts a goal without a usable clip once', async () => {
    const [noFile, seenBad, given] = [await add({ mirrored_url: null }), await add({ mirrored_url: own('1') }), await add({ mirrored_url: own('2') })];
    await looked(seenBad, own('1'), 'replays');
    for (const [id, clip] of [[noFile, own('3')], [seenBad, own('1')], [given, own('4')]] as const) await s()`INSERT INTO harness.goal_boards (goal_id, clip, state) VALUES (${id}, ${clip}, 'no_clip')`;
    // The third has a new clip since: it is one to be drawn.
    expect((await goalBoards.view()).stock).toMatchObject({ next: 1, noClip: 2 });
  });

  it('stops at the number that may wait, as HQ sets it', async () => {
    for (let i = 1; i <= 3; i += 1) await add({ mirrored_url: own(String(i)) });
    await set('goals.most_waiting', 2);
    await set('goals.per_day', 10);
    expect((await goalBoards.runDue(late()))?.taken).toBe(2);
    expect((await goalBoards.runDue(late()))?.taken).toBe(0);
    // A higher number counts the same day.
    await set('goals.most_waiting', 3);
    expect((await goalBoards.runDue(late()))?.taken).toBe(1);
  });

  it('can be rolled back whole and brought again, but not under a clip we put together', async () => {
    const file = (at: string) => readFileSync(new URL(`../../supabase/${at}.sql`, import.meta.url), 'utf8').replace(/^(BEGIN|COMMIT);$/gm, '');
    const id = await add({ mirrored_url: own('1') });
    await looked(id, own('1'), 'whole', true);
    const back = 'rollbacks/20261229130000_harness_goal_clip_looks_rollback', there = async (tx: ReturnType<typeof postgres> | postgres.TransactionSql) => (await tx<J[]>`SELECT to_regclass('harness.goal_clip_looks') IS NOT NULL AS t, EXISTS (SELECT 1 FROM harness.policies WHERE key = 'goals.most_waiting') AS p`)[0];
    await expect(s().begin((tx) => tx.unsafe(file(back)))).rejects.toThrow('Take those back first');
    await s()`UPDATE goal_choreographies SET mirrored_url = ${own('2')} WHERE id = ${id}`;
    // What waits because of its clip or its beginning is a person's for the gate before, too.
    const [clip, begins, clean, silent, drawing] = [await add({ mirrored_url: own('3') }), await add({ mirrored_url: own('4') }), await add({ mirrored_url: own('5') }), await add({ mirrored_url: own('6') }), await add({ mirrored_url: own('7') })];
    await looked(clip, own('3'), 'late');
    for (const [goal, at, board] of [[clip, own('3'), MEASURED], [begins, own('4'), { ...MEASURED, begins: 'late', missing: 'a pass' }], [clean, own('5'), MEASURED], [silent, own('6'), { steps: [] }], [drawing, own('7'), MEASURED]] as const) await s()`INSERT INTO harness.goal_boards (goal_id, clip, state, board) VALUES (${goal}, ${at}, ${goal === drawing ? 'draw' : 'waiting'}, ${s().json(board as never)})`;
    await s().begin(async (tx) => {
      await tx.unsafe(file(back));
      for (const [goal, hand] of [[clip, 'clip'], [begins, 'clip'], [clean, undefined], [silent, 'clip'], [drawing, 'clip']] as const) expect((await tx<J[]>`SELECT said FROM harness.goal_boards WHERE goal_id = ${goal}`)[0]!.said.hand).toBe(hand);
      expect(await there(tx)).toEqual({ t: false, p: false });
      expect((await tx<J[]>`SELECT harness.goal_gate_version() AS v`)[0]!.v).toBe(2);
      await tx.unsafe(file('migrations/20261229130000_harness_goal_clip_looks'));
      // And what came after it: a clip we cut holds a goal only when it does not show the whole move.
      await tx.unsafe(file('migrations/20270104150000_goal_clip_whole_only'));
    });
    expect(await there(s())).toEqual({ t: true, p: true });
    expect((await s()<J[]>`SELECT harness.goal_gate_version() AS v`)[0]!.v).toBe(3);
  });

  it('does nothing while its switch is off', async () => {
    const id = await add();
    await set('goals.on', false);
    expect(await goalBoards.runDue(late())).toBeNull();
    expect(await line(id)).toBeUndefined();
  });

  it('takes a goal through its three steps to a person, who puts it in the game and can take it out again', async () => {
    const id = await add();
    expect(await through()).toEqual(['draw', 'check', 'facts']);
    const waiting = await line(id);
    expect(waiting).toMatchObject({ state: 'waiting', rounds: 1 });
    expect(await goalNow(id)).toMatchObject({ status: 'draft', steps: [...DRAWN.steps] });
    const [card] = (await goalBoards.view()).cards;
    expect(card).toMatchObject({ state: 'waiting', scorer: 'Vexo Lunardi', close: { drawn: 8, checked: 9 }, board: { start: 2, goal: 4.5 }, leftOut: [], sources: ['https://records.moonleague.org/cup'] });
    expect(await decide(waiting.id, { action: 'publish' }, 'Moon editor')).toEqual({ state: 'live' });
    expect(await goalNow(id)).toMatchObject({ status: 'published', steps: NEW_STEPS });
    await expect(decide(waiting.id, { action: 'refuse' }, 'Another')).rejects.toThrow('decided on this goal already');
    await undo(waiting.id);
    expect(await goalNow(id)).toMatchObject({ status: 'draft', steps: DRAWN.steps, fun_fact: invented().fun_fact });
    // It was in the game and somebody took it out: the line does not offer it again by itself.
    expect(await through(undefined, late(1))).toEqual([]);
  });

  it('gives a clip a name of its own before anybody looks at it, and that one goes to every step and to the players (review 8, B6)', async () => {
    const [released, loose] = [await add({ mirrored_url: RELEASED }), await add({ mirrored_url: LOOSE, status: 'published' })];
    const seen: string[] = [];
    await through((_step, input) => { if (input.clip) seen.push(input.clip); return undefined; });
    expect([...store.copied].sort()).toEqual([LOOSE, RELEASED].sort());
    for (const [id, bytes] of [[released, 'b'], [loose, 'c']] as const) {
      const [now, row] = [await goalNow(id), await line(id)];
      expect(row.clip).toMatch(new RegExp(`/goal-clips/moon-goal-\\d+-${bytes}{64}\\.mp4$`));
      // Players keep the clip they have until somebody says yes to the new drawing (third review, point 1).
      const old = id === released ? RELEASED : LOOSE;
      expect(now.mirrored_url).toBe(old);
      expect(row).toMatchObject({ state: 'waiting', said: { draw: { file: bytes.repeat(64) }, check: { file: bytes.repeat(64) } } });
      expect(seen.filter((c) => c === row.clip)).toHaveLength(2);
      expect(await decide(row.id, { action: 'publish' }, 'Moon editor')).toEqual({ state: 'live' });
      expect(hostedGoalClip((await goalNow(id)) as never).video_url).toBe(row.clip);
      await undo(row.id);
      expect((await goalNow(id)).mirrored_url).toBe(old);
    }
    expect(seen).toHaveLength(4);
    expect(await through(undefined, late(1))).toEqual([]);
  });

  it('leaves a goal that players see as it is when its new drawing is turned down (third review, point 1)', async () => {
    const id = await add({ mirrored_url: LOOSE, status: 'published' });
    const before = await goalNow(id);
    await through();
    await decide((await line(id)).id, { action: 'refuse', note: 'The wrong foot' }, 'Moon editor');
    expect(await goalNow(id)).toEqual(before);
    expect(await through(undefined, late(1))).toEqual([]);
  });

  it('says that the texts are not checked when the calls ran out before that, and goes on once the limit is higher (third review, point 3)', async () => {
    await set('goals.calls_per_goal', 2);
    const id = await add();
    expect(await through()).toEqual(['draw', 'check']);
    await goalBoards.runDue(late());
    const { id: row } = await line(id);
    expect(await line(id)).toMatchObject({ state: 'waiting', said: { spent: 2, stood: 'facts' } });
    const note = (await cardOf(row))!.notes.join(' ');
    expect(note).toContain('Its texts are not checked, so it cannot go in the game.'); expect(note).not.toContain('goals.calls_per_goal'); expect(note).not.toContain('as it is');
    for (const what of [{ action: 'publish' as const }, { action: 'again' as const, note: 'The other foot' }]) await expect(decide(row, what, 'Moon editor')).rejects.toThrow('2 calls of an AI went into it');
    await set('goals.calls_per_goal', 25);
    expect(await through()).toEqual(['facts']);
    expect(await decide(row, { action: 'publish' }, 'Moon editor')).toEqual({ state: 'live' });
  });

  it('tells a person what was to be put right when the calls ran out before the repair', async () => {
    const id = await add();
    await through();
    const { id: row } = await line(id);
    await set('goals.calls_per_goal', 3);
    await s()`UPDATE harness.goal_boards SET state = 'draw', said = said || '{"fixes": ["on which side of the goal the ball goes in"]}' WHERE id = ${row}`;
    await goalBoards.runDue(late());
    expect(await line(id)).toMatchObject({ state: 'waiting', said: { spent: 3, stood: 'draw' } });
    const note = (await cardOf(row))!.notes[0];
    expect(note).toContain('It was to be drawn again: on which side of the goal the ball goes in'); expect(note).not.toContain('as it is');
  });

  /** The next try for a clip that could not be copied, now. */
  const later = (id: string) => s()`UPDATE harness.goal_boards SET said = jsonb_set(said, '{no_copy,next}', to_jsonb((now() - interval '1 minute')::text)) WHERE goal_id = ${id} AND said -> 'no_copy' ->> 'next' <> 'infinity'`;
  const hoursTo = (r: J) => Math.round((Date.parse(r.said.no_copy.next) - Date.now()) / 3_600_000);

  it('asks nobody about a clip that cannot be copied, waits longer each time, and lets go after four (review 8, B6; fourth review, A3)', async () => {
    const id = await add({ mirrored_url: LOOSE });
    store.down = true;
    for (const [i, hours] of [1, 4, 12].entries()) {
      for (let again = 0; again < 3; again += 1) await goalBoards.runDue(late());
      const now = await line(id);
      expect(now).toMatchObject({ state: 'draw', job_id: null, said: { no_copy: { times: i + 1 } } }); expect(hoursTo(now)).toBe(hours);
      expect(await goalBoards.moveOn()).toBe(0);
      await later(id);
    }
    await goalBoards.runDue(late());
    expect(await line(id)).toMatchObject({ state: 'dropped', reason: expect.stringContaining('Could not copy the video, 4 times (The clip could not be copied)') });
    expect(await goalNow(id)).toMatchObject({ mirrored_url: LOOSE });
  });

  it('gives up on a clip that cannot be copied also when its drawing waits for a person, and says so (fourth review, A3)', async () => {
    const [id, other] = [await add(), await add()];
    await through();
    for (const one of [id, other]) { await s()`UPDATE goal_choreographies SET mirrored_url = ${RELEASED} WHERE id = ${one}`; await s()`UPDATE harness.goal_boards SET clip = ${RELEASED} WHERE goal_id = ${one}`; }
    const { id: row } = await line(id);
    store.down = true;
    for (const [i, hours] of [1, 4, 12].entries()) {
      for (let again = 0; again < 3; again += 1) await goalBoards.runDue(late());
      const now = await line(id);
      expect(now).toMatchObject({ state: 'waiting', said: { no_copy: { times: i + 1 } } }); expect(hoursTo(now)).toBe(hours);
      expect((await cardOf(row))!.notes[0]).toContain('tried again by itself');
      if (i === 0) { store.down = false; await later(other); await goalBoards.runDue(late()); expect((await line(other)).clip).toContain('b'.repeat(64)); expect((await line(other)).said).not.toHaveProperty('no_copy'); store.down = true; }
      await later(id);
    }
    await goalBoards.runDue(late());
    expect(await line(id)).toMatchObject({ state: 'waiting', said: { no_copy: { times: 4, next: 'infinity' } } });
    expect((await cardOf(row))!.notes[0]).toContain('Could not copy the video, 4 times');
    // It is over: also when the store is back, only a person begins again.
    store.down = false; store.copied = [];
    await goalBoards.runDue(late());
    expect(store.copied).toEqual([]);
    // Other words, a switch or a higher limit do not send it to an agent who cannot get it (fifth review, 1).
    const { title } = await goalNow(id);
    await s()`UPDATE goal_choreographies SET title = ${s().json({ ...title, en: 'Vexo Lunardi — Dust United vs Crater City, once more' })} WHERE id = ${id}`;
    for (const more of [{}, { held: 'check' }, { spent: 3, stood: 'facts' }]) {
      await s()`UPDATE harness.goal_boards SET said = said || ${s().json(more as never)} WHERE id = ${row}`;
      expect(await through(), JSON.stringify(more)).toEqual([]);
      expect(await line(id)).toMatchObject({ state: 'waiting', job_id: null });
      expect((await cardOf(row))!.notes[0]).toContain('Could not copy the video, 4 times');
    }
    await expect(decide(row, { action: 'publish' }, 'Moon editor')).rejects.toThrow('Send it back to be drawn again');
    // Turning it down is the other way out.
    await s()`UPDATE harness.goal_boards SET said = said - '{spent,stood,held}'::text[] WHERE id = ${row}`;
    expect(await decide(row, { action: 'refuse' }, 'Moon editor')).toEqual({ state: 'refused' });
    await decide(row, { action: 'again', note: 'The video is back' }, 'Moon editor');
    expect(await through()).toEqual(['draw', 'check', 'facts']);
    expect(await decide(row, { action: 'publish' }, 'Moon editor')).toEqual({ state: 'live' });
  });

  it('puts nothing in by hand whose clip players see without the whole goal (fourth review, A1)', async () => {
    const id = await add();
    await through();
    const { id: row } = await line(id);
    const cut = (from: number | null, to: number | null) => s()`UPDATE goal_choreographies SET clip_start_s = ${from}, clip_end_s = ${to} WHERE id = ${id}`;
    for (const [from, to] of [[10, 20], [3, 9], [0, 4]] as const) {
      await cut(from, to);
      const says = `Players see the video from ${from} s to ${to} s; the goal goes from 2.0 s to 4.5 s, so they would not see all of it`;
      await expect(decide(row, { action: 'publish' }, 'Moon editor')).rejects.toThrow(says);
      expect((await cardOf(row))!.notes).toContainEqual(expect.stringContaining(says));
      expect((await goalNow(id)).status).toBe('draft');
    }
    await cut(null, null);
    expect((await cardOf(row))!.notes).toContain('Players see the video from 0 s to its end; the goal goes from 2.0 s to 4.5 s.');
    await cut(2, 5);
    expect(await decide(row, { action: 'publish' }, 'Moon editor')).toEqual({ state: 'live' });
  });

  it('stops when another video lies at the address since it was drawn, and draws from that one when it is sent back (fourth review, A2)', async () => {
    const id = await add({ mirrored_url: LOOSE, status: 'published' });
    await through();
    const { id: row } = await line(id);
    const was = await goalNow(id);
    // The same video: the drawing goes along to be put right.
    await decide(row, { action: 'again', note: 'The other foot' }, 'Moon editor');
    const befores: unknown[] = [];
    const say: Say = (step, input) => { if (step === 'draw') befores.push(input.before); return undefined; };
    await through(say);
    expect(await line(id)).toMatchObject({ clip: expect.stringContaining('c'.repeat(64)) }); expect(befores).toMatchObject([{ measured: true }]);
    store.loose = 'd'.repeat(64);
    await expect(decide(row, { action: 'publish' }, 'Moon editor')).rejects.toThrow('another video at the address');
    expect(await goalNow(id)).toEqual(was);
    await decide(row, { action: 'again', note: 'From the new video' }, 'Moon editor');
    // The copy fails until it is let go, and somebody sends it back once more: which video it was drawn from is still known.
    store.down = true;
    for (let i = 0; i < 4; i += 1) { await goalBoards.runDue(late()); await later(id); }
    expect(await line(id)).toMatchObject({ state: 'dropped' });
    store.down = false;
    await decide(row, { action: 'again', note: 'From the new video' }, 'Moon editor');
    await through(say);
    expect(await line(id)).toMatchObject({ state: 'waiting', clip: expect.stringContaining('d'.repeat(64)), said: { from: LOOSE, draw: { file: 'd'.repeat(64) } } });
    expect(befores).toMatchObject([{ measured: true }, undefined]);
    expect((await cardOf(row))!.notes).toContainEqual(expect.stringContaining('Another video lies at the address'));
    expect(await decide(row, { action: 'publish' }, 'Moon editor')).toEqual({ state: 'live' });
    expect((await goalNow(id)).mirrored_url).toContain('d'.repeat(64));
  });

  it('shows the small things of whoever compared it beside the reason (fourth review)', async () => {
    const id = await add();
    await through((step) => (step === 'check' ? { why: 'It fits', notes: [{ row_s: 3, problem: 'The keeper stands a little deep', fix: '' }] } : undefined));
    const { notes } = (await cardOf((await line(id)).id))!;
    expect(notes.slice(-2)).toEqual(['It fits', 'A small thing, says whoever compared it: At 3 s: The keeper stands a little deep']);
  });

  it('puts in nothing by hand when nobody wrote down which file was looked at, and says what to do (review 8, B6)', async () => {
    const id = await add();
    await through();
    // As it stands from before: the clip has the name of nobody’s bytes.
    await s()`UPDATE goal_choreographies SET mirrored_url = ${LOOSE} WHERE id = ${id}`; await s()`UPDATE harness.goal_boards SET clip = ${LOOSE} WHERE goal_id = ${id}`;
    const { id: row } = await line(id);
    expect((await cardOf(row))!.notes[0]).toContain('not known which file of the clip');
    await expect(decide(row, { action: 'publish' }, 'Moon editor')).rejects.toThrow('It is not known which file of the clip was looked at, so it cannot go in the game. Send it back to be drawn again');
    await goalBoards.runDue(late());
    expect(await line(id)).toMatchObject({ state: 'waiting', clip: LOOSE });
    await decide(row, { action: 'again', note: 'With a clip that has a name' }, 'Moon editor');
    expect(await through()).toEqual(['draw', 'check', 'facts']);
    expect(await decide(row, { action: 'publish' }, 'Moon editor')).toEqual({ state: 'live' });
    // One that was on its way under such a name is drawn afresh.
    const other = await add();
    await goalBoards.runDue(late(1)); await work(); await goalBoards.settle();
    await s()`UPDATE goal_choreographies SET mirrored_url = ${LOOSE} WHERE id = ${other}`; await s()`UPDATE harness.goal_boards SET clip = ${LOOSE} WHERE goal_id = ${other}`;
    expect((await line(other)).state).toBe('check');
    expect(await through(undefined, late(1))).toEqual(['draw', 'check', 'facts']);
  });

  it('goes on to its next step between two rounds, but no new goal is taken then', async () => {
    const id = await add();
    expect(await goalBoards.moveOn()).toBe(0);
    await goalBoards.runDue(late());
    const later = await add();
    for (const step of ['draw', 'check', 'facts']) { expect(await work()).toEqual([step]); await goalBoards.moveOn(); }
    expect((await line(id)).state).toBe('waiting');
    expect(await line(later)).toBeUndefined();
    await decide((await line(id)).id, { action: 'again', note: 'The keeper dives the other way' }, 'Moon editor');
    await set('goals.on', false);
    expect(await goalBoards.moveOn()).toBe(0);
    await set('goals.on', true);
    expect(await goalBoards.moveOn()).toBe(1);
    expect(await work()).toEqual(['draw']);
  });

  it('is drawn again with the note of the one who looked at it', async () => {
    const id = await add();
    await through();
    const { id: row } = await line(id);
    await expect(decide(row, { action: 'again' }, 'Moon editor')).rejects.toThrow('Say what is not right');
    await decide(row, { action: 'again', note: 'The keeper dives the other way' }, 'Moon editor');
    let asked: J | undefined;
    expect(await through((step, input) => { if (step === 'draw') asked = input; return undefined; })).toEqual(['draw', 'check', 'facts']);
    expect(asked).toMatchObject({ before: { measured: true }, fixes: ['Moon editor looked at it next to the clip: The keeper dives the other way'], clip: CLIP });
    expect((await line(id)).state).toBe('waiting');
  });

  it('leaves out a line nobody could prove, and puts it back with the old board', async () => {
    const id = await add();
    await through((step, input) => step === 'facts' ? { items: [{ claims: input.items[0].claims.map((_: unknown, i: number) => ({ c: i + 1, verdict: i === 1 ? 'unsure' : 'true', is: '', url: 'https://records.moonleague.org/cup', seen: true })) }] } : undefined);
    const { id: row } = await line(id);
    await decide(row, { action: 'publish' }, 'Moon editor');
    expect((await goalNow(id)).fun_fact).toBeNull();
    expect((await goalNow(id)).bonus).not.toBeNull();
    await undo(row);
    expect((await goalNow(id)).fun_fact).toEqual(invented().fun_fact);
  });

  it('takes only goals with a clip and all languages, new ones before those in the game, and not too many', async () => {
    const live = await add({ status: 'published' });
    const drafts = [await add(), await add({ source: 'seed' } as never), await add(), await add(), await add()];
    const noClip = await add({ mirrored_url: null }); const noWords = await add({ fun_fact: { en: 'Only in English, sadly.' } }); const bad = await add();
    await callBad(bad);
    await set('goals.per_day', 3);
    await goalBoards.runDue(late());
    const taken = (await s()<J[]>`SELECT goal_id FROM harness.goal_boards`).map((r) => r.goal_id);
    expect(taken).toHaveLength(3);
    expect(taken).toContain(drafts[1]);
    for (const id of [live, noClip, noWords, bad]) expect(taken).not.toContain(id);
    expect((await goalBoards.view()).stock).toMatchObject({ live: 1, next: 3, notReady: 1, noClip: 1 });
  });

  it('tries a clip that does not show the goal only once, and another clip again', async () => {
    const id = await add();
    await through((step) => (step === 'draw' ? { no_footage: 'Only the celebration' } : undefined));
    expect(await line(id)).toMatchObject({ state: 'no_clip', reason: 'Only the celebration' });
    expect(await through(undefined, late(1))).toEqual([]);
    let asked: J | undefined;
    await decide((await line(id)).id, { action: 'again', note: 'The goal is there, after 12 seconds' }, 'Moon editor');
    await through((step, input) => { if (step === 'draw') asked = input; return step === 'draw' ? { no_footage: 'Still only the celebration' } : undefined; });
    expect(asked).toMatchObject({ fixes: ['Moon editor looked at it next to the clip: The goal is there, after 12 seconds'] });
    expect(asked).not.toHaveProperty('before');
    await s()`UPDATE goal_choreographies SET mirrored_url = ${clipAt('better')} WHERE id = ${id}`;
    expect(await through(undefined, late(2))).toEqual(['draw', 'check', 'facts']);
  });

  it('asks again when a job brings nothing, and lets go after three', async () => {
    const id = await add();
    expect(await through(() => null)).toEqual(['draw', 'draw', 'draw']);
    expect(await line(id)).toMatchObject({ state: 'dropped', said: { silent: true } });
  });

  it('does not put a goal in the game that changed under it', async () => {
    const id = await add();
    await through();
    const { id: row } = await line(id);
    await s()`UPDATE goal_choreographies SET mirrored_url = ${clipAt('other')} WHERE id = ${id}`;
    await expect(decide(row, { action: 'publish' }, 'Moon editor')).rejects.toThrow('another clip');
    await s()`UPDATE goal_choreographies SET mirrored_url = ${CLIP}, title = '{"en": "Only English"}' WHERE id = ${id}`;
    await expect(decide(row, { action: 'publish' }, 'Moon editor')).rejects.toThrow('Its texts are missing in');
    expect((await goalNow(id)).status).toBe('draft');
  });

  it('takes one out that somebody calls bad after it went in, as it was before', async () => {
    const id = await add();
    await through();
    const { id: row } = await line(id);
    await decide(row, { action: 'publish' }, 'Moon editor');
    expect(await goalBoards.tidy()).toBe(0);
    await callBad(id);
    expect(await goalBoards.tidy()).toBe(1);
    expect(await goalNow(id)).toMatchObject({ status: 'draft', steps: [...DRAWN.steps] });
    expect(await line(id)).toMatchObject({ state: 'undone', decided_by: 'Moon editor called it bad' });
  });

  it('does not bring the old board back to players when a goal that was in the game before is taken out', async () => {
    const id = await add({ status: 'published' });
    await through();
    const { id: row } = await line(id);
    await decide(row, { action: 'publish' }, 'Moon editor');
    await s()`UPDATE goal_choreographies SET fun_fact = jsonb_set(fun_fact, '{ka}', '"put right by hand"') WHERE id = ${id}`;
    await undo(row);
    expect(await goalNow(id)).toMatchObject({ status: 'draft', steps: [...DRAWN.steps], fun_fact: { ka: 'put right by hand', en: 'He played the match with a broken helmet.' } });
  });

  it('takes a decision only on the drawing the person looked at', async () => {
    const id = await add();
    await through();
    const { id: row, updated_at: seen } = await line(id);
    await decide(row, { action: 'again', note: 'The keeper dives the other way' }, 'Another editor');
    await through();
    await expect(decide(row, { action: 'publish', at: seen.toISOString() }, 'Moon editor')).rejects.toThrow('Look at it once more');
    expect((await goalNow(id)).status).toBe('draft');
    expect(await decide(row, { action: 'publish' }, 'Moon editor')).toEqual({ state: 'live' });
  });

  it('takes one out only for somebody who sees the drawing that is in the game', async () => {
    const id = await add();
    await through();
    const { id: row } = await line(id);
    await decide(row, { action: 'publish' }, 'Moon editor');
    const seen = (await line(id)).updated_at.toISOString();
    await undo(row);
    await decide(row, { action: 'again', note: 'The keeper dives the other way' }, 'Another editor');
    await through();
    await decide(row, { action: 'publish' }, 'Another editor');
    await expect(undo(row, seen)).rejects.toThrow('Look at it once more');
    expect((await goalNow(id)).status).toBe('published');
  });

  it('checks the words again when they change after the check, and never puts unchecked ones in the game', async () => {
    const id = await add();
    await through();
    const { id: row } = await line(id);
    const words = (en: string) => s()`UPDATE goal_choreographies SET fun_fact = fun_fact || ${s().json({ en })} WHERE id = ${id}`;
    await words('The ball is still on the moon.');
    await expect(decide(row, { action: 'publish' }, 'Moon editor')).rejects.toThrow('checks them once more');
    expect((await goalNow(id)).status).toBe('draft');
    expect(await goalBoards.moveOn()).toBe(1);
    expect(await line(id)).toMatchObject({ state: 'facts', lost: 0 });
    // They change while the checker reads them: its answer is about the old ones.
    await words('The ball came back from the moon.');
    expect(await work()).toEqual(['facts']);
    expect(await goalBoards.moveOn()).toBe(1);
    const [job] = await s()<J[]>`SELECT input FROM harness.jobs WHERE kind = 'goal_facts' AND status = 'queued'`;
    expect(JSON.stringify(job!.input)).toContain('came back from the moon');
    await work();
    await goalBoards.moveOn();
    expect((await line(id)).state).toBe('waiting');
    expect(await decide(row, { action: 'publish' }, 'Moon editor')).toEqual({ state: 'live' });
  });

  it('does not put in one that somebody called bad while it waited', async () => {
    const id = await add();
    await through();
    const { id: row } = await line(id);
    await callBad(id);
    await expect(decide(row, { action: 'publish' }, 'Another editor')).rejects.toThrow('Moon editor called this goal bad');
    await s()`UPDATE harness.content_marks SET settled_at = now() WHERE item_id = ${id}`;
    expect(await decide(row, { action: 'publish' }, 'Another editor')).toEqual({ state: 'live' });
  });

  it('comes back into the game after somebody called it bad, once it is drawn again', async () => {
    const id = await add();
    await through();
    const { id: row } = await line(id);
    await decide(row, { action: 'publish' }, 'Moon editor');
    await callBad(id);
    await goalBoards.tidy();
    expect((await goalNow(id)).status).toBe('draft');
    await decide(row, { action: 'again', note: 'The keeper dives the other way' }, 'Another editor');
    await through();
    expect(await decide(row, { action: 'publish' }, 'Another editor')).toEqual({ state: 'live' });
    expect(await goalBoards.tidy()).toBe(0);
  });

  it('does not take a goal out for a mark that somebody saw on an older server (third review, point 2)', async () => {
    const id = await add();
    await through();
    const { id: row, clip } = await line(id);
    await decide(row, { action: 'publish' }, 'Moon editor');
    await callBad(id); await goalBoards.tidy();
    expect((await goalNow(id)).status).toBe('draft');
    // The server before this one draws it again and puts it in: it knows nothing of the marks that were seen.
    await s()`UPDATE harness.goal_boards SET state = 'draw', clip = ${clip}, said = said - '{person,silent,ended,twice,gate,read}'::text[], rounds = 0, job_id = NULL, answer = NULL, decided_by = 'Moon editor', decided_at = now(), updated_at = now() WHERE id = ${row}`;
    await through();
    await s()`UPDATE goal_choreographies SET status = 'published' WHERE id = ${id}`;
    await s()`UPDATE harness.goal_boards SET state = 'live', said = said || '{"gate_version": 3}', before = '{"status": "draft"}', decided_by = 'Moon editor', decided_at = now(), updated_at = now() WHERE id = ${row}`;
    expect(await goalBoards.tidy()).toBe(0);
    expect((await goalNow(id)).status).toBe('published');
    // A new mark still does.
    await s()`UPDATE harness.content_marks SET marked_at = now() WHERE item_id = ${id}`;
    expect(await goalBoards.tidy()).toBe(1);
  });

  it('forgets why it was turned down when it is drawn again', async () => {
    const id = await add();
    await through();
    const { id: row } = await line(id);
    await decide(row, { action: 'refuse', note: 'The wrong foot' }, 'Moon editor');
    expect((await line(id)).said).toMatchObject({ person: true });
    await decide(row, { action: 'again', note: 'Draw the left foot' }, 'Moon editor');
    const { said } = await line(id);
    expect(said).not.toHaveProperty('person'); expect(said).not.toHaveProperty('ended');
  });

  it('gives a lost job again only at the half-hour round, so a short outage does not use up the tries', async () => {
    const id = await add();
    await goalBoards.runDue(late());
    await work(() => null);
    for (let i = 0; i < 4; i += 1) expect(await goalBoards.moveOn()).toBe(0);
    expect(await line(id)).toMatchObject({ state: 'draw', lost: 1 });
    await goalBoards.runDue(late());
    expect(await work()).toEqual(['draw']);
    expect(await goalBoards.moveOn()).toBe(1);
  });

  it('does not take a goal whose own details the game refuses', async () => {
    const id = await add();
    await s()`UPDATE goal_choreographies SET options = options || jsonb_build_array(options -> 0) WHERE id = ${id}`;
    expect(await through()).toEqual([]);
    expect((await goalBoards.view()).stock).toMatchObject({ next: 0, notReady: 1 });
  });

  it('knows when a person took one out some other way', async () => {
    const id = await add();
    await through();
    await decide((await line(id)).id, { action: 'publish' }, 'Moon editor');
    await s()`UPDATE goal_choreographies SET status = 'archived' WHERE id = ${id}`;
    await goalBoards.tidy();
    expect(await line(id)).toMatchObject({ state: 'undone', decided_by: 'by hand' });
  });

  it('leaves a person’s own changes alone when it takes one out', async () => {
    const id = await add();
    await through();
    const { id: row } = await line(id);
    await decide(row, { action: 'publish' }, 'Moon editor');
    await s()`UPDATE goal_choreographies SET steps = ${s().json(DRAWN.steps.map((x) => ({ ...x, duration: 2 })) as never)} WHERE id = ${id}`;
    await undo(row);
    expect(await goalNow(id)).toMatchObject({ status: 'draft', steps: DRAWN.steps.map((x) => ({ ...x, duration: 2 })) });
  });

  describe('with its gate on', () => {
    const measured = (step: string) => (step === 'draw' ? { board: MEASURED, game: DRAWN } : undefined);
    const knows = async (id: string, facts: J[] = [KNOWN]) => {
      const { scorer, match_label, year } = await goalNow(id);
      const mine = facts.map((f) => ({ ...f, asked: { scorer, match_label, year } }));
      await s()`INSERT INTO harness.goal_facts (goal_id, facts) VALUES (${id}, ${s().json(mine as never)}) ON CONFLICT (goal_id) DO UPDATE SET facts = excluded.facts`;
      return mine;
    };
    const live = async () => (await s()<J[]>`SELECT 1 FROM goal_choreographies WHERE slug LIKE 'moon-goal-%' AND status = 'published'`).length;
    beforeEach(() => set('goals.auto', true));

    it('puts a goal in the game that a second reader sees the same way, and a person can take it out for good', async () => {
      const id = await add(); await knows(id);
      expect(await through(measured)).toEqual(['draw', 'check', 'facts', 'read', 'look']);
      const row = await line(id);
      expect(row).toMatchObject({ state: 'live', decided_by: 'Goal gate', said: { gate: { ok: true } } });
      expect(await goalNow(id)).toMatchObject({ status: 'published', steps: [...DRAWN.steps] });
      const [card] = (await goalBoards.view()).cards;
      expect(card).toMatchObject({ state: 'live', by: 'Goal gate', clip: CLIP, board: { start: 2 }, notes: [expect.stringContaining('number 41 shoots'), expect.stringContaining('from 0 s to its end'), 'The same'] });
      await undo(row.id);
      expect((await goalNow(id)).status).toBe('draft');
      expect(await through(measured, late(1))).toEqual([]);
      // Sent back by a person: it is theirs, and costs nothing of the gate.
      await decide(row.id, { action: 'again', note: 'The keeper dives the other way' }, 'Moon editor');
      expect(await through(measured, late(2))).toEqual(['draw', 'check', 'facts']);
      expect(await line(id)).toMatchObject({ state: 'waiting', said: { hand: true } });
      expect(await decide(row.id, { action: 'publish' }, 'Moon editor')).toEqual({ state: 'live' });
    });

    it('lets in a clip we put together like any other when it shows the whole move, and ends one that begins late as waiting for another clip, whenever that was said and under whatever name the clip goes', async () => {
      // All of them are the same good drawing with the same proof.
      const [control, cut, begun, loose, later] = [await add(), await add({ mirrored_url: own('1') }), await add({ mirrored_url: own('2') }), await add({ mirrored_url: LOOSE }), await add({ mirrored_url: own('4') })];
      const theirs = [cut, begun, loose, later];
      for (const id of [control, ...theirs]) await knows(id);
      await set('goals.auto_per_day', 5); await set('goals.per_day', 9);
      await looked(control, CLIP, 'whole'); await looked(cut, own('1'), 'whole', true); await looked(begun, own('2'), 'late'); await looked(loose, LOOSE, 'late');
      const asked: string[] = [];
      const steps = await through((step, input) => {
        if (step === 'read' || step === 'look') asked.push(input.clip as string);
        return measured(step, input);
      });
      expect(steps).toContain('look');
      expect((await line(control)).state).toBe('live');
      // Nobody had looked at this clip: it went in as on main.
      expect((await line(later)).state).toBe('live');
      // Cut by us, but the whole move: the second maker read it, the gate let it in.
      expect((await line(cut)).state).toBe('live');
      expect(asked).toContain((await line(cut)).clip);
      for (const id of [begun, loose]) {
        const row = await line(id);
        expect(row).toMatchObject({ state: 'no_clip', said: { ended: 'late', another_clip: true } });
        expect(row.reason).toMatch(/^Needs another clip from the start of the move: /);
        expect((await goalNow(id)).status).toBe('draft');
        expect(asked).not.toContain(row.clip);
      }
      expect((await goalBoards.view()).anotherClip.map((a) => a.id).sort()).toEqual([(await line(begun)).id, (await line(loose)).id].sort());
    });

    it('lets a goal go the normal way when a Claude, not a person, had taken it in hand; what a person decided holds; its jobs go on GPT\'s quiet share', async () => {
      const [claudes, persons] = [await add({ mirrored_url: own('1') }), await add({ mirrored_url: own('2') })];
      for (const id of [claudes, persons]) await knows(id);
      await set('goals.auto_per_day', 0); await through(measured);
      await s()`UPDATE harness.goal_boards SET said = said || '{"hand": true}', decided_by = 'Claude (looked at it beside its clip)' WHERE goal_id = ${claudes}`;
      await s()`UPDATE harness.goal_boards SET said = said || '{"hand": true}', decided_by = 'Moon editor' WHERE goal_id = ${persons}`;
      expect(await goalBoards.release()).toEqual({ ended: 0, freed: 1 });
      expect((await line(claudes)).said).toMatchObject({ hand_was: true, quiet: true });
      expect((await line(claudes)).decided_by).toBe('Claude (looked at it beside its clip)');
      expect((await line(persons)).said).toMatchObject({ hand: true });
      // A board that goes the quiet way asks its agents so.
      const fresh = await add({ mirrored_url: own('3') }); await knows(fresh);
      await goalBoards.takeDay(99, late(), true);
      await s()`UPDATE harness.goal_boards SET said = said || '{"quiet": true}' WHERE goal_id = ${fresh}`;
      await goalBoards.give();
      const [job] = await s()<J[]>`SELECT j.input FROM harness.jobs j WHERE j.input ->> 'board' = ${(await line(fresh)).id} ORDER BY j.created_at DESC LIMIT 1`;
      expect(job?.input).toMatchObject({ quiet: true });
    });

    it('holds what a person took out or took back, whatever held the goal before; a late clip gets a reason; "again" is no longer quiet (Neon 3)', async () => {
      const [byHand, calledBad, tookBack, bare] = [await add({ mirrored_url: own('1') }), await add({ mirrored_url: own('2') }), await add({ mirrored_url: own('3') }), await add({ mirrored_url: own('4') })];
      for (const id of [byHand, calledBad, tookBack, bare]) await knows(id);
      await set('goals.auto_per_day', 0); await through(measured);
      await s()`UPDATE harness.goal_boards SET said = said || '{"hand": "clip"}', decided_by = 'Claude (looked at it beside its clip)' WHERE goal_id = ANY(${[byHand, calledBad, tookBack]}::uuid[])`;
      // An earlier board of each that was taken out, under the words the code writes for it: not a member's name.
      for (const [id, by] of [[byHand, 'by hand'], [calledBad, 'Moon Star called it bad']] as const) await s()`
        INSERT INTO harness.goal_boards SELECT (jsonb_populate_record(NULL::harness.goal_boards, to_jsonb(b) || jsonb_build_object('id', gen_random_uuid(), 'state', 'undone', 'decided_by', ${by}::text, 'job_id', NULL, 'created_at', b.created_at - interval '1 day'))).*
          FROM harness.goal_boards b WHERE b.goal_id = ${id}`;
      await looked(calledBad, own('2'), 'late');
      // A person put one in and took the word back: it waits again with what held it, and in the person's hand.
      const row = await line(tookBack);
      const [{ was }] = await s()<J[]>`SELECT to_jsonb(b)::text AS was FROM harness.goal_boards b WHERE b.id = ${row.id}`;
      await decide(row.id, { action: 'publish' }, 'Moon editor');
      expect((await line(tookBack)).state).toBe('live');
      await s().begin((tx) => goalBoards.putBackIn(tx as never, row.id, was, 'Moon Tato'));
      expect(await line(tookBack)).toMatchObject({ state: 'waiting', said: { hand: 'clip', hand_by: 'Moon Tato' } });
      // A look that gave no reason: the board still says what it needs.
      await looked(bare, own('4'), 'late');
      expect(await goalBoards.release()).toEqual({ ended: 1, freed: 0 });
      for (const id of [byHand, calledBad, tookBack]) expect(await line(id)).toMatchObject({ state: 'waiting', said: { hand: 'clip' } });
      const ended = await line(bare);
      expect(ended).toMatchObject({ state: 'no_clip', reason: 'Needs another clip from the start of the move: the clip does not show the move from its start' });
      await s()`UPDATE harness.goal_boards SET said = said || '{"quiet": true}' WHERE id = ${ended.id}`;
      await decide(ended.id, { action: 'again', note: 'Here is a clip from the start' }, 'Moon editor');
      expect((await line(bare)).said.quiet).toBeUndefined();
    });

    it('takes a goal back to a person when its clip is looked at while the gate has it', async () => {
      const before = await add({ mirrored_url: own('1') }); await knows(before);
      await set('goals.auto_per_day', 0);
      await through(measured);
      // All proofs hold; it only waits for a number above 0.
      expect(await line(before)).toMatchObject({ state: 'waiting', said: { gate: { ok: true } } });
      await looked(before, own('1'), 'late');
      await set('goals.auto_per_day', 5);
      // The gate alone, and then a whole round.
      expect(await goalBoards.letIn(() => late())).toBe(0);
      await through(measured);
      // Its clip begins late: it waits for another clip, and the same one never takes it again.
      expect(await line(before)).toMatchObject({ state: 'no_clip', said: { another_clip: true } });
      expect((await goalNow(before)).status).toBe('draft');

      const reading = await add({ mirrored_url: own('2') }); await knows(reading);
      await through(async (step, input) => { if (step === 'read') await looked(reading, own('2'), 'late'); return measured(step, input); }, late(1));
      expect(await line(reading)).toMatchObject({ state: 'no_clip', said: { another_clip: true } });
      // Given a whole clip, it is a goal like any other.
      await s()`UPDATE goal_choreographies SET mirrored_url = ${own('3')} WHERE id = ${reading}`;
      await through(measured, late(2));
      expect((await line(reading)).state).toBe('live');
    });

    it('stops what only the gate wanted when a clip turns out to be for a person: a reader in the queue, a repair, with the switch on or off', async () => {
      const [read, repair] = [await add({ mirrored_url: own('1') }), await add({ mirrored_url: own('2') })];
      for (const id of [read, repair]) await knows(id);
      const job = async (id: string) => (await s()<J[]>`SELECT j.* FROM harness.jobs j WHERE j.input ->> 'board' = ${(await line(id)).id} ORDER BY j.created_at DESC LIMIT 1`)[0]!;
      const until = async (id: string, state: string, say: Say) => { for (let i = 0; i < 12; i += 1) { await goalBoards.runDue(late()); if ((await line(id)).state === state && (await job(id)).status === 'queued' && (state !== 'draw' || (await line(id)).said.gate_work)) return; await work(say); } throw new Error(`never came to ${state}`); };
      await s()`UPDATE goal_choreographies SET status = 'archived' WHERE id = ${repair}`;
      await until(read, 'read', measured);
      await looked(read, own('1'), 'late');
      await goalBoards.give();
      expect((await job(read)).status).toBe('cancelled');
      expect(await line(read)).toMatchObject({ state: 'waiting', job_id: null, said: { hand: 'clip' } });
      expect(await work(measured)).toEqual([]);

      await s()`UPDATE goal_choreographies SET status = 'draft' WHERE id = ${repair}`; await goalBoards.takeDay(99, late(), true);
      await until(repair, 'draw', (step, input) => (step === 'read' ? { goal_s: 7.3 } : measured(step, input)));
      // (A clip we cut that shows the whole move no longer holds a goal: one that begins late does.)
      await looked(repair, own('2'), 'late');
      await set('goals.auto', false);
      await goalBoards.give();
      expect((await job(repair)).status).toBe('cancelled');
      const row = await line(repair);
      expect(row).toMatchObject({ state: 'waiting', said: { hand: 'clip', held: 'draw' } });
      expect(row.said).not.toHaveProperty('gate_work');
      expect(row.said).not.toHaveProperty('stood');
      expect((await cardOf(row.id))?.notes.join()).toContain('Its repair stopped because a person decides on this goal');
      await set('goals.auto', true);
      expect(await through(measured, late())).toEqual([]);
      // Sent back by a person it is still one that only a person decides on: it takes a place among those that wait.
      await decide(row.id, { action: 'again', note: 'The other foot' }, 'Moon editor');
      await through(measured, late());
      expect(await line(repair)).toMatchObject({ state: 'waiting', said: { hand: true } });
      const more = await add({ mirrored_url: own('3') });
      // (The reader's goal, late, waits for another clip: it holds no place.)
      expect(await goalBoards.takeDay(98, late(), true, 1)).toBe(0);
      expect(await goalBoards.takeDay(98, late(), true, 2)).toBe(1);
      expect((await line(more)).state).toBe('draw');
    });

    it('ends what an agent is doing for the gate, and starts no repair again that had used up its calls', async () => {
      const [reading, spent] = [await add({ mirrored_url: own('1') }), await add({ mirrored_url: own('2'), status: 'archived' })];
      for (const id of [reading, spent]) await knows(id);
      // Said while the reader is at it, and taken back before anybody took in his answer: nothing holds it any more, it goes on the normal way.
      await through(async (step, input) => {
        if (step === 'read') { await looked(reading, own('1'), 'late'); await s()`SELECT harness.goal_boards_to_person()`; await s()`DELETE FROM harness.goal_clip_looks`; return null; }
        return measured(step, input);
      });
      expect(await line(reading)).toMatchObject({ state: 'waiting', said: { hand_was: 'clip', quiet: true } });
      expect((await line(reading)).said).not.toHaveProperty('hand');
      expect((await goalNow(reading)).status).toBe('draft');

      await s()`UPDATE goal_choreographies SET status = 'draft' WHERE id = ${spent}`; await goalBoards.takeDay(97, late(), true);
      let calls = 0;
      await through((step, input) => { if (step === 'read') { calls = 1; return { goal_s: 7.3 }; } return measured(step, input); }, late());
      expect(calls).toBe(1);
      const row = await line(spent);
      await s()`UPDATE harness.goal_boards SET state = 'waiting', job_id = NULL, said = (said - 'gate'::text) || '{"gate_work": true, "stood": "draw", "spent": 1, "repairs": 1, "hand": "clip"}' WHERE id = ${row.id}`;
      const control = async () => { await goalBoards.give(); return (await line(spent)).state; };
      // The danger: with nothing but the mark it would go on where it stood, as work a person asked for.
      expect(await control()).toBe('draw');
      await s()`UPDATE harness.goal_boards SET state = 'waiting', job_id = NULL, said = (said - 'hand'::text) || '{"gate_work": true, "stood": "draw", "spent": 1}' WHERE id = ${row.id}`; await s()`DELETE FROM harness.jobs WHERE starts_with(kind, 'goal_')`;
      await looked(spent, own('2'), 'late');
      for (const auto of [false, true]) { await set('goals.auto', auto); expect(await control(), String(auto)).toBe('waiting'); }
      expect(await s()`SELECT 1 FROM harness.jobs WHERE kind = 'goal_draw'`).toHaveLength(0);
    });

    it('never lets in by itself a board that begins late or says nothing of it, and counts what only a person may decide', async () => {
      const [says, silent] = [await add({ mirrored_url: own('1') }), await add({ mirrored_url: own('2') })];
      for (const id of [says, silent]) await knows(id);
      await set('goals.auto_per_day', 5);
      await through((step, input) => {
        const as = measured(step, input);
        return step === 'draw' ? { ...as, board: { ...MEASURED, ...(input.clip === own('1') ? { begins: 'late', missing: 'the first dribble' } : { begins: undefined, missing: undefined }) } } : as;
      });
      const [a, b] = [await line(says), await line(silent)];
      // The one that begins late waits for another clip, with the gate's reason; the silent one waits for a person.
      expect([a.state, b.state]).toEqual(['no_clip', 'waiting']);
      expect(a.reason).toBe('Needs another clip from the start of the move: The board begins after the move did. Not drawn: the first dribble');
      expect(a.said.gate.reasons.join()).toContain('Not drawn: the first dribble');
      expect(b.said.gate.reasons.join()).toContain('not said clearly');
      // One the gate has seen holds up nobody, and a clip we cut that shows the whole move is a goal like any other.
      const [third, fourth] = [await add({ mirrored_url: own('3') }), await add({ mirrored_url: own('4') })];
      for (const id of [third, fourth]) await knows(id);
      await looked(third, own('3'), 'whole', true);
      await set('goals.most_waiting', 1);
      await through(measured, late(1));
      expect((await line(third)).state).toBe('live');
      await set('goals.most_waiting', 2);
      await goalBoards.runDue(late(1));
      expect((await line(fourth)).state).toBe('draw');
    });

    it('puts in the title and the answers it wrote itself, and nothing of those the goal had (review 8, B2 to B4)', async () => {
      const id = await add({ options: (invented().options as J[]).map((o) => (o.is_correct ? { ...o, text: { ...o.text, es: `${o.text.es}, tres a cero` } } : o)) }); await knows(id);
      const was = await goalNow(id);
      await through(measured);
      const now = await goalNow(id);
      expect(now.status).toBe('published');
      expect(now.title).toMatchObject({ en: 'Vexo Lunardi — Dust United vs Crater City, 2041', es: 'Vexo Lunardi — Dust United vs Crater City, 2041', de: 'Vexo Lunardi — Dust United – Crater City, 2041' });
      expect(now.title.ka).toMatch(/^[ა-ჿ ]+ — [ა-ჿ ]+ – [ა-ჿ ]+, 2041$/);
      expect(now.options.filter((o: J) => o.is_correct).map((o: J) => o.text)).toEqual([now.title]);
      expect(now.options.map((o: J) => o.text.en)).toEqual(['Vexo Lunardi — Dust United vs Crater City, 2041', 'Oro Crater — Dust United vs Tide Rovers, 2039', 'Milo Vantor — Tide Rovers vs Dust United, 2040', 'Vexo Lunardi — Moon Town vs Crater City, 2038']);
      await undo((await line(id)).id);
      expect(await goalNow(id)).toMatchObject({ status: 'draft', title: was.title, options: was.options });
      // What a person wrote since stays.
      const other = await add(); await knows(other);
      await through(measured, late(1));
      await s()`UPDATE goal_choreographies SET title = title || '{"ka": "put right by hand"}' WHERE id = ${other}`;
      await undo((await line(other)).id);
      expect((await goalNow(other)).title).toMatchObject({ ka: 'put right by hand', de: 'Vexo Lunardi — Dust United – Crater City, 2041' });
    });

    it('waits for a person when a name is missing for its answers', async () => {
      const id = await add(); await knows(id, [{ ...KNOWN, names: { ...KNOWN.names, away: { ...KNOWN.names.away, ka: [] } } }]);
      await through(measured);
      expect(await line(id)).toMatchObject({ state: 'waiting', said: { gate: { ok: false, reasons: ['We have no name to write for Crater City in “ka”'] } } });
    });

    it('is not held up by a goal whose clip is gone (review 8)', async () => {
      const [first, second] = [await add({ mirrored_url: clipAt('gone') }), await add()];
      for (const id of [first, second]) await knows(id);
      store.gone = 'gone'; await set('goals.auto_per_day', 0); await through(measured); await set('goals.auto_per_day', 1);
      // It is the first one in the queue.
      await s()`UPDATE harness.goal_boards SET created_at = created_at - interval '1 hour' WHERE goal_id = ${first}`;
      await through(measured);
      expect(await line(first)).toMatchObject({ state: 'waiting', said: { gate: { ok: false, reasons: [expect.stringContaining('could not be read where the game plays it')] } } });
      expect(await line(second)).toMatchObject({ state: 'live' });
      expect(await live()).toBe(1);
    });

    it('never puts in a goal whose yes an editor took back: it is for the team by hand', async () => {
      const TATO = { id: '7a7a7a7a-7777-4777-8777-77777777ed01', name: 'Moon Tato', isAdmin: false };
      await s()`DELETE FROM harness.editor_decisions`;
      const [taken, other] = [await add(), await add()];
      for (const id of [taken, other]) await knows(id);
      await set('goals.auto_per_day', 0); await through(measured);
      const card = (await editorPages.goals(TATO)).goals.find((c) => c.goalId === taken)!;
      await editorPages.decideGoal(card.id, { word: 'yes', at: card.at }, TATO);
      await editorPages.undo('goals', (await editorPages.goals(TATO)).last!.id, TATO);
      expect((await cardOf(card.id))!.notes.join(' ')).toMatch(/took it out before, so only a person puts it in the game/);
      await set('goals.auto_per_day', 9); await through(measured, late(1));
      // The other one, drawn and read in the same way, goes in by itself.
      expect([(await line(other)).state, (await goalNow(other)).status]).toEqual(['live', 'published']);
      expect([await line(taken), (await goalNow(taken)).status]).toMatchObject([{ state: 'waiting', said: { hand: true } }, 'draft']);
      await s()`DELETE FROM harness.editor_decisions`;
    });

    it('counts a goal on the day it goes in, not on the one its clip began to load (review 8)', async () => {
      const ids = [await add(), await add()];
      for (const id of ids) await knows(id);
      await set('goals.auto_per_day', 0); await through(measured); await set('goals.auto_per_day', 1);
      let day = 0;
      store.meanwhile = async () => { day = 1; };
      expect(await goalBoards.letIn(() => late(day))).toBe(1);
      expect(await goalBoards.letIn(() => late(1))).toBe(0);
      expect(await goalBoards.letIn(() => late(2))).toBe(1);
    });

    it('tells a person at once when a drawing cannot be judged by the gate, and that holds up no other', async () => {
      const ids = [await add(), await add()];
      for (const id of ids) await knows(id);
      expect(await through((step) => (step === 'draw' ? { ...measured(step), file: null } : measured(step)))).toEqual(['draw', 'draw', 'check', 'check', 'facts', 'facts']);
      for (const id of ids) expect(await line(id)).toMatchObject({ state: 'waiting', said: { gate: { ok: false, reasons: expect.arrayContaining([expect.stringContaining('looked at in: draw')]) } } });
    });

    it('sends a goal to a person at once when no account could take its job for a day', async () => {
      const id = await add(); await knows(id);
      await until(id, 'read');
      await s()`UPDATE harness.jobs SET status = 'failed', finished_at = now(), error = 'no account could take this job for a day' WHERE id = ${(await line(id)).job_id}`;
      await goalBoards.settle();
      expect(await line(id)).toMatchObject({ state: 'waiting', said: { gate: { ok: false, reasons: ['No second reader answered'] } } });
      expect(await through(measured)).toEqual([]);
    });

    describe('with an older server beside it (review 8, B7)', () => {
      it('takes no goal from its gate', async () => {
        const id = await add(); await knows(id); await set('goals.auto_per_day', 0);
        await through(measured);
        const { id: row } = await line(id);
        // What the server before this one writes (its putIn).
        const old = (by: string, more: J = {}) => s()`UPDATE harness.goal_boards SET state = 'live', said = said || ${s().json(more as never)}, before = '{}', decided_by = ${by}, decided_at = now(), updated_at = now() WHERE id = ${row}`;
        // By hand too: it compares no bytes and does not show every note (fifth review).
        for (const by of ['Goal gate', 'Moon editor']) await expect(old(by), by).rejects.toThrow('this server is older than the database');
        for (const v of [1, 2, '3 ', null]) await expect(old('Goal gate', { gate_version: v }), String(v)).rejects.toThrow('goal gate');
        expect((await line(id)).state).toBe('waiting');
        await s().begin(async (tx) => { await tx`UPDATE harness.goal_boards SET clip = ${LOOSE} WHERE id = ${row}`; await expect(tx.savepoint((sp) => sp`UPDATE harness.goal_boards SET state = 'live', said = said || '{"gate_version": 3}', decided_by = 'Goal gate' WHERE id = ${row}`)).rejects.toThrow('goal gate'); throw new Error('back'); }).catch((e: Error) => { if (e.message !== 'back') throw e; });
        expect(await decide(row, { action: 'publish' }, 'Moon editor')).toEqual({ state: 'live' });
        // The word for this server does not stay for the next one, also when that one takes the goal out and has it drawn again (sixth review, 1).
        const next = async (state: string, by: string) => s()`UPDATE harness.goal_boards SET state = ${state}, decided_by = ${by}, updated_at = now() WHERE id = ${row}`;
        expect((await line(id)).said).toMatchObject({ gate_version: 3 });
        await next('undone', 'Moon editor'); await next('draw', 'Moon editor'); await next('waiting', 'Moon editor');
        await expect(old('Moon editor')).rejects.toThrow('this server is older than the database');
        // Here as well, and when somebody took it out some other way.
        expect(await decide(row, { action: 'publish' }, 'Moon editor')).toEqual({ state: 'live' });
        await undo(row);
        expect((await line(id)).said).not.toHaveProperty('gate_version');
      });

      it('draws again what a person asked for there, also with the gate off', async () => {
        const id = await add(); await knows(id);
        await through(measured);
        await undo((await line(id)).id);
        await set('goals.auto', false);
        const { id: row, clip } = await line(id);
        // What the server before this one writes for “again”: the words that were checked stay, and with them all of the gate.
        const again = () => s()`UPDATE harness.goal_boards SET state = 'draw', clip = ${clip}, said = (said - '{person,silent,ended,twice,gate,read}'::text[]) || ${s().json({ hand: true, repairs: 2, gate_work: true, fixes: ['Moon editor looked at it next to the clip: The keeper dives the other way'] })}, rounds = 0, lost = 0, reason = '', before = NULL, job_id = NULL, answer = NULL, decided_by = 'Moon editor', decided_at = now(), updated_at = now() WHERE id = ${row}`;
        await again();
        // It gives the job out itself, and the database lets it start.
        const [job] = await s()<J[]>`INSERT INTO harness.jobs (kind, agent_slug, priority, max_attempts, input) VALUES ('goal_draw', 'goal-analyst', 7, 2, ${s().json({ game: 'guess-the-goal', board: row, clip })}) RETURNING id`;
        await s()`INSERT INTO harness.runs (job_id, agent_slug, provider, model, prompt_version, worker) VALUES (${job!.id}, 'goal-analyst', 'claude', 'claude-x', 't', 't')`;
        expect(await s()`SELECT * FROM harness.goal_repairs_today()`).toHaveLength(0);
        await s()`DELETE FROM harness.jobs WHERE id = ${job!.id}`;
        // This one does not take it back to a person either.
        expect(await goalBoards.moveOn()).toBe(1);
        expect(await through(measured)).toEqual(['draw', 'check']);
        expect(await line(id)).toMatchObject({ state: 'waiting', rounds: 1 });
      });
    });

    it('says its word on every goal that waits for a person, also while it is off or may put in none', async () => {
      const [known, unknown] = [await add(), await add()];
      await knows(known); await set('goals.auto_per_day', 0);
      await through(measured);
      const words = () => Promise.all([known, unknown].map(async (id) => (await cardOf((await line(id)).id))!.notes.filter((x) => x.startsWith('The gate'))));
      for (const on of [true, false]) {
        await set('goals.auto', on);
        const [good, bad] = await words();
        expect(good).toEqual([expect.stringContaining('The gate: all proofs hold. It is this goal: ')]);
        expect(bad!.length).toBeGreaterThan(0); for (const x of bad!) expect(x).toContain('The gate misses: ');
      }
      expect(await live()).toBe(0);
    });

    it('takes up what waited for a person, and no more than its number a day, also when one is taken out', async () => {
      await set('goals.auto', false);
      const ids = [await add(), await add(), await add()];
      for (const id of ids) await knows(id);
      expect(await through(measured)).not.toContain('read');
      expect(await live()).toBe(0);
      await set('goals.auto', true);
      expect(await through(measured)).toEqual(['read', 'read', 'read', 'look', 'look', 'look']);
      expect(await live()).toBe(2);
      const first = (await s()<J[]>`SELECT id FROM harness.goal_boards WHERE state = 'live' LIMIT 1`)[0]!;
      await undo(first.id);
      await goalBoards.runDue(late());
      expect(await live()).toBe(1);
      await goalBoards.runDue(late(1));
      expect(await live()).toBe(2);
    });

    it('leaves the fun fact and the extra question out, and a person can add it or gets it back when the goal is taken out', async () => {
      const { bonus } = invented();
      const id = await add(); await knows(id);
      await through(measured);
      expect(await goalNow(id)).toMatchObject({ status: 'published', bonus: null, fun_fact: null });
      const [card] = (await goalBoards.view()).cards;
      expect(card).toMatchObject({ bonus: expect.stringContaining('In which minute'), leftOut: [{ about: 'fun_fact', why: expect.stringContaining('every language') }, { about: 'bonus', why: expect.stringContaining('every language') }] });
      expect(await decide(card!.id, { action: 'bonus' }, 'Moon editor')).toEqual({ state: 'live' });
      expect(await goalNow(id)).toMatchObject({ status: 'published', bonus });
      expect((await goalBoards.view()).cards[0]!.leftOut).toEqual([expect.objectContaining({ about: 'fun_fact' })]);
      await expect(decide(card!.id, { action: 'bonus' }, 'Moon editor')).rejects.toThrow('no extra question');
      await undo(card!.id);
      expect(await goalNow(id)).toMatchObject({ status: 'draft', bonus, fun_fact: invented().fun_fact });
    });

    it('puts in only the goal that is asked when he scored two', async () => {
      const id = await add(); await knows(id, [{ ...KNOWN, nth: 2, of: 2, all: 2, score: [2, 0] }, { ...KNOWN, nth: 1, of: 2, all: 2, minute: 12 }]);
      const second = (step: string) => (step === 'read' ? { score_before: '1-0', score_after: '2-0' } : measured(step));
      await through(second);
      expect(await line(id)).toMatchObject({ state: 'waiting', said: { gate: { ok: false } } });
      await s()`UPDATE goal_choreographies SET goal_ordinal = 2 WHERE id = ${id}`;
      // Who compared it was told another number; the reader was told none.
      expect(await through(measured)).toEqual(['facts', 'check']);
      expect(await line(id)).toMatchObject({ state: 'live' });
    });

    it('sends a difference back three times, then tells a person', async () => {
      const id = await add(); await knows(id);
      const asked: J[] = [];
      const steps = await through((step, input) => { if (step === 'draw') asked.push(input); return step === 'read' ? { finish: { side: 'left' }, goal_s: 9 } : measured(step); });
      const again = ['draw', 'check', 'read'];
      expect(steps).toEqual(['draw', 'check', 'facts', 'read', ...again, ...again, ...again]);
      expect(asked[1]).toMatchObject({ before: { build_start_s: 2 }, fixes: [expect.stringContaining('at which second'), expect.stringContaining('on which side')] });
      expect(await line(id)).toMatchObject({ state: 'waiting', said: { repairs: 3, gate: { ok: false } } });
      const [card] = (await goalBoards.view()).cards;
      expect(card!.notes[0]).toBe('The gate misses: The ball is in at 4.5 s on the board, at 9.0 s for the second reader');
      expect(await live()).toBe(0);
      expect(await decide((await line(id)).id, { action: 'publish' }, 'Moon editor')).toEqual({ state: 'live' });
    });

    it('leaves a goal our database does not know to a person, and looks once more when it goes in', async () => {
      const [unknown, known] = [await add(), await add()];
      await knows(known); await set('goals.auto_per_day', 0);
      await through(measured);
      expect(await line(unknown)).toMatchObject({ state: 'waiting', said: { gate: { ok: false, reasons: expect.arrayContaining([expect.stringContaining('does not know this goal')]) } } });
      expect(await line(known)).toMatchObject({ state: 'waiting', said: { gate: { ok: true } } });
      await knows(known, [OTHER_MAN]); await set('goals.auto_per_day', 2);
      await goalBoards.runDue(late());
      expect(await line(known)).toMatchObject({ state: 'waiting', said: { gate: { ok: false, reasons: expect.arrayContaining([expect.stringContaining('Oro Crater scored it')]) } } });
      expect(await live()).toBe(0);
      const seen = (await line(known)).updated_at;
      await goalBoards.runDue(late());
      expect((await line(known)).updated_at).toEqual(seen);
      // Our database learns of the other one later: it needs no new read and no new look.
      await knows(unknown);
      await goalBoards.runDue(late());
      expect(await through(measured)).toEqual([]);
      expect(await line(unknown)).toMatchObject({ state: 'live' });
    });

    it('waits for a change of the facts that is under way, and goes by the new ones (review, finding 6)', async () => {
      const id = await add(); await knows(id); await set('goals.auto_per_day', 0);
      await through(measured);
      expect(await line(id)).toMatchObject({ state: 'waiting', said: { gate: { ok: true } } });
      await set('goals.auto_per_day', 2);
      let round: Promise<unknown> | undefined;
      await s().begin(async (tx) => {
        await tx`UPDATE harness.goal_facts SET facts = ${tx.json([OTHER_MAN] as never)} WHERE goal_id = ${id}`;
        round = goalBoards.runDue(late());
        await new Promise((done) => setTimeout(done, 400));
        expect(await live()).toBe(0);
      });
      await round;
      expect(await live()).toBe(0);
      expect(await line(id)).toMatchObject({ state: 'waiting', said: { gate: { ok: false, reasons: expect.arrayContaining([expect.stringContaining('Oro Crater scored it')]) } } });
    });

    it('sends a difference in the finished animation back three times, then tells a person', async () => {
      const id = await add(); await knows(id);
      const steps = await through((step, input) => (step === 'look' ? { ...LOOK, of: input.of, differences: [{ s: 1, what: 'The keeper is on the other side', noticed: true }] } : measured(step)));
      const again = ['draw', 'check', 'look'];
      expect(steps).toEqual(['draw', 'check', 'facts', 'read', 'look', ...again, ...again, ...again]);
      expect(await line(id)).toMatchObject({ state: 'waiting', said: { repairs: 3, gate: { ok: false, reasons: ['The finished animation differs from the clip: at 1.0 s, The keeper is on the other side'] } } });
      expect((await goalBoards.view()).cards[0]!.notes).toEqual(expect.arrayContaining(['The gate misses: The finished animation differs from the clip: at 1.0 s, The keeper is on the other side', expect.stringContaining('Repaired 3 of at most 3')]));
      expect(await live()).toBe(0);
    });

    it('begins the repair of two goals a day, and goes on with those the next day', async () => {
      const ids = [await add(), await add(), await add()];
      for (const id of ids) await knows(id);
      const seen: string[] = [];
      const say = (step: string, input: J) => { if (step === 'draw' && input.before) seen.push(input.board); return step === 'look' && !seen.includes(input.board) ? { ...LOOK, of: input.of, differences: [{ s: 1, what: 'The keeper is on the other side', noticed: true }] } : measured(step); };
      await through(say);
      expect(new Set(seen).size).toBe(2);
      expect(await live()).toBe(2);
      await s()`UPDATE harness.goal_calls SET at = at - interval '1 day'`;
      await through(say, late(1));
      expect(new Set(seen).size).toBe(3);
      expect(await live()).toBe(3);
    });

    it('does not take a look at another animation for one at this one', async () => {
      const id = await add(); await knows(id);
      await through((step) => (step === 'look' ? { of: 'something else' } : measured(step)));
      expect(await live()).toBe(0);
      expect(await line(id)).toMatchObject({ said: { gate: { ok: false } } });
    });

    it('does not put in one that somebody called bad', async () => {
      const id = await add(); await knows(id); await set('goals.auto_per_day', 0);
      await through(measured);
      await callBad(id); await set('goals.auto_per_day', 2);
      await goalBoards.runDue(late());
      expect(await line(id)).toMatchObject({ state: 'waiting', said: { gate: { ok: false, reasons: [expect.stringContaining('called this goal bad')] } } });
    });

    it('waits for a person again when it is switched off, and shows the second read in HQ', async () => {
      const id = await add(); await knows(id);
      for (let i = 0; i < 3; i += 1) { await goalBoards.runDue(late()); await work(measured); }
      await goalBoards.settle();
      await set('goals.auto', false);
      expect(await through(measured)).toEqual([]);
      expect((await line(id)).state).toBe('waiting');
      await set('goals.auto', true);
      await goalBoards.runDue(late());
      expect((await line(id)).state).toBe('read');
      expect((await goalBoards.view()).cards[0]!.state).toBe('check');
      expect(goalSteps({ ...(await line(id)), running: false } as never, (slug) => slug).map((x) => x.state)).toEqual(['done', 'waits', 'done', 'none', 'next']);
      // Let go in that same step: it is the check that did not end, not one that is done.
      const gone = { ...(await line(id)), state: 'dropped', reason: 'It has another clip', running: false };
      expect(goalSteps({ ...gone, said: { ...gone.said, ended: 'read' } } as never, (slug) => slug)[1]).toMatchObject({ state: 'out', says: 'It has another clip' });
      await work(measured); await goalBoards.settle();
      expect((await agentWork.latest('goal-reader')).outputs[0]).toMatchObject({ verdict: 'Compared with the drawing', tone: 'good' });
    });

    /** What the review of 26 December found: money and proof. */
    const calls = async () => (await s()<J[]>`SELECT 1 FROM harness.runs r JOIN harness.jobs j ON j.id = r.job_id WHERE starts_with(j.kind, 'goal_')`).length;
    /** Rounds as the server runs them, without waiting for the line to come to rest. */
    async function rounds(count: number, say: Say = measured, now = late()): Promise<string[]> {
      const steps: string[] = [];
      for (let i = 0; i < count; i += 1) { await goalBoards.runDue(now); steps.push(...await work(say)); }
      return steps;
    }
    /** Until the job of this step is in the queue. */
    async function until(id: string, step: string): Promise<void> {
      for (let i = 0; i < 12; i += 1) { await goalBoards.runDue(late()); const r = await line(id); if (r.state === step && r.job_id) return; await work(measured); }
      throw new Error(`it never came to ${step}`);
    }
    const keeper = (step: string, input: J) => (step === 'look' ? { ...LOOK, of: input.of, differences: [{ s: 1, what: 'The keeper is on the other side', noticed: true }] } : measured(step));

    it('does not let a repaired board in on the comparison of the board before it (review 6, finding 1)', async () => {
      const id = await add(); await knows(id);
      let drawn = 0;
      const moved = { ...MEASURED, players: MEASURED.players.map((p) => (p.id === 'd1' ? { ...p, at: [40, 88] } : p)) };
      const steps = await rounds(14, (step, input) => {
        if (step === 'draw') { drawn += 1; return drawn === 1 ? measured(step) : { board: moved, game: { ...DRAWN, players: moved.players } }; }
        if (step === 'check' && drawn > 1) return null;
        return step === 'look' && drawn === 1 ? keeper(step, input) : measured(step);
      });
      expect(steps.filter((x) => x === 'check')).toHaveLength(4);
      expect(await line(id)).toMatchObject({ state: 'waiting', game: { players: expect.arrayContaining([expect.objectContaining({ id: 'd1', at: [40, 88] })]) }, said: { gate: { ok: false } } });
      expect(await live()).toBe(0);
    });

    it('goes by nothing that was said of another drawing, other words or another clip (review 6, finding 1)', async () => {
      const id = await add(); await knows(id); await set('goals.auto_per_day', 0);
      await through(measured);
      const good = await line(id);
      expect(good.said.gate.ok).toBe(true);
      await set('goals.auto_per_day', 2);
      const other = { ...DRAWN, players: DRAWN.players.map((p) => (p.id === 'd1' ? { ...p, at: [40, 88] } : p)) };
      for (const step of ['draw', 'check', 'read', 'look']) {
        // The word of this step is about something else; the others are as they should be.
        await s()`UPDATE harness.goal_boards SET state = 'waiting', said = ${s().json({ ...good.said, [step]: { ...good.said[step], of: 'something else' } })} WHERE id = ${good.id}`;
        await goalBoards.letIn(() => late());
        expect(await live(), step).toBe(0);
      }
      await s()`UPDATE harness.goal_boards SET state = 'waiting', said = ${s().json(good.said)}, game = ${s().json(other as never)}, board = ${s().json({ ...MEASURED, players: other.players } as never)} WHERE id = ${good.id}`;
      await goalBoards.letIn(() => late());
      expect(await live()).toBe(0);
      await s()`UPDATE harness.goal_boards SET state = 'waiting', said = ${s().json(good.said)}, game = ${s().json(good.game)}, board = ${s().json(good.board)} WHERE id = ${good.id}`;
      await goalBoards.letIn(() => late());
      expect(await live()).toBe(1);
    });

    it('sees a bad mark that is under way while the goal goes in (review 6, finding 2)', async () => {
      const id = await add(); await knows(id); await set('goals.auto_per_day', 0);
      await through(measured); await set('goals.auto_per_day', 2);
      let round: Promise<unknown> | undefined;
      await s().begin(async (tx) => {
        await tx`INSERT INTO harness.content_marks (game, shelf, item_id, mark, member, member_id) VALUES ('guess-the-goal', 'goals', ${id}, 'bad', 'Moon editor', 'm1')`;
        round = goalBoards.runDue(late());
        await new Promise((done) => setTimeout(done, 400));
        expect(await live()).toBe(0);
      });
      await round;
      expect(await live()).toBe(0);
    });

    it('takes out a goal the gate put in, whenever the bad mark was written (review 6, finding 2)', async () => {
      const id = await add(); await knows(id);
      await through(measured);
      expect(await live()).toBe(1);
      // Its transaction began before the goal went in.
      await callBad(id); await s()`UPDATE harness.content_marks SET marked_at = now() - interval '1 hour' WHERE item_id = ${id}`;
      expect(await goalBoards.tidy()).toBe(1);
      expect(await live()).toBe(0);
      expect(await line(id)).toMatchObject({ state: 'undone', decided_by: 'Moon editor called it bad' });
    });

    it('lets go of a goal whose clip has another address, and draws the new one (review 6, finding 5)', async () => {
      const id = await add(); await knows(id); await set('goals.auto_per_day', 0);
      await through(measured); await set('goals.auto_per_day', 2);
      await s()`UPDATE goal_choreographies SET mirrored_url = ${clipAt('better')} WHERE id = ${id}`;
      const before = await calls();
      await rounds(12, measured, late(1));
      expect(await calls() - before).toBeLessThanOrEqual(5);
      expect(await line(id)).toMatchObject({ clip: clipAt('better') });
      expect((await s()<J[]>`SELECT state, reason FROM harness.goal_boards WHERE goal_id = ${id} ORDER BY created_at LIMIT 1`)[0]).toMatchObject({ state: 'dropped', reason: expect.stringContaining('another clip') });
    });

    it('does not take a goal up again without a person when somebody sent it back or took it out before (own finding)', async () => {
      const id = await add(); await knows(id);
      await through(measured);
      await undo((await line(id)).id);
      await s()`UPDATE goal_choreographies SET mirrored_url = ${clipAt('better')} WHERE id = ${id}`;
      await set('goals.per_day', perDay + 50); perDay += 50;
      await through(measured);
      expect(await line(id)).toMatchObject({ clip: clipAt('better'), state: 'waiting', said: { hand: true } });
      expect(await live()).toBe(0);
    });

    it('asks for the facts three times at most, also in a repair (review 6, finding 6)', async () => {
      const id = await add(); await knows(id);
      await through((step, input) => (step === 'look' ? null : keeper(step, input)));
      await s()`UPDATE goal_choreographies SET fun_fact = fun_fact || '{"en": "He played on with a broken helmet."}' WHERE id = ${id}`;
      await s()`UPDATE harness.goal_boards SET said = said || '{"repairs": 1}' WHERE goal_id = ${id}`;
      const steps = await rounds(12, (step) => (step === 'facts' ? null : measured(step)));
      expect(steps.filter((x) => x === 'facts')).toHaveLength(3);
      expect(await line(id)).toMatchObject({ state: 'waiting' });
      // Other words are another question.
      await s()`UPDATE goal_choreographies SET fun_fact = fun_fact || '{"en": "His helmet broke."}' WHERE id = ${id}`;
      expect(await rounds(6)).toContain('facts');
    });

    it('starts no work of the gate while it is switched off, and goes on where it stood (review 6, finding 7)', async () => {
      const id = await add(); await knows(id);
      await until(id, 'look');
      // The looker answers after the switch went off: his difference is kept, and nothing is repaired.
      expect(await work(async (step, input) => { await set('goals.auto', false); return keeper(step, input); })).toEqual(['look']);
      expect(await rounds(5, keeper)).toEqual([]);
      expect(await line(id)).toMatchObject({ state: 'waiting', job_id: null });
      expect((await goalBoards.view()).cards[0]!.notes.join()).toContain('The keeper is on the other side');
      await set('goals.auto', true);
      expect((await rounds(4)).slice(0, 3)).toEqual(['draw', 'check', 'look']);
    });

    it('takes back what is still in the queue when the gate is switched off (review 6, finding 7)', async () => {
      const id = await add(); await knows(id);
      await until(id, 'read');
      await set('goals.auto', false);
      await goalBoards.runDue(late());
      expect(await work(measured)).toEqual([]);
      expect(await line(id)).toMatchObject({ state: 'waiting' });
    });

    it('stops at the most calls for one goal, and at the most for one day, whatever the loop (review 6, one limit)', async () => {
      await set('goals.calls_per_goal', 6); await set('goals.calls_per_day', 9);
      const [one, two] = [await add(), await add()];
      await knows(one); await knows(two);
      const steps = await rounds(20, keeper);
      expect(steps.length).toBeLessThanOrEqual(9);
      const each = await s()<J[]>`SELECT goal_id, count(*)::int AS n FROM harness.goal_calls GROUP BY 1`;
      expect(Math.max(...each.map((x) => x.n))).toBeLessThanOrEqual(6);
      // A goal that used up its calls waits for a person, and is told why; one that only waits for tomorrow is not.
      await set('goals.calls_per_day', 60);
      await rounds(8, keeper);
      for (const id of [one, two]) expect(await line(id)).toMatchObject({ state: 'waiting' });
      expect((await goalBoards.view()).cards.flatMap((c) => c.notes).filter((x) => x.includes('6 calls'))).toHaveLength(2);
    });

    it('starts no paid run over the limit, whoever asks (review 6, one limit)', async () => {
      await set('goals.calls_per_goal', 1);
      const id = await add();
      await goalBoards.runDue(late());
      const { job_id: job } = await line(id);
      const run = () => s()`INSERT INTO harness.runs (job_id, agent_slug, provider, model, prompt_version, worker) VALUES (${job}, 'goal-analyst', 'claude', 'claude-x', 't', 't')`;
      await run();
      await expect(run()).rejects.toThrow('goal calls');
    });

    it('leaves nothing behind that an older server could let in when it is rolled back (review 6, finding 3)', async () => {
      const [looking, waiting, inGame, asked] = [await add(), await add({ mirrored_url: LOOSE }), await add(), await add()];
      for (const id of [looking, waiting, inGame, asked]) await knows(id);
      await set('goals.auto_per_day', 0);
      await through(measured);
      await decide((await line(inGame)).id, { action: 'publish' }, 'Moon editor');
      await decide((await line(asked)).id, { action: 'again', note: 'The other foot' }, 'Moon editor');
      await goalBoards.give();
      await s()`UPDATE harness.goal_boards SET state = 'look' WHERE goal_id = ${looking}`;
      // From before clips had a name of their own, with a word that server does not show.
      await s()`UPDATE harness.goal_boards SET clip = ${LOOSE}, said = jsonb_set(said - 'from', '{check,notes}', '["Another man scores"]') || '{"fixes": ["The other corner"]}' WHERE goal_id = ${waiting}`;
      const file = (name: string) => readFileSync(new URL(`../../supabase/rollbacks/${name}_rollback.sql`, import.meta.url), 'utf8').replace(/^(BEGIN|COMMIT);$/gm, '');
      await s().begin(async (tx) => {
        await tx.unsafe(file('20261228200000_harness_goal_limits'));
        await tx.unsafe(file('20261228140000_harness_goal_look'));
        expect((await tx`SELECT value FROM harness.policies WHERE key IN ('goals.auto', 'goals.on')`).map((r) => r.value)).toEqual([false, false]);
        // What the gate of the older server takes up (its letIn).
        expect(await tx`SELECT 1 FROM harness.goal_boards WHERE state = 'waiting' AND NOT said ? 'hand'`).toHaveLength(0);
        // The word on a goal is kept as that server reads it.
        expect((await tx`SELECT pg_get_functiondef('harness.goal_done(uuid,uuid,uuid,jsonb)'::regprocedure) AS f`)[0]!.f).not.toContain('p_provider');
        // No drawing made before is left to put in: each is drawn again from the video its goal has now (sixth review, 2 and 3).
        const rows = new Map((await tx<J[]>`SELECT b.*, g.mirrored_url FROM harness.goal_boards b JOIN goal_choreographies g ON g.id = b.goal_id`).map((r) => [r.goal_id, r]));
        expect(rows.get(inGame)).toMatchObject({ state: 'live' });
        for (const id of [looking, waiting, asked]) expect(rows.get(id)).toMatchObject({ state: 'draw', clip: rows.get(id)!.mirrored_url, board: null, game: null, job_id: null, rounds: 0 });
        expect(rows.get(waiting)!.said).toEqual({ hand: true, set_aside: '', fixes: ['The other corner'] });
        expect(rows.get(looking)!.said).toEqual({ hand: true, set_aside: '' });
        expect(rows.get(asked)!.said).toEqual({ hand: true, fixes: ['Moon editor looked at it next to the clip: The other foot'] });
        expect(await tx`SELECT 1 FROM harness.jobs WHERE starts_with(kind, 'goal_') AND status = 'queued'`).toHaveLength(0);
        throw new Error('put it all back');
      }).catch((e: Error) => { if (e.message !== 'put it all back') throw e; });
      expect((await s()<J[]>`SELECT state FROM harness.goal_boards ORDER BY state`).map((r) => r.state)).toEqual(['draw', 'live', 'look', 'waiting']);
    });

    it('counts what was spent once, and neither forgets it nor the limits when it is rolled back and comes back (review 7, findings 5 and 6)', async () => {
      const id = await add(); await knows(id); await set('goals.calls_per_goal', 7); await set('goals.calls_per_day', 33);
      await through(measured);
      const n = await calls();
      expect(n).toBe(5);
      const sql = (dir: string, name: string) => readFileSync(new URL(`../../supabase/${dir}/${name}.sql`, import.meta.url), 'utf8').replace(/^(BEGIN|COMMIT);$/gm, '');
      const counted = async (tx: J) => (await tx`SELECT count(*)::int AS n FROM harness.goal_calls WHERE goal_id = ${id}`)[0]!.n;
      await s().begin(async (tx) => {
        const fill = () => tx.unsafe(sql('migrations', '20261228200100_harness_goal_calls_backfill'));
        await fill();
        expect(await counted(tx)).toBe(n);
        await tx.unsafe(sql('rollbacks', '20261228200000_harness_goal_limits_rollback'));
        expect(await counted(tx)).toBe(n);
        // A run that nothing counts.
        const job = (await tx`SELECT r.job_id, r.agent_slug FROM harness.runs r JOIN harness.jobs j ON j.id = r.job_id WHERE j.kind = 'goal_draw' LIMIT 1`)[0]!;
        await tx`INSERT INTO harness.runs (job_id, agent_slug, provider, model, prompt_version, worker) VALUES (${job.job_id}, ${job.agent_slug}, 'claude', 'claude-x', 't', 't')`;
        expect(await counted(tx)).toBe(n);
        await tx.unsafe(sql('migrations', '20261228200000_harness_goal_limits'));
        await fill(); await fill();
        expect(await counted(tx)).toBe(n + 1);
        expect((await tx`SELECT key, value FROM harness.policies WHERE key LIKE 'goals.calls%' ORDER BY key`).map((r) => r.value)).toEqual([33, 7]);
        throw new Error('put it all back');
      }).catch((e: Error) => { if (e.message !== 'put it all back') throw e; });
    });

    it('starts no paid run once a switch went off, whoever asks (review 7, finding 12)', async () => {
      const id = await add(); await knows(id);
      await until(id, 'read');
      const { job_id: job } = await line(id);
      const run = () => s()`INSERT INTO harness.runs (job_id, agent_slug, provider, model, prompt_version, worker) VALUES (${job}, 'goal-reader', 'codex', 'gpt-x', 't', 't')`;
      await set('goals.auto', false);
      await expect(run()).rejects.toThrow('the gate is switched off');
      await set('goals.auto', true); await set('goals.on', false);
      await expect(run()).rejects.toThrow('the Goal maker is switched off');
      // Both off: the round takes back what the gate had in the queue all the same.
      await set('goals.auto', false);
      expect(await goalBoards.runDue(late())).toBeNull();
      expect((await s()<J[]>`SELECT status FROM harness.jobs WHERE id = ${job}`)[0]).toMatchObject({ status: 'cancelled' });
      expect(await line(id)).toMatchObject({ state: 'waiting', job_id: null });
    });

    it('waits for a switch that is being turned off, and one turned off later waits for it (review 7, finding 2)', async () => {
      for (const key of ['goals.auto', 'goals.on', 'goals.auto_per_day']) {
        const id = await add(); await knows(id); await set('goals.auto_per_day', 0);
        await through(measured); await set('goals.auto_per_day', 2);
        const before = await live();
        let round: Promise<unknown> | undefined;
        await s().begin(async (tx) => {
          await tx`UPDATE harness.policies SET value = ${tx.json((key === 'goals.auto_per_day' ? 0 : false) as never)} WHERE key = ${key}`;
          round = goalBoards.letIn(() => late());
          await new Promise((done) => setTimeout(done, 300));
        });
        await round;
        expect(await live(), key).toBe(before);
        await set('goals.auto', true); await set('goals.on', true); await set('goals.auto_per_day', 0);
        await s()`DELETE FROM harness.goal_boards WHERE goal_id = ${id}`;
      }
    });

    it('looks at the switch once more after the clip was read (review 7, finding 2)', async () => {
      const id = await add(); await knows(id); await set('goals.auto_per_day', 0);
      await through(measured); await set('goals.auto_per_day', 2);
      store.meanwhile = () => set('goals.auto', false);
      expect(await goalBoards.letIn(() => late())).toBe(0);
      expect(await live()).toBe(0);
    });

    it('puts in no goal whose clip is another file now, at the same address (review 7, finding 3)', async () => {
      const id = await add(); await knows(id); await set('goals.auto_per_day', 0);
      await through(measured); await set('goals.auto_per_day', 2);
      store.file = 'e'.repeat(64);
      await goalBoards.letIn(() => late());
      expect(await live()).toBe(0);
      expect(store.asked).toEqual([CLIP]);
      expect(await line(id)).toMatchObject({ state: 'waiting', said: { gate: { ok: false, reasons: [expect.stringContaining('another file now')] } } });
      await expect(decide((await line(id)).id, { action: 'publish' }, 'Moon editor')).rejects.toThrow('Another file');
      expect(await live()).toBe(0);
      store.file = null;
      expect(await goalBoards.letIn(() => late())).toBe(1);
    });

    it('counts a repair when an agent begins it, whatever happens to the goal then (review 8)', async () => {
      const ids = [await add(), await add(), await add()];
      for (const id of ids) await knows(id);
      const begun = async () => (await s()`SELECT * FROM harness.goal_repairs_today()`).length;
      for (const id of ids) await until(id, 'look');
      await work(keeper);
      await set('goals.calls_per_day', 1);
      await goalBoards.runDue(late());
      expect(await begun()).toBe(0);
      await set('goals.calls_per_day', 60);
      await goalBoards.runDue(late());
      const drawing = await s()<J[]>`SELECT id, goal_id, job_id FROM harness.goal_boards WHERE state = 'draw' AND job_id IS NOT NULL`;
      expect(drawing).toHaveLength(2);
      const start = (job: string) => s()`INSERT INTO harness.runs (job_id, agent_slug, provider, model, prompt_version, worker) VALUES (${job}, 'goal-analyst', 'claude', 'claude-x', 't', 't')`;
      await start(drawing[0]!.job_id); await work(measured);
      expect(await begun()).toBe(2);
      // A person takes one of them over: two were begun all the same, and the third waits for tomorrow.
      await goalBoards.settle();
      await s()`UPDATE harness.goal_boards SET state = 'waiting', job_id = NULL WHERE id = ${drawing[0]!.id}`;
      await decide(drawing[0]!.id, { action: 'again', note: 'The keeper dives the other way' }, 'Moon editor');
      const third = (await s()<J[]>`SELECT id, goal_id FROM harness.goal_boards WHERE goal_id <> ALL(${drawing.map((d) => d.goal_id)})`)[0]!;
      await goalBoards.runDue(late());
      expect(await line(third.goal_id)).toMatchObject({ state: 'draw', job_id: null });
      // One that yesterday left in the queue counts when it begins.
      const [job] = await s()<J[]>`INSERT INTO harness.jobs (kind, agent_slug, priority, max_attempts, input) VALUES ('goal_draw', 'goal-analyst', 7, 2, ${s().json({ gate: true, board: third.id })}) RETURNING id`;
      await expect(start(job!.id)).rejects.toThrow('the most repairs for one day');
      await s()`UPDATE harness.goal_calls SET at = at - interval '1 day'`;
      await start(job!.id);
      expect(await begun()).toBe(1);
    });

    it('looks at the switches when its turn has come, not before (review 8)', async () => {
      const id = await add(); await knows(id);
      await until(id, 'read');
      const { job_id: job } = await line(id);
      let run: Promise<unknown> | undefined;
      await s().begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(hashtext('harness_goal_calls'))`;
        run = s()`INSERT INTO harness.runs (job_id, agent_slug, provider, model, prompt_version, worker) VALUES (${job}, 'goal-reader', 'codex', 'gpt-x', 't', 't')`.catch((e: Error) => e.message);
        await new Promise((done) => setTimeout(done, 300));
        await tx`UPDATE harness.policies SET value = 'false' WHERE key = 'goals.auto'`;
      });
      expect(await run).toContain('the gate is switched off');
    });

    it('leaves to a person what they took over while it was rolled back (review 8)', async () => {
      const [ours, theirs, loose, over] = [await add(), await add({ mirrored_url: RELEASED }), await add({ mirrored_url: LOOSE }), await add({ mirrored_url: LOOSE })];
      for (const id of [ours, theirs, loose, over]) await knows(id);
      await set('goals.auto_per_day', 0); await through(measured);
      await decide((await line(over)).id, { action: 'refuse' }, 'Moon editor');
      const sql = (dir: string, name: string) => readFileSync(new URL(`../../supabase/${dir}/${name}.sql`, import.meta.url), 'utf8').replace(/^(BEGIN|COMMIT);$/gm, '');
      await s().begin(async (tx) => {
        await tx.unsafe(sql('rollbacks', '20261228140000_harness_goal_look_rollback'));
        // An older server draws one again for a person.
        await tx`UPDATE harness.goal_boards SET said = said || '{"hand": true}', decided_by = 'Moon editor', decided_at = now() WHERE goal_id = ${theirs}`;
        await tx.unsafe(sql('migrations', '20261228140000_harness_goal_look'));
        const hand = await tx<J[]>`SELECT goal_id, said ? 'hand' AS hand, said ? 'set_aside' AS aside FROM harness.goal_boards`;
        expect(hand.find((h) => h.goal_id === ours)).toMatchObject({ hand: false, aside: false });
        expect(hand.find((h) => h.goal_id === theirs)).toMatchObject({ hand: true, aside: false });
        // The older server goes by the address of the goal; it draws from there what is not over (sixth review, 2).
        const clips = await tx<J[]>`SELECT g.id, b.clip = g.mirrored_url AS same FROM harness.goal_boards b JOIN goal_choreographies g ON g.id = b.goal_id`;
        expect(new Map(clips.map((c) => [c.id, c.same]))).toEqual(new Map([[ours, true], [theirs, true], [loose, true], [over, true]]));
        throw new Error('put it all back');
      }).catch((e: Error) => { if (e.message !== 'put it all back') throw e; });
    });

    it('draws those our database knows first, and what the gate left to a person does not hold them up', async () => {
      await set('goals.per_day', 1);
      const [plain, known] = [await add({ source: 'seed' } as never), await add()];
      await knows(known);
      await goalBoards.runDue(late());
      expect(await line(plain)).toBeUndefined();
      expect(await line(known)).toMatchObject({ state: 'draw' });
    });
  });

  it('takes a yes only for the texts, the right answer and the clip that were on the page (review 7, finding 4)', async () => {
    const id = await add();
    await through();
    const { id: row } = await line(id);
    const { at } = (await cardOf(row))!;
    const was = await goalNow(id);
    const changed: Array<[string, unknown]> = [['options', was.options.map((o: J, i: number) => ({ ...o, is_correct: i === 1 }))], ['options', was.options.map((o: J, i: number) => (i === 2 ? { ...o, text: { ...o.text, ar: 'Moon' } } : o))], ['title', { ...was.title, el: 'Moon' }], ['fun_fact', { ...was.fun_fact, ka: 'Moon' }]];
    for (const [column, value] of changed) {
      await s()`UPDATE goal_choreographies SET ${s()(column)} = ${s().json(value as never)} WHERE id = ${id}`;
      await expect(decide(row, { action: 'publish', at }, 'Moon editor'), column).rejects.toThrow('Look at it once more');
      await s()`UPDATE goal_choreographies SET ${s()(column)} = ${s().json(was[column])} WHERE id = ${id}`;
    }
    // A page that says only when is from before.
    await expect(decide(row, { action: 'publish', at: (await line(id)).updated_at.toISOString() }, 'Moon editor')).rejects.toThrow('Look at it once more');
    expect(await decide(row, { action: 'publish', at }, 'Moon editor')).toEqual({ state: 'live' });
  });

  it('adds the extra question only to the goal that was on the page (review 8)', async () => {
    const id = await add();
    await through((step, input) => step === 'facts' ? { items: [{ claims: input.items[0].claims.map((_: unknown, i: number) => ({ c: i + 1, verdict: i === 2 ? 'unsure' : 'true', is: '', url: 'https://records.moonleague.org/cup', seen: true })) }] } : undefined);
    const { id: row } = await line(id);
    await decide(row, { action: 'publish' }, 'Moon editor');
    const { at } = (await cardOf(row))!;
    const was = await goalNow(id);
    expect(was.bonus).toBeNull();
    for (const [column, value] of [['title', { ...was.title, el: 'Moon' }], ['options', was.options.map((o: J, i: number) => ({ ...o, is_correct: i === 1 }))], ['match_label', 'Dust United vs Tide Rovers']] as const) {
      await s()`UPDATE goal_choreographies SET ${s()({ [column]: typeof value === 'string' ? value : s().json(value as never) } as never)} WHERE id = ${id}`;
      await expect(decide(row, { action: 'bonus', at }, 'Moon editor'), column).rejects.toThrow('Look at it once more');
      await s()`UPDATE goal_choreographies SET ${s()({ [column]: typeof value === 'string' ? was[column] : s().json(was[column]) } as never)} WHERE id = ${id}`;
    }
    // The page shows the goal as it is, and the question was written for the one before (fourth review, A4).
    const other = was.steps.map((x: J, i: number) => (i === 0 ? { ...x, duration: x.duration + 0.2 } : x));
    for (const [column, value, says] of [['match_label', 'Dust United vs Tide Rovers', 'its match'], ['scorer', 'Oro Crater', 'its scorer'], ['year', 2039, 'its year'], ['goal_ordinal', 2, 'its number of the goal'], ['steps', other, 'its drawing']] as const) {
      const put = (v: unknown) => s()`UPDATE goal_choreographies SET ${s()({ [column]: typeof v === 'object' ? s().json(v as never) : v } as never)} WHERE id = ${id}`;
      await put(value);
      await expect(decide(row, { action: 'bonus' }, 'Moon editor'), column).rejects.toThrow(`may be about another goal: since it went in, somebody changed ${says}`);
      expect((await goalNow(id)).bonus).toBeNull();
      await put(was[column]);
    }
    expect(await decide(row, { action: 'bonus', at }, 'Moon editor')).toEqual({ state: 'live' });
    expect((await goalNow(id)).bonus).toEqual(invented().bonus);
  });

  it('shows in HQ what each agent made and what the day brought', async () => {
    const id = await add();
    await through();
    const { outputs } = await agentWork.latest('goal-analyst');
    expect(outputs[0]).toMatchObject({ game: 'guess-the-goal', shelf: 'goals', verdict: 'Drawn', tone: 'good', why: 'Seen from the main camera', item: { id } });
    const day = await madeToday.view({ page: 0, game: 'guess-the-goal' });
    expect(day.counts).toMatchObject({ all: 1, person: 1 });
    expect(day.items[0]!.steps.map((x) => [x.key, x.state])).toEqual([['write', 'done'], ['quality', 'done'], ['facts', 'done'], ['languages', 'none'], ['game', 'waits']]);
  });

  // The page of an editor who is no admin (harness.editor-pages.ts).
  describe('an editor with the right to goals', () => {
    const TATO = { id: '7a7a7a7a-7777-4777-8777-77777777ed01', name: 'Moon Tato', isAdmin: false }, OTHER = { id: '7a7a7a7a-7777-4777-8777-77777777ed02', name: 'Moon Other', isAdmin: false };
    const NOTE = 'The cross came from the other side.';
    beforeEach(async () => { await s()`DELETE FROM harness.editor_decisions`; });
    const waits = async () => { const id = await add(); await through(); return id; };
    const mine = async () => (await editorPages.goals(TATO));
    const row = async (id: string) => { const { updated_at: _at, ...r } = await line(id); return r; };

    it('sees only the goals that wait, puts one in the game under their name, and takes it back to where it was, for the team', async () => {
      const id = await waits();
      const [before, goal] = [await row(id), await goalNow(id)];
      const page = await mine();
      expect(page).toMatchObject({ last: null, goals: [{ goalId: id, state: 'waiting' }] });
      expect(page.goals[0]).not.toHaveProperty('by');
      const card = page.goals[0]!;
      expect(await editorPages.decideGoal(card.id, { word: 'yes', at: card.at }, TATO)).toEqual({ state: 'live' });
      expect([await line(id), await goalNow(id)]).toMatchObject([{ state: 'live', decided_by: 'Moon Tato' }, { status: 'published' }]);
      const { goals, last } = await mine();
      expect([goals, last]).toMatchObject([[], { word: 'yes', changed: false, title: expect.stringContaining(goal.scorer) }]);
      // Nobody else takes it back, nor on another page. It is theirs by who they are, whatever they are called by now; and it works once.
      await expect(editorPages.undo('goals', last!.id, { ...OTHER, name: TATO.name })).rejects.toThrow('your own last decision');
      await expect(editorPages.undo('answers', last!.id, TATO)).rejects.toThrow('your own last decision');
      expect((await editorPages.undo('goals', last!.id, { ...TATO, name: 'Moon Renamed' })).note).toMatch(/The team decides/);
      // As it was, but for a person from now on.
      expect(await row(id)).toEqual({ ...before, said: { ...before.said, hand: true, hand_by: 'Moon Renamed' } });
      expect(await goalNow(id)).toMatchObject({ status: 'draft', players: goal.players, steps: goal.steps, title: goal.title, mirrored_url: goal.mirrored_url });
      await expect(editorPages.undo('goals', last!.id, TATO)).rejects.toThrow('only once');
      // Players may have had it: from here on it is the team's, whose page has it as before.
      expect(await mine()).toEqual({ goals: [], last: null });
      expect(await cardOf(before.id)).toMatchObject({ state: 'waiting' });
    });

    it('is never shown a goal that is or was in the game, and cannot decide about one', async () => {
      const [now, once, played, back, out, fresh] = [await add({ status: 'published' }), await add({ status: 'published' }), await add(), await add(), await add({ status: 'archived' }), await add()];
      await s()`UPDATE goal_choreographies SET status = 'draft' WHERE id = ${once}`;
      for (const id of [now, once, played, back, out, fresh]) await s()`INSERT INTO harness.goal_boards (goal_id, clip, state, board, game, said) VALUES (${id}, ${CLIP}, 'waiting', ${s().json(MEASURED as never)}, ${s().json(DRAWN as never)}, '{}')`;
      // Known from before this was noted: given to a player, and taken out again by a founder. The migration reads both.
      await s()`DELETE FROM harness.goals_published WHERE goal_id = ANY(${[played, back]})`;
      await s()`UPDATE harness.goal_boards SET before = '{"status": "published"}' WHERE goal_id = ${back}`;
      await s().begin(async (tx) => { await tx`SET LOCAL session_replication_role = replica`; await tx`INSERT INTO guess_the_goal_sessions (user_id, goal_id, goal_snapshot, max_points) VALUES (gen_random_uuid(), ${played}, '{}', 100)`; });
      const migration = readFileSync(new URL('../../supabase/migrations/20261231360000_editor_three.sql', import.meta.url), 'utf8');
      const fills = migration.match(/^INSERT INTO harness\.goals_published \(goal_id\)[\s\S]*?;/gm)!;
      expect(fills).toHaveLength(2);
      // The long read of what was played comes before anything that holds the goals.
      const code = migration.replace(/^\s*--.*$/gm, '');
      expect(fills[0]).toContain('guess_the_goal_sessions'); expect(fills[1]).not.toContain('sessions');
      expect(code.indexOf(fills[0]!)).toBeLessThan(code.indexOf('goal_choreographies')); expect(code.indexOf('CREATE TRIGGER')).toBeLessThan(code.indexOf(fills[1]!));
      for (const fill of fills) await s().unsafe(fill.includes('ON CONFLICT') ? fill : fill.replace(/;$/, ' ON CONFLICT DO NOTHING;'));
      try {
        expect((await goalBoards.view()).cards.filter((c) => c.state === 'waiting')).toHaveLength(6);
        // Also when nothing was written down of it.
        await s()`DELETE FROM harness.goals_published WHERE goal_id = ${now}`;
        const page = await mine();
        expect(page.goals.map((c) => c.goalId)).toEqual([fresh]);
        expect(await editorPages.waiting({ desk: false, goals: true, answers: false }, TATO)).toEqual({ desk: null, goals: 1, answers: null });
        for (const id of [now, once, played, back, out]) for (const word of ['yes', 'no', 'again'] as const) {
          const card = (await cardOf((await line(id)).id))!;
          await expect(editorPages.decideGoal(card.id, word === 'yes' ? { word, at: card.at } : { word, at: card.at, note: NOTE }, TATO), `${id} ${word}`).rejects.toThrow('meanwhile');
          expect((await line(id)).state).toBe('waiting');
        }
        expect(await s()`SELECT 1 FROM harness.editor_decisions`).toHaveLength(0);
      } finally { await s()`DELETE FROM guess_the_goal_sessions WHERE goal_id = ${played}`; }
    });

    it('loses to somebody who publishes the goal by hand while the click waits for the goal, for a decision and for taking one back', async () => {
      const id = await waits(), before = await line(id);
      const meanwhile = async (click: () => Promise<unknown>): Promise<unknown> => {
        const hand = await s().reserve();
        try {
          await hand`BEGIN`; await hand`UPDATE goal_choreographies SET status = 'published' WHERE id = ${id}`;
          const said = click().then(() => 'done', (e: Error) => e.message);
          await vi.waitFor(async () => expect(await hand`SELECT 1 FROM pg_locks WHERE NOT granted`).not.toHaveLength(0), { timeout: 5000 });
          await hand`COMMIT`;
          return await said;
        } finally { hand.release(); }
      };
      const afresh = async () => { await s()`UPDATE goal_choreographies SET status = 'draft' WHERE id = ${id}`; await s()`DELETE FROM harness.goals_published WHERE goal_id = ${id}`; };
      for (const word of ['yes', 'no', 'again'] as const) {
        const card = (await mine()).goals[0]!;
        expect(await meanwhile(() => editorPages.decideGoal(card.id, word === 'yes' ? { word, at: card.at } : { word, at: card.at, note: NOTE }, TATO)), word).toMatch(/decided it meanwhile/);
        expect([await line(id), (await goalNow(id)).status, await s()`SELECT 1 FROM harness.editor_decisions`], word).toEqual([before, 'published', []]);
        expect(await mine(), word).toEqual({ goals: [], last: null });
        await afresh();
      }
      const card = (await mine()).goals[0]!;
      await editorPages.decideGoal(card.id, { word: 'no', at: card.at, note: NOTE }, TATO);
      const { last } = await mine();
      expect(await meanwhile(() => editorPages.undo('goals', last!.id, TATO))).toMatch(/Somebody worked on this since/);
      expect([(await line(id)).state, (await goalNow(id)).status]).toEqual(['refused', 'published']);
    });

    it('keeps a goal that somebody changed by hand since, and says so', async () => {
      const id = await waits(), card = (await mine()).goals[0]!;
      await editorPages.decideGoal(card.id, { word: 'yes', at: card.at }, TATO);
      await s()`UPDATE goal_choreographies SET fun_fact = fun_fact WHERE id = ${id}`;
      const { last } = await mine();
      expect(last).toMatchObject({ changed: true });
      await expect(editorPages.undo('goals', last!.id, TATO)).rejects.toThrow('Somebody worked on this since. Ask the team.');
      expect([(await line(id)).state, (await goalNow(id)).status]).toEqual(['live', 'published']);
    });

    it('sends one back or turns it down with a note, and takes that back while nobody has begun', async () => {
      const id = await waits(), before = await row(id);
      for (const word of ['no', 'again'] as const) {
        const card = (await mine()).goals[0]!;
        await editorPages.decideGoal(card.id, { word, at: card.at, note: NOTE }, TATO);
        expect(await line(id)).toMatchObject({ state: word === 'no' ? 'refused' : 'draw', decided_by: 'Moon Tato' });
        await editorPages.undo('goals', (await mine()).last!.id, TATO);
        expect(await row(id), word).toEqual(before);
      }
      const card = (await mine()).goals[0]!;
      await editorPages.decideGoal(card.id, { word: 'again', at: card.at, note: NOTE }, TATO);
      const { id: last } = (await mine()).last!;
      await goalBoards.runDue(late());
      await expect(editorPages.undo('goals', last, TATO)).rejects.toThrow('Somebody worked on this since');
      expect((await mine()).last!.id).toBe(last);
      expect(await line(id)).toMatchObject({ state: 'draw' });
    });

    it('of two who decide at once one is told, and only their own last decision can be undone', async () => {
      const [one, two, three] = [await add(), await add(), await add()]; await through();
      const cards = (await mine()).goals, at = (id: string) => cards.find((c) => c.goalId === id)!;
      const said = await Promise.allSettled([editorPages.decideGoal(at(one).id, { word: 'yes', at: at(one).at }, TATO), editorPages.decideGoal(at(one).id, { word: 'no', at: at(one).at, note: NOTE }, OTHER)]);
      expect(said.map((x) => x.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect((said.find((x) => x.status === 'rejected') as PromiseRejectedResult).reason).toBeInstanceOf(ConflictError);
      // The one who was too late has decided nothing.
      expect(await s()`SELECT 1 FROM harness.editor_decisions WHERE item_id = ${at(one).id}`).toHaveLength(1);
      await s()`DELETE FROM harness.editor_decisions`;
      await editorPages.decideGoal(at(two).id, { word: 'no', at: at(two).at, note: NOTE }, TATO);
      const first = (await mine()).last!;
      const card = at(three);
      await editorPages.decideGoal(card.id, { word: 'no', at: card.at, note: NOTE }, TATO);
      await expect(editorPages.undo('goals', first.id, TATO)).rejects.toThrow('your own last decision');
    });
  });
});
