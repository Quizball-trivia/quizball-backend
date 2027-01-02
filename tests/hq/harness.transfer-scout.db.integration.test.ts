import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import '../setup.js';

/**
 * The Transfer Scout on real Postgres, answered through the function the worker calls. Invented footballers and clubs only.
 *   TRANSFER_SCOUT_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_scout
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
const url = process.env.TRANSFER_SCOUT_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local test database required');
db.sql = postgres(url ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 4, onnotice: () => undefined });
const { transferScout } = await import('../../src/modules/harness/harness.transfer-scout.js');
const { seasonOf, dayOf } = await import('../../src/modules/harness/harness.transfer-scout.rules.js');
const { agentWork } = await import('../../src/modules/harness/harness.agent-work.js');

type J = Record<string, any>;
const clock = (time: string, days = 0) => new Date(`${dayOf(new Date(Date.now() + days * 86_400_000))}T${time}:00+04:00`);
const noon = clock('12:00'), night = clock('03:00');
const page = (site: string, official = false) => ({ site, url: `https://${site}/a`, official, counts: true });
const move = (over: object = {}) => ({ name: 'Ollo Brindle', from: 'Quillby', to: 'Mossford City', kind: 'move', day: dayOf(noon), sources: [page('moon.test')], ...over });

describe.skipIf(!url)('the Transfer Scout on real Postgres', () => {
  const s = () => db.sql;
  const set = (key: string, value: unknown) => s()`UPDATE harness.policies SET value = ${s().json(value as never)} WHERE key = ${key}`;
  const rounds = () => s()<J[]>`SELECT * FROM harness.transfer_rounds ORDER BY created_at, id`;
  /** Every waiting job is done as the worker does it; what `say` leaves out ends without an answer. */
  async function work(say: (kind: string, input: J, agent: string) => J | null): Promise<J[]> {
    const jobs = await s()<J[]>`UPDATE harness.jobs SET status = 'running', lease_owner = 't', lease_token = gen_random_uuid(), lease_until = now() + interval '5 min', started_at = clock_timestamp() WHERE starts_with(kind, 'transfer_') AND status = 'queued' RETURNING id, kind, input, lease_token, agent_slug`;
    for (const job of jobs) {
      const [run] = await s()<J[]>`INSERT INTO harness.runs (job_id, agent_slug, provider, model, prompt_version, worker, status, started_at) VALUES (${job.id}, ${job.agent_slug}, 'test', ${`model-${job.agent_slug}`}, 't', 't', 'succeeded', clock_timestamp()) RETURNING id`;
      const answer = say(job.kind, job.input, job.agent_slug);
      if (answer) expect((await s()<J[]>`SELECT harness.transfer_done(${job.id}, ${job.lease_token}, ${run!.id}, ${s().json(answer as never)}) AS ok`)[0]!.ok).toBe(true);
      await s()`UPDATE harness.jobs SET status = ${answer ? 'done' : 'failed'}, finished_at = now(), result = ${s().json((answer ? { saved: true, found: answer.moves?.length ?? 0, answered: answer.answers?.length ?? 0 } : {}) as never)}, lease_token = NULL, lease_until = NULL WHERE id = ${job.id}`;
    }
    return jobs;
  }
  const line = (id: string, over: J = {}) => s()`
    INSERT INTO harness.transfers (season, id, name, from_club, to_club, league, kind, day, born, games, state, sent_at) VALUES (${seasonOf(noon)}, ${id}, ${over.name ?? `Man ${id}`}, 'Quillby', ${over.to ?? 'Mossford City'}, ${over.league === undefined ? 'moon-league' : over.league}, 'move', ${over.day ?? dayOf(clock('12:00', -5))}, ${over.born ?? null}, 0, ${over.state ?? 'waits'}, now())`;

  beforeEach(async () => {
    await s()`DELETE FROM harness.runs WHERE job_id IN (SELECT id FROM harness.jobs WHERE starts_with(kind, 'transfer_'))`;
    await s()`DELETE FROM harness.jobs WHERE starts_with(kind, 'transfer_')`;
    for (const t of ['transfer_news', 'transfer_rounds', 'transfer_played', 'transfers']) await s()`DELETE FROM ${s()(`harness.${t}`)}`;
    await set('transfers.on', true);
    await set('transfers.per_day', 5);
    agentWork.clearCache();
  });
  afterAll(async () => { if (url) await set('transfers.on', false); await db.sql.end(); });

  it('off, nothing starts; on, each group of sites is one job, and none twice while it is open', async () => {
    await set('transfers.on', false);
    expect(await transferScout.runDue(noon)).toBeNull();
    expect(await rounds()).toEqual([]);
    await set('transfers.on', true);
    // Two servers at once ask once.
    await Promise.all([transferScout.runDue(noon), transferScout.runDue(noon)]);
    expect((await rounds()).map((r) => r.part).sort()).toEqual(['england', 'north', 'south', 'world']);
    await transferScout.runDue(new Date(noon.getTime() + 11 * 3_600_000));
    expect(await rounds()).toHaveLength(4);
  });

  it('one site makes a move known, a second one confirms it, and only then the football database hears of it', async () => {
    await transferScout.readNews(5, noon);
    await work((_, input) => ({ moves: input.beat === 'england' ? [move()] : [], read: ['moon.test'], unproven: 0 }));
    expect(await transferScout.settle(noon)).toBe(4);
    expect((await transferScout.view(noon)).moves).toMatchObject([{ name: 'Ollo Brindle', from: 'Quillby', to: 'Mossford City', state: 'one_site', games: null, unmatched: '' }]);
    expect(await transferScout.forDatabase(noon)).toMatchObject({ news: [], rumours: [{ name: 'Ollo Brindle' }] });
    // The next round is told of it, and finds it elsewhere under a shorter name.
    const later = new Date(noon.getTime() + 5 * 3_600_000);
    await s()`UPDATE harness.transfer_rounds SET created_at = created_at - interval '1 day'`;
    await transferScout.readNews(5, later);
    const jobs = await work((_, input) => ({ moves: input.beat === 'south' ? [move({ name: 'O. Brindle', to: 'Mossford', sources: [page('star.test')] })] : [], read: ['star.test'], unproven: 1 }));
    expect(jobs[0]!.input.open).toEqual([{ name: 'Ollo Brindle', from: 'Quillby', to: 'Mossford City', sites: 'moon.test' }]);
    await transferScout.settle(later);
    const sent = await transferScout.forDatabase(later);
    expect(sent.news).toMatchObject([{ name: 'Ollo Brindle', to: 'Mossford City', day: dayOf(noon) }]);
    expect(sent.rumours).toEqual([]);
    const view = await transferScout.view(later);
    expect(view).toMatchObject({ on: true, working: false, sites: ['moon.test', 'star.test'], moves: [{ state: 'confirmed', sources: [{ site: 'moon.test' }, { site: 'star.test' }] }] });
    expect(view.moves).toHaveLength(1);
    // The database found him: his line of the season says whether the games count him.
    await line('moon-1', { name: 'Ollo Brindle', state: 'missing' });
    expect(await transferScout.matched([{ news: sent.news[0]!.id, id: 'moon-1' }])).toBe(1);
    expect((await transferScout.view(later)).moves[0]).toMatchObject({ games: 'missing', unmatched: '' });
    await transferScout.matched([{ news: sent.news[0]!.id, why: 'Two men have this name' }]);
    expect((await transferScout.view(later)).moves[0]).toMatchObject({ games: null, unmatched: 'Two men have this name' });
  });

  it('a job that came to nothing is lost, and its days are read again by the next one', async () => {
    await transferScout.readNews(5, noon);
    await work(() => null);
    await transferScout.settle(noon);
    expect((await rounds()).map((r) => r.state)).toEqual(['lost', 'lost', 'lost', 'lost']);
    expect((await transferScout.view(noon)).lastAt).toBeNull();
    await s()`UPDATE harness.transfer_rounds SET created_at = created_at - interval '1 day'`;
    expect(await transferScout.readNews(5, noon)).toBe(4);
    expect((await rounds()).filter((r) => r.state === 'open')).toHaveLength(4);
  });

  it('two readers have to see him play; the second is another agent, asked only after a yes and never on the model of the first', async () => {
    await line('moon-1');
    await line('moon-2');
    // Not asked about: counted already, in no league of the games, joined today.
    await line('moon-3', { state: 'counted' });
    await line('moon-4', { league: null });
    await line('moon-5', { day: dayOf(noon) });
    expect(await transferScout.askPlayed(noon)).toBe(0);
    expect(await transferScout.askPlayed(night)).toBe(1);
    expect(await transferScout.askPlayed(night)).toBe(0);
    const yes = (id: string) => ({ id, played: 'yes', league: 'yes', match: `Came on for ${id}`, url: 'https://moon.test/m' });
    const first = await work((_, input) => ({ answers: input.moves.map((m: J) => (m.id === 'moon-1' ? yes(m.id) : { id: m.id, played: 'no', league: 'unsure', match: '', url: '' })) }));
    expect(first.map((j) => [j.agent_slug, j.input.moves.map((m: J) => m.id)])).toEqual([['transfer-scout', ['moon-1', 'moon-2']]]);
    await transferScout.moveOn(night);
    expect(await transferScout.forDatabase(night)).toMatchObject({ played: [{ id: 'moon-1', played: 'unsure' }, { id: 'moon-2', played: 'no' }] });
    const second = await work((_, input) => ({ answers: [...input.moves.map((m: J) => yes(m.id)), yes('moon-3')] }));
    expect(second.map((j) => [j.agent_slug, j.input.moves.map((m: J) => m.id), j.input.avoid])).toEqual([['fact-checker', ['moon-1'], ['model-transfer-scout']]]);
    await transferScout.moveOn(night);
    const { played } = await transferScout.forDatabase(night);
    // What nobody asked about is not taken in.
    expect(played.map((p) => [p.id, p.played, p.league, p.seen.length])).toEqual([['moon-1', 'yes', 'yes', 2], ['moon-2', 'no', 'unsure', 1]]);
    expect((await transferScout.view(night)).played).toMatchObject([{ name: 'Man moon-1', to: 'Mossford City', match: 'Came on for moon-1' }]);
    expect(await transferScout.askPlayed(night)).toBe(0);
  });

  it('a man the reader leaves out counts as not sure, so he is not asked about again the same night', async () => {
    await line('moon-1');
    await line('moon-2', { born: 2070 });
    await transferScout.askPlayed(night);
    const [job] = await work((_, input) => ({ answers: [{ id: input.moves[0].id, played: 'no', league: 'unsure', match: '', url: '' }] }));
    // The reader is told which man of this name is meant.
    expect(job!.input.moves.map((m: J) => m.born)).toEqual([null, 2070]);
    expect(await transferScout.moveOn(night)).toBe(1);
    expect((await transferScout.forDatabase(night)).played.map((p) => [p.id, p.played])).toEqual([['moon-1', 'no'], ['moon-2', 'unsure']]);
    expect(await transferScout.askPlayed(night)).toBe(0);
  });

  it('a night has room for so many footballers, however often it is asked', async () => {
    await s()`INSERT INTO harness.transfers (season, id, name, from_club, to_club, league, kind, day, games, state, sent_at)
      SELECT ${seasonOf(noon)}, 'moon-' || n, 'Man ' || n, 'Quillby', 'Mossford City', 'moon-league', 'move', ${dayOf(clock('12:00', -5))}, 0, 'waits', now() FROM generate_series(1, 90) n`;
    expect(await transferScout.askPlayed(night)).toBe(5);
    await work((_, input) => ({ answers: input.moves.map((m: J) => ({ id: m.id, played: 'no', league: 'unsure', match: '', url: '' })) }));
    await transferScout.settle(night);
    expect(await transferScout.askPlayed(night)).toBe(0);
    await s()`UPDATE harness.transfer_rounds SET created_at = created_at - interval '1 day'`;
    expect(await transferScout.askPlayed(night)).toBe(3);
  });

  it('what is confirmed stays so months later, and what is signed in June waits for the new season', async () => {
    const read = async (over: object, when = noon) => {
      await s()`UPDATE harness.transfer_rounds SET created_at = created_at - interval '1 day'`;
      await transferScout.readNews(5, when);
      await work((_, input) => ({ moves: input.beat === 'england' ? [move(over)] : [], read: [], unproven: 0 }));
      await transferScout.settle(when);
    };
    await read({ sources: [page('moon.test'), page('star.test')] });
    await s()`UPDATE harness.transfer_news SET updated_at = now() - interval '90 days'`;
    await read({ sources: [page('hill.test')] });
    expect((await transferScout.forDatabase(noon)).news).toMatchObject([{ name: 'Ollo Brindle', fromIn: '', toIn: '' }]);
    expect((await transferScout.view(noon)).moves[0]!.sources).toHaveLength(3);
    await s()`UPDATE harness.transfer_news SET season = season + 1`;
    expect((await transferScout.forDatabase(noon)).news).toEqual([]);
    expect((await transferScout.view(noon)).moves[0]!.unmatched).toBe('For the new season: it goes into our football database in July');
  });

  it("HQ's list of agents tells what it does now and what it found", async () => {
    await transferScout.readNews(5, noon);
    await s()`UPDATE harness.jobs SET status = 'running', lease_owner = 't', lease_token = gen_random_uuid(), lease_until = now() + interval '5 min', started_at = now() WHERE kind = 'transfer_news' AND input ->> 'beat' = 'england'`;
    const mine = (await agentWork.view(noon)).agents.find((a) => a.agent === 'transfer-scout')!;
    expect(mine).toMatchObject({ queued: 3, now: [{ doing: 'Reading transfer news: England, Scotland and the big sites' }] });
    await s()`UPDATE harness.jobs SET status = 'queued', lease_owner = NULL, lease_token = NULL, lease_until = NULL WHERE kind = 'transfer_news'`;
    await work((_, input) => ({ moves: input.beat === 'england' ? [move({ sources: [page('mossford.test', true)] })] : [], read: [], unproven: 0 }));
    await transferScout.settle(noon);
    agentWork.clearCache();
    expect((await agentWork.view(noon)).agents.find((a) => a.agent === 'transfer-scout')).toMatchObject({ made: [{ n: 1, word: 'transfer read' }] });
    expect((await agentWork.latest('transfer-scout')).outputs).toMatchObject([{ verdict: 'Confirmed', tone: 'good', item: { title: 'Ollo Brindle: Quillby → Mossford City', sources: ['https://mossford.test/a'] } }]);
  });
});
