import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';
import { checkedOf, inventedGoal, localizedOf, word } from './minuto-hq.fixtures.js';

/** Opt-in, real PostgreSQL with every migration applied: LANGUAGES_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_<name> */
const db = await vi.hoisted(async () => {
  const { default: connect } = await import('postgres');
  return { sql: connect(process.env.LANGUAGES_TEST_DATABASE_URL ?? 'postgresql://localhost:1/unused', { max: 4, onnotice: () => undefined, connection: { session_replication_role: 'replica' } as never }) };
});
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
const url = process.env.LANGUAGES_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:5432\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local test database required');
const lang = await import('../../src/modules/harness/harness.days.languages.js');
const { dayBuilder } = await import('../../src/modules/harness/harness.days.js');
const { ultimoCategory } = await import('../../src/modules/harness/harness.days.ultimo.js');
const { minutoGoal } = await import('../../src/modules/harness/harness.days.minuto.js');
const pistasDays = await import('../../src/modules/pistas/pistas.days.js');
const ultimoDays = await import('../../src/modules/ultimo/ultimo.days.js');
const minutoDays = await import('../../src/modules/minuto/minuto.days.js');
const pistasSeed = await import('../../src/modules/pistas/pistas.seed.js');
const ultimoSeed = await import('../../src/modules/ultimo/ultimo.seed.js');
const minutoSeed = await import('../../src/modules/minuto/minuto.seed.js');

const NEW = ['it', 'id', 'ar'];
const DAY = new Date(Date.now() + 20 * 86_400_000).toISOString().slice(0, 10);
const every = (s: string) => Object.fromEntries(lang.DAY_LOCALES.map((l) => [l, l === 'en' ? s : `${s} ${l}`]));
/** The same content without the three new languages: what the old agents stored. */
const old = <T,>(v: T): T => JSON.parse(JSON.stringify(v), (_k, x) => (x && typeof x.en === 'string' ? Object.fromEntries(Object.entries(x).filter(([l]) => !NEW.includes(l))) : x)) as T;

const listOf = (n: number) => {
  const members = Array.from({ length: 8 }, (_, i) => `Club ${word(n * 40 + i)}`);
  return {
    checked: { title: `Clubs of ${word(n + 700)}`, hint: 'Loans count.', answers: members.map((name) => ({ name, aliases: [] })) },
    localized: { title: every(`Clubs of ${word(n + 700)}`), hint: every('Loans count.'), answers: members.map((name) => ({ display: every(name), aliases: [`${name.slice(5)} new`] })) },
  };
};
const playerOf = (n: number) => {
  const name = `Darro ${word(n + 300)}`;
  const facts = Array.from({ length: 7 }, (_, i) => `In ${1990 + i} I scored in cup final number ${n}.`);
  return { checked: { name, accepted: [name], facts }, localized: { display: every(name), accepted: [`${word(n + 300)} x`], facts: facts.map(every) } };
};

const round = async (game: string, number: number, r: { checked: unknown; localized: unknown }, status = 'used') =>
  (await db.sql<Array<{ id: string }>>`INSERT INTO harness.day_rounds (number, game, status, difficulty, subject, subject_key, checked, localized, used_on)
    VALUES (${number}, ${game}, ${status}, 'easy', ${`Invented ${number}`}, ${`invented${number}`}, ${db.sql.json(r.checked as never)}, ${db.sql.json(old(r.localized) as never)}, ${status === 'used' ? DAY : null}) RETURNING id`)[0]!.id;
/** What the agents answer: the check's job is done with the whole round in its result. */
const answered = (id: string, localized: unknown) => db.sql`INSERT INTO harness.jobs (kind, agent_slug, day_round_id, status, input, result, finished_at)
  VALUES ('round_locale_check', 'locale-checker', ${id}, 'done', '{"stored": true}', ${db.sql.json({ localized } as never)}, now())`;

const lists = Array.from({ length: 5 }, (_, i) => listOf(i));
const players = Array.from({ length: 10 }, (_, i) => playerOf(i));
const goals = Array.from({ length: 10 }, (_, i) => inventedGoal(200 + i, i < 4 ? 'easy' : i < 8 ? 'medium' : 'hard'));
const PATTERN = ['easy', 'easy', 'medium', 'medium', 'hard'] as const;

describe.skipIf(!url)('languages of the daily games, from the database', { timeout: 60_000 }, () => {
  beforeEach(async () => {
    for (const t of ['harness.jobs', 'harness.day_rounds', 'pistas_runs', 'ultimo_runs', 'minuto_runs', 'pistas_days', 'ultimo_days', 'minuto_days', 'minuto_content_ledger', 'harness.events']) await db.sql`DELETE FROM ${db.sql(t)}`;
    for (const slug of ['localizer', 'locale-checker', 'day-builder']) await db.sql`INSERT INTO harness.agents (slug, name, team, provider, model, primary_account) VALUES (${slug}, ${slug}, 'making', 'codex', 'm', 'moon-test') ON CONFLICT DO NOTHING`;
  });
  afterAll(() => db.sql.end());

  it('orders others for the finished rounds that wait for a word, and no longer once the word is right', async () => {
    const set = (key: string, value: unknown) => db.sql`INSERT INTO harness.policies (key, value, note) VALUES (${key}, ${db.sql.json(value as never)}, 'test') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    const before = await db.sql<Array<{ key: string; value: unknown }>>`SELECT key, value FROM harness.policies WHERE key IN ('days.pistas.ahead', 'days.pistas.store', 'days.pistas.max_open_rounds')`;
    const chip = (kind: string, icon: string) => ({ kind, icon, text: every(`I am ${icon}.`) });
    // Yesterday was the last day, one more is wanted, and thirteen of every ten rounds a day needs are asked for.
    const yesterday = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);
    await db.sql`INSERT INTO pistas_days (day, number, content_version, rounds) VALUES (${yesterday}, 1, 1, ${db.sql.json([{ clues: [chip('confed', 'UEFA'), chip('position', 'FW'), chip('decade', '1970')], answer: { display: every('Nobody') } }] as never)})`;
    await set('days.pistas.ahead', 1); await set('days.pistas.store', true); await set('days.pistas.max_open_rounds', 100);
    try {
      const ready = async (n: number, broken: boolean) => {
        const p = playerOf(n);
        const localized = structuredClone(p.localized) as { facts: Array<Record<string, string>> };
        if (broken) localized.facts[2]!.ru = 'Я забил в Лун\u0061рске.';
        await db.sql`INSERT INTO harness.day_rounds (number, game, status, difficulty, subject, subject_key, checked, localized) VALUES (${900 + n}, 'pistas', 'ready', 'easy', ${`Invented ${n}`}, ${`waits${n}`},
          ${db.sql.json({ ...p.checked, confed: 'UEFA', position: 'FW', foot: null, born: 1975 } as never)}, ${db.sql.json(localized as never)})`;
      };
      await ready(1, false); await ready(2, true); await ready(3, true);
      const asked = async () => {
        await db.sql`DELETE FROM harness.jobs WHERE kind = 'round_plan'`;
        await dayBuilder.build('pistas', 'test');
        return (await db.sql<Array<{ easy: number }>>`SELECT (input->'want'->>'easy')::int AS easy FROM harness.jobs WHERE kind = 'round_plan' AND input->>'game' = 'pistas'`)[0]?.easy ?? 0;
      };
      const short = await asked();
      const notes = await db.sql<Array<{ n: string }>>`SELECT note AS n FROM harness.day_rounds WHERE game = 'pistas' AND status = 'ready' AND note IS NOT NULL`;
      expect(notes).toHaveLength(2);
      expect((await db.sql`SELECT 1 FROM harness.events WHERE type = 'day_build' AND message LIKE '%2 finished footballers wait for a word%'`)).toHaveLength(1);
      // Corrected, with the old note still on them, they are rounds like the first.
      await db.sql`UPDATE harness.day_rounds SET localized = jsonb_set(localized, '{facts,2,ru}', '"Я забил в финале."') WHERE game = 'pistas' AND note IS NOT NULL`;
      expect(short - (await asked())).toBe(2);
    } finally {
      await db.sql`DELETE FROM harness.policies WHERE key IN ('days.pistas.ahead', 'days.pistas.store', 'days.pistas.max_open_rounds')`;
      for (const p of before) await set(p.key, p.value);
    }
  });

  /** One stored day of each game in nine languages, with the rounds it was built from. */
  async function store() {
    const ids: Array<{ id: string; whole: unknown }> = [];
    const add = async (game: string, n: number, r: { checked: unknown; localized: unknown }) => { ids.push({ id: await round(game, n, r), whole: r.localized }); };
    const categories = lists.map((l, i) => { const m = ultimoCategory(i + 1, PATTERN[i]!, l.checked, l.localized); if (!m.ok) throw new Error(m.why); return old(m.category); });
    const chip = (kind: string, icon: string) => ({ kind, icon, text: every(`I am ${icon}.`) });
    const rounds = players.map((p, i) => old({
      id: `${DAY}-r${i + 1}`, difficulty: 'easy', answer: { display: p.localized.display, accepted: [...p.checked.accepted, ...Object.values(p.localized.display)].filter((x) => !/ (it|id|ar)$/.test(x)) },
      clues: [chip('confed', 'UEFA'), chip('position', 'FW'), chip('decade', '1970'), ...p.localized.facts.map((text) => ({ kind: 'fact', icon: null, text }))],
    }));
    const stored = goals.map((g) => { const m = minutoGoal(g, checkedOf(g), localizedOf(g)); if (!m.ok) throw new Error(m.why); return old(m.goal); });
    for (const [i, l] of lists.entries()) await add('ultimo', i + 1, l);
    for (const [i, p] of players.entries()) await add('pistas', 100 + i, p);
    for (const [i, g] of goals.entries()) await add('minuto', 200 + i, { checked: checkedOf(g), localized: localizedOf(g) });
    await db.sql.begin(async (tx) => {
      const opts = { dryRun: false, allowCorrection: false, allowPoolOverlap: false };
      await ultimoSeed.seedDaysWithin(tx as never, [ultimoSeed.parseDayFile('u', { day: DAY, number: ultimoDays.dayNumber(DAY), categories })], opts);
      const p = pistasSeed.parseDayFile('p', { day: DAY, number: pistasDays.dayNumber(DAY), rounds: rounds.map((r) => ({ ...r, clues: r.clues.map((c) => (c.kind === 'fact' ? c : { ...c, text: every(c.text.en!) })) })) });
      await pistasSeed.seedDaysWithin(tx as never, [pistasSeed.toDayRow(p)], opts);
      await minutoSeed.seedDaysWithin(tx as never, [minutoSeed.parseDayFile('m', { day: DAY, number: minutoDays.dayNumber(DAY), goals: stored })], opts);
    });
    return ids;
  }

  it('fills stored days: orders each round once, puts in only what was missing, and takes it back', async () => {
    const ids = await store();
    const before = await lang.daysWithGaps(db.sql as never, DAY);
    expect(before.map((d) => [d.game, lang.missingLanguages(d.parts)])).toEqual([['pistas', NEW], ['ultimo', NEW], ['minuto', NEW]]);
    let states = await lang.fillStates(db.sql as never, before);
    expect(states.map((s) => [s.toOrder.length, s.problems, s.parts])).toEqual([[10, [], null], [5, [], null], [10, [], null]]);
    expect(await lang.orderFills(db.sql as never, states)).toBe(25);
    states = await lang.fillStates(db.sql as never, before);
    expect(states.map((s) => [s.toOrder.length, s.waiting])).toEqual([[0, 10], [0, 5], [0, 10]]);
    expect(await lang.orderFills(db.sql as never, states)).toBe(0);
    const [job] = await db.sql`SELECT kind, agent_slug, priority, input FROM harness.jobs LIMIT 1`;
    expect(job).toEqual({ kind: 'round_localize', agent_slug: 'localizer', priority: 4, input: { fill: NEW, stored: true } });

    await db.sql`UPDATE harness.jobs SET status = 'done'`;
    for (const { id, whole } of ids) await answered(id, whole);
    states = await lang.fillStates(db.sql as never, before);
    const versions: number[] = [];
    for (const s of states) versions.push(await db.sql.begin((tx) => lang.putDay(tx as never, { ...s.day, parts: s.parts! }, s.day.contentVersion)) as number);
    expect(await lang.daysWithGaps(db.sql as never, DAY)).toEqual([]);
    // Without the new languages the day is the old day, its spellings only longer.
    const [u] = await db.sql`SELECT categories FROM ultimo_days`;
    expect(old(u!.categories).map((c: any) => ({ ...c, answers: c.answers.map((a: any) => a.display) }))).toEqual(before[1]!.parts.map((c: any) => ({ ...c, answers: c.answers.map((a: any) => a.display) })));
    expect(u!.categories[0].answers[0].display.ar).toBe(`Club ${word(0)} ar`);
    const [p] = await db.sql`SELECT rounds FROM pistas_days`;
    expect(p!.rounds[0].answer.accepted).toEqual(expect.arrayContaining([...before[0]!.parts[0]!.answer.accepted, `Darro ${word(300)} ar`]));
    // The rounds themselves stay as they were.
    expect((await db.sql`SELECT count(*)::int AS n FROM harness.day_rounds WHERE status = 'used' AND localized::text LIKE '%"ar":%'`)[0]!.n).toBe(0);

    // A day changed since is refused; the journal's version puts the old one back.
    await expect(db.sql.begin((tx) => lang.putDay(tx as never, before[1]!, 1))).rejects.toThrow(/changed meanwhile/);
    for (const [i, d] of before.entries()) await db.sql.begin((tx) => lang.putDay(tx as never, d, versions[i]!));
    expect((await lang.daysWithGaps(db.sql as never, DAY)).map((d) => d.contentVersion)).toEqual(before.map((d) => d.contentVersion));
  });

  it('says what cannot be filled: a changed English text, a translation ordered three times', async () => {
    const ids = await store();
    await db.sql`UPDATE ultimo_days SET categories = jsonb_set(categories, '{0,title,en}', '"Rewritten by a person"')`;
    for (let i = 0; i < 3; i++) await db.sql`INSERT INTO harness.jobs (kind, agent_slug, day_round_id, status, input) VALUES ('round_localize', 'localizer', ${ids[1]!.id}, 'failed', '{"stored": true}')`;
    const states = await lang.fillStates(db.sql as never, (await lang.daysWithGaps(db.sql as never, DAY)).filter((d) => d.game === 'ultimo'));
    expect(states[0]!.problems).toEqual(['part 1 has no round with the same English', 'part 2 (round 2): ordered 3 times and still not whole']);
    expect(states[0]!.toOrder).toHaveLength(3);
  });

  it('a translation that comes back without a language counts as a try: after three nobody pays for a fourth', async () => {
    const ids = await store();
    const states = async () => (await lang.fillStates(db.sql as never, (await lang.daysWithGaps(db.sql as never, DAY)).filter((d) => d.game === 'ultimo')))[0]!;
    for (let i = 0; i < 3; i++) {
      expect((await states()).toOrder.map((r) => r.id)).toContain(ids[0]!.id);
      await lang.orderFills(db.sql as never, [await states()]);
      await db.sql`UPDATE harness.jobs SET status = 'done' WHERE status = 'queued'`;
      // Checked and done, but Arabic is missing.
      await answered(ids[0]!.id, JSON.parse(JSON.stringify(ids[0]!.whole), (k, v) => (k === 'ar' ? undefined : v)));
    }
    const last = await states();
    expect(last.toOrder).toEqual([]);
    expect(last.problems).toContain('part 1 (round 1): ordered 3 times and still not whole');
    // A whole answer is still taken.
    await answered(ids[0]!.id, ids[0]!.whole);
    expect((await states()).problems.filter((p) => p.startsWith('part 1 '))).toEqual([]);
  });

  it('a day that becomes tomorrow while the command runs is neither written nor put back', async () => {
    const ids = await store();
    for (const { id, whole } of ids) await answered(id, whole);
    const all = await lang.fillStates(db.sql as never, await lang.daysWithGaps(db.sql as never, DAY));
    const put = (s: (typeof all)[number]) => db.sql.begin((tx) => lang.putDay(tx as never, { ...s.day, parts: s.parts! }, s.day.contentVersion)) as Promise<number>;
    const midnight = Date.parse(`${DAY}T00:00:00+04:00`) - 86_400_000;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(midnight - 60_000);
      expect(lang.firstOpenDay()).toBe(DAY);
      const version = await put(all[0]!);
      vi.setSystemTime(midnight + 1_000);
      for (const s of all.slice(1)) await expect(put(s)).rejects.toThrow(/players may be in it/);
      await expect(db.sql.begin((tx) => lang.putDay(tx as never, all[0]!.day, version))).rejects.toThrow(/players may be in it/);
    } finally {
      vi.useRealTimers();
    }
    expect((await lang.daysWithGaps(db.sql as never, DAY)).map((d) => d.game)).toEqual(['ultimo', 'minuto']);
  });

  it('a profile chip without a language gets it from the other stored days, and does not hide its round', async () => {
    const ids = await store();
    const pistas = async () => (await lang.daysWithGaps(db.sql as never, DAY)).filter((d) => d.game === 'pistas');
    await db.sql`UPDATE pistas_days SET rounds = rounds #- '{0,clues,0,text,ar}'`;
    let [state] = await lang.fillStates(db.sql as never, await pistas());
    expect([state!.toOrder.length, state!.problems]).toEqual([10, []]);
    for (const { id, whole } of ids) await answered(id, whole);
    [state] = await lang.fillStates(db.sql as never, await pistas());
    await db.sql.begin((tx) => lang.putDay(tx as never, { ...state!.day, parts: state!.parts! }, state!.day.contentVersion));
    expect(await pistas()).toEqual([]);

    // Only the chip: nothing is ordered, the day can be put in at once.
    await db.sql`UPDATE pistas_days SET rounds = rounds #- '{0,clues,0,text,ar}'`;
    await db.sql`DELETE FROM harness.jobs`;
    [state] = await lang.fillStates(db.sql as never, await pistas());
    expect([state!.toOrder, state!.problems, state!.parts![0]!.clues[0].text.ar]).toEqual([[], [], 'I am UEFA. ar']);
    // The same icon with another English line is another text: nothing is copied.
    await db.sql`UPDATE pistas_days SET rounds = jsonb_set(rounds, '{0,clues,0,text,en}', '"I was UEFA once."')`;
    [state] = await lang.fillStates(db.sql as never, await pistas());
    expect(state!.problems).toEqual(['part 1: no stored day has its profile chip confed:UEFA in every language']);
    await db.sql`UPDATE pistas_days SET rounds = jsonb_set(rounds, '{0,clues,0,text,en}', '"I am UEFA."')`;
    // No stored day has it: told by name.
    for (let i = 0; i < 10; i++) await db.sql`UPDATE pistas_days SET rounds = rounds #- ${[String(i), 'clues', '0', 'text', 'ar']}::text[]`;
    [state] = await lang.fillStates(db.sql as never, await pistas());
    expect(state!.problems).toContain('part 1: no stored day has its profile chip confed:UEFA in every language');
    expect([lang.isStuck(state!), state!.toOrder]).toEqual([true, []]);
  });

  it('days that cannot be filled are told and take no place from the days after them', async () => {
    const ids = await store();
    const days = await lang.daysWithGaps(db.sql as never, DAY);
    expect((await lang.fillStates(db.sql as never, days, 1)).map((s) => s.day.game)).toEqual(['pistas']);
    // The ten rounds of the first day have had their three tries.
    for (const { id } of ids.slice(5, 15)) for (let i = 0; i < 3; i++) await db.sql`INSERT INTO harness.jobs (kind, agent_slug, day_round_id, status, input) VALUES ('round_localize', 'localizer', ${id}, 'failed', '{"stored": true}')`;
    const states = await lang.fillStates(db.sql as never, days, 1);
    expect(states.map((s) => [s.day.game, lang.isStuck(s), s.toOrder.length, s.problems.length])).toEqual([['pistas', true, 0, 10], ['ultimo', false, 5, 0]]);
  });

  it('a waiting round without a language is sent back, never stored; after three tries a person is told', async () => {
    const id = await round('ultimo', 900, listOf(9), 'ready');
    await db.sql`INSERT INTO harness.policies (key, value, note) VALUES ('days.ultimo.store', 'true', 't') ON CONFLICT (key) DO UPDATE SET value = 'true'`;
    await dayBuilder.runDue();
    expect((await db.sql`SELECT status FROM harness.day_rounds WHERE id = ${id}`)[0]!.status).toBe('checked');
    expect((await db.sql`SELECT kind, agent_slug, input FROM harness.jobs WHERE day_round_id = ${id}`)[0]).toEqual({ kind: 'round_localize', agent_slug: 'localizer', input: { fill: NEW } });
    for (let i = 0; i < 2; i++) {
      await db.sql`UPDATE harness.jobs SET status = 'done' WHERE day_round_id = ${id}`;
      await db.sql`UPDATE harness.day_rounds SET status = 'ready' WHERE id = ${id}`;
      await dayBuilder.runDue();
    }
    await db.sql`UPDATE harness.day_rounds SET status = 'ready' WHERE id = ${id}`;
    await dayBuilder.runDue();
    await dayBuilder.runDue();
    expect((await db.sql`SELECT count(*)::int AS n FROM harness.jobs WHERE day_round_id = ${id}`)[0]!.n).toBe(3);
    const said = (await db.sql<Array<{ message: string }>>`SELECT message FROM harness.events WHERE level = 'warn' ORDER BY id`).map((e) => e.message);
    expect(said.filter((m) => m.includes('still not in every language'))).toEqual(['ultimo: still not in every language after 3 tries, no day is stored with them: rounds 900 (it, id, ar)']);
  });
});
