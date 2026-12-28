import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import '../setup.js';
import { AGENT_AI, gameRows, type Duty, type DutyKey, type GameRow } from '../../src/modules/games/game-table.js';

const { newGameKeys } = await import('../../src/modules/games/new-games.js');
const { ROOM_GAMES } = await import('../../src/modules/room/room.types.js');
const { DUEL_GAMES } = await import('../../src/modules/duel/duel.types.js');
const { PLAY_GAME_SLUGS } = await import('../../src/modules/play/play.games.js');
const { REPORT_GAMES } = await import('../../src/modules/game-reports/game-reports.schemas.js');
const { DAILY_CHALLENGE_DEFINITIONS } = await import('../../src/modules/daily-challenges/daily-challenges.definitions.js');
const { GAMES } = await import('../../src/modules/harness/harness.games.js');
const { GAME_CHECKS } = await import('../../src/modules/harness/harness.game-checks.js');
const { GAME_SHELVES, TYPE_NAMES } = await import('../../src/modules/harness/harness.game-shelves.js');
const { MAKERS, ROUTES } = await import('../../src/modules/harness/harness.flow.js');
const { makerInfo } = await import('../../src/modules/harness/harness.makers.list.js');
const { REMADE_GAMES } = await import('../../src/modules/harness/harness.days.remake.js');
const { DRAWN_GAMES } = await import('../../src/modules/harness/harness.days.drawn.js');
const { DAILY_GAMES } = await import('../../src/modules/harness/harness.runway.js');
const { TYPE_KINDS } = await import('../../src/modules/harness/harness.daily-types.rules.js');
const { READ_PLACES } = await import('../../src/modules/harness/harness.quality-rules.js');

type Row = GameRow & { key: string };

/** What is still open. Only the ids stand here, because this repository is public. Once a duty is done its id goes to CLOSED and is never used again; never add one without asking. */
const CLOSED = ['G02', 'G05', 'G06', 'G07', 'G25', 'G26', 'G31', 'G33', 'G63'];
const OPEN = Array.from({ length: 65 }, (_, i) => `G${String(i + 1).padStart(2, '0')}`).filter((id) => !CLOSED.includes(id));

/** Tables that end like those of a game and belong to none. */
const NOT_A_GAME = new Set([
  'card_pipeline_runs', 'content_check_runs', 'content_gap_days', 'football_grid_answer_runs', 'import_runs', 'llm_generation_runs', 'partner_quota_days', 'ranked_coin_days', 'reward_days', 'reward_freeze_days',
  'season_award_runs', 'season_close_runs', 'streak_cover_days', 'streak_days', 'wl_question_runs',
]);

/** Nobody works on these. A game that joins them loses all its duties, so it has to be written here as well. */
const OFF_ROWS = [
  'last-answer', 'squad-spin', 'free-kicks', 'road-to-goal', 'trivia-mines', 'true-false', 'higher-lower', 'imposter', 'football-logic', 'put-in-order', 'clues', 'fifa-cards', 'football-chess', 'old-kickoff',
  'friendly-kickoff', 'weekend-league', 'partner-games', 'duels', 'daily-challenges',
];

const DUTIES: Record<DutyKey, { lacks: string; how: string }> = {
  writer: { lacks: 'nobody who makes its content', how: 'Name the maker' },
  facts: { lacks: 'no second checker of its facts', how: 'Name an agent with another AI than the writer’s, or the test and the records it is drawn from' },
  sense: { lacks: 'nobody who looks whether the whole thing makes sense', how: 'Name one AI or a person' },
  languages: { lacks: 'nothing that asks for all twelve languages', how: 'Say where it is checked' },
  refill: { lacks: 'nothing that makes more before it runs out', how: 'Name the maker' },
  alarm: { lacks: 'no alarm', how: 'Say who tells us when nothing comes any more' },
  page: { lacks: 'no page in HQ', how: 'Add it to HQ’s lists of games and shelves' },
  reports: { lacks: 'no place for what players report', how: 'Add it to REPORT_GAMES' },
  typed: { lacks: 'nobody who reads its refused answers again', how: 'Add it to the daily check, or say why nothing is typed' },
  undo: { lacks: 'no way to take something wrong out', how: 'Say where it is done' },
  stuck: { lacks: 'nothing that ends a match nobody can end', how: 'Name the sweeper' },
};
const KEYS = Object.keys(DUTIES) as DutyKey[];

/** What HQ's own lists say of a duty: true or false, whatever the row claims. */
const LISTS: Partial<Record<DutyKey, (row: Row) => boolean>> = {
  sense: ({ ids }) => MAKERS.some((m) => m.steps.some((s) => s.kinds.includes('day_judge') && s.games?.includes(ids.hq ?? ''))) || READ_PLACES.some((p) => (p.game === ids.hq && !p.group) || (p.game === 'daily-challenges' && !!ids.kind && p.group === ids.kind)),
  page: ({ ids }) => (!!ids.hq && GAMES.some((g) => g.key === ids.hq) && !!GAME_SHELVES[ids.hq]?.length) || (!!ids.kind && ids.kind in TYPE_NAMES),
  reports: ({ ids }) => !!ids.reports?.length && ids.reports.every((r) => (REPORT_GAMES as readonly string[]).includes(r)),
  typed: ({ ids }) => !!ids.typed?.length && ids.typed.every((t) => Object.values(GAME_CHECKS).some((c) => c.typed?.includes(t))),
  undo: ({ ids }) => (REMADE_GAMES as readonly string[]).includes(ids.hq ?? ''),
};
/** Makers that work for the games on a list of theirs: being a maker is not enough, the game has to be on it. */
const WORKS_FOR: Readonly<Record<string, { list: string; has: (row: Row) => boolean }>> = {
  draw: { list: 'DRAWN_GAMES', has: ({ ids }) => (ids.hq ?? '') in DRAWN_GAMES },
  types: { list: 'TYPE_KINDS', has: ({ ids }) => (ids.kind ?? '') in TYPE_KINDS },
  // Its script is not in this repository. Kick Off has no days: the script counts its questions.
  'stock-alarm': { list: 'DAILY_GAMES', has: ({ ids }) => ids.hq === 'zone-match' || DAILY_GAMES.some((g) => g.key === ids.hq && ids.tables?.includes(g.table)) },
};
/** Who works for a game on HQ's map. Money Drop asks from the question bank, the other kinds of the daily set have their own maker. */
const routesOf = ({ ids }: Row) => ROUTES[ids.kind === 'mcq_single' ? 'party-quiz' : ids.hq ?? (ids.kind ? 'daily-challenges' : '')]?.routes ?? [];
function idle(row: Row, key: DutyKey, id: string): string | null {
  if (WORKS_FOR[id]) return WORKS_FOR[id].has(row) ? null : `it is not in ${WORKS_FOR[id].list}, the list “${id}” works from`;
  const onMap = MAKERS.find((m) => m.key === id);
  if (onMap) return !routesOf(row).some((r) => r.maker === id) ? `“${id}” does not work for it on HQ’s map (ROUTES)` : key === 'writer' && onMap.onlyAnswers ? `“${id}” only adds answers to what is there` : null;
  return makerInfo(id)?.games.includes(row.name) ? null : `“${id}” does not name it among its games`;
}
/** The agents of the makers that work for it. What was taken from another game was checked there. */
const worksFor = (row: Row, agent: string): boolean => routesOf(row).some((r) => r.maker === 'share' || MAKERS.some((m) => m.key === r.maker && m.steps.some((s) => s.agent === agent || s.with?.includes(agent))));

/** Here an open duty is closed as soon as the list names the game. A report needs more than the button, so it is not among them. */
const CLOSES: readonly DutyKey[] = ['sense', 'page', 'typed', 'undo'];

const agentsThere = new Set(MAKERS.flatMap((m) => m.steps.flatMap((s) => [s.agent, ...(s.with ?? [])])));
const aiOf = (agent: string): string | undefined => AGENT_AI[agent];

/** Why what the row says of a duty is not so; null when it is. */
function wrong(row: Row, key: DutyKey, duty: Duty): string | null {
  switch (duty.by) {
    case 'maker': {
      if (!MAKERS.some((m) => m.key === duty.id) && !makerInfo(duty.id)) return `HQ knows no maker “${duty.id}”`;
      return idle(row, key, duty.id);
    }
    case 'agents': {
      const unknown = [...duty.agents, ...(duty.writer ? [duty.writer] : [])].find((a) => !agentsThere.has(a));
      if (unknown) return `HQ knows no agent “${unknown}”`;
      if (duty.agents.length === 0) return 'it names nobody';
      const stranger = duty.agents.find((a) => !worksFor(row, a));
      if (stranger) return `“${stranger}” does no work for it on HQ’s map`;
      if (key !== 'facts') return null;
      const ais = new Set([...duty.agents, ...(duty.writer ? [duty.writer] : [])].map(aiOf));
      if (ais.has(undefined)) return 'AGENT_AI does not say whose AI one of its agents is';
      const others = duty.agents.filter((a) => !duty.writer || aiOf(a) !== aiOf(duty.writer));
      return ais.size > 1 && others.length ? null : 'its writer and its checkers are all the same AI';
    }
    case 'code': return /^tests\/.+\.test\.ts$/.test(duty.test) && existsSync(duty.test) && duty.source ? null : `there is no test ${duty.test}`;
    case 'place': {
      const [file, text] = [duty.at.slice(0, duty.at.indexOf('#')), duty.at.slice(duty.at.indexOf('#') + 1)];
      return existsSync(file!) && text && readFileSync(file!, 'utf8').includes(text) ? null : `“${text}” is not in ${file}`;
    }
    case 'person': return duty.does ? null : 'it does not say what the person does';
    case 'listed': return LISTS[key]?.(row) ? null : 'HQ’s own list does not name it';
    case 'nobody': return !duty.because ? 'it does not say why nobody is needed' : key === 'stuck' && row.ids.room ? 'people wait for each other in its rooms' : null;
    case 'open': return null;
  }
}

/** Everything that is wrong with a row, each in one sentence. */
function troubles(row: Row, open: readonly string[] = OPEN): string[] {
  if (row.off) return row.duties ? [`${row.name} is off the Play page, so it has no duties. Take out one of the two.`] : [];
  return KEYS.flatMap((key) => {
    const duty = row.duties?.[key];
    const lacks = `${row.name} has ${DUTIES[key].lacks}.`;
    if (!duty || (duty.by === 'open' && !open.includes(duty.id))) return [`${lacks} ${DUTIES[key].how}.`];
    if (duty.by === 'open') return CLOSES.includes(key) && LISTS[key]!(row) ? [`${row.name}: ${duty.id} is done. Write “listed” in its row and put ${duty.id} in CLOSED.`] : [];
    const no = wrong(row, key, duty);
    return no ? [`${lacks} Its row says otherwise, but ${no}.`] : [];
  });
}

/** The open ids that stand in no row, or in two. */
function stale(rows: readonly Row[], open: readonly string[]): string[] {
  const used = rows.flatMap((r) => Object.values(r.duties ?? {}).flatMap((d: Duty) => (d.by === 'open' ? [d.id] : [])));
  return [
    ...open.filter((id) => !used.includes(id)).map((id) => `${id} is open in no row any more, so put it in CLOSED.`),
    ...used.filter((id, i) => used.indexOf(id) !== i).map((id) => `${id} stands for two things.`),
  ];
}

/** How the routes of a game look: something is started there. */
const STARTS = /createDailyGameRouter\(|\.post\(\s*'\/(?:start|spin|rounds?|sessions?)\b/;
/** Every name under which something can be played, and the list it is in. A game started in another way than all others is not seen here. */
function playable(): Array<{ id: string; list: string; field: keyof GameRow['ids'] }> {
  const of = (ids: Iterable<string>, list: string, field: keyof GameRow['ids']) => [...ids].map((id) => ({ id, list, field }));
  const tables = readdirSync('supabase/migrations').filter((f) => f.endsWith('.sql')).flatMap((f) =>
    [...readFileSync(`supabase/migrations/${f}`, 'utf8').matchAll(/CREATE TABLE\s+(?:IF NOT EXISTS\s+)?(?:(\w+)\.)?([a-z0-9_]+_(?:days|runs)(?:_%1\$s)?)\b/gi)]
      .filter((m) => !m[1] || m[1] === 'public').map((m) => m[2]!.replace('%1$s', '*'))
      .concat([...readFileSync(`supabase/migrations/${f}`, 'utf8').matchAll(/^SELECT harness\.add_daily_game\('([a-z0-9-]+)'/gm)].flatMap((m) => ['days', 'runs'].map((t) => `${m[1]!.replaceAll('-', '_')}_${t}`))));
  const mounts = readFileSync('src/http/routes/index.ts', 'utf8');
  const files = new Map([...mounts.matchAll(/import \{ (\w+) \} from '\.\/([\w.-]+)\.js'/g)].map((m) => [m[1]!, `src/http/routes/${m[2]}.ts`]));
  const played = [...mounts.matchAll(/router\.use\('\/api\/v1\/([a-z0-9-]+)', (\w+)\)/g)].filter(([, , routes]) => files.has(routes!) && STARTS.test(readFileSync(files.get(routes!)!, 'utf8'))).map((m) => m[1]!);
  return [
    ...of([...played.filter((p) => p !== 'guest'), ...newGameKeys], 'the routes', 'hq'),
    ...of(ROOM_GAMES, 'ROOM_GAMES', 'room'), ...of(DUEL_GAMES, 'DUEL_GAMES', 'duel'), ...of(Object.keys(DAILY_CHALLENGE_DEFINITIONS), 'the daily challenges', 'daily'), ...of(PLAY_GAME_SLUGS, 'PLAY_GAME_SLUGS', 'cards'),
    ...of(REPORT_GAMES, 'REPORT_GAMES', 'reports'), ...of(GAMES.map((g) => g.key), 'GAMES', 'hq'), ...of(new Set(tables.filter((t) => !NOT_A_GAME.has(t))), 'the migrations', 'tables'),
  ];
}
const names = (row: Row, field: keyof GameRow['ids']): readonly string[] => [row.ids[field] ?? []].flat();
const homeless = (rows: readonly Row[], found = playable()): string[] =>
  found.filter(({ id, field }) => !rows.some((r) => names(r, field).includes(id))).map(({ id, list }) => `“${id}” is in ${list}, but no game in game-table.ts has it. Give the game its row.`);
/** Names in a row that no list knows, so a game that was taken away takes its row with it. */
const unknown = (rows: readonly Row[], found = playable()): string[] =>
  rows.flatMap((r) => (['room', 'duel', 'daily', 'cards', 'reports', 'hq', 'tables'] as const).flatMap((field) =>
    names(r, field).filter((id) => !found.some((f) => f.field === field && f.id === id)).map((id) => `${r.name} is called “${id}” in game-table.ts (${field}), but nothing else calls it that.`)));

const moonBall = (duties: Partial<Record<DutyKey, Duty>> = {}): Row => {
  const like = gameRows().find((r) => r.key === 'connections')!;
  return { key: 'moon-ball', name: 'Moon Ball', ids: like.ids, duties: { ...like.duties, ...duties } as Row['duties'] };
};

describe('the table of games', () => {
  it('has a row for everything that can be played', () => {
    expect(homeless(gameRows())).toEqual([]);
    expect(unknown(gameRows())).toEqual([]);
  });

  it('says for every game on the Play page who does what', () => {
    expect(gameRows().flatMap((r) => troubles(r))).toEqual([]);
  });

  it('leaves nobody without duties but the games written down here', () => {
    expect(gameRows().filter((r) => r.off).map((r) => r.key).sort()).toEqual([...OFF_ROWS].sort());
  });

  it('keeps no open id that is done', () => {
    expect(stale(gameRows(), OPEN)).toEqual([]);
  });

  it('gives one name to one game, but for the shared flag of the daily challenges', () => {
    const all = gameRows().flatMap((r) => (['room', 'duel', 'daily', 'cards', 'hq', 'kind', 'tables', 'typed'] as const).flatMap((f) => names(r, f).map((id) => `${f}:${id}`)));
    expect(all.filter((id, i) => all.indexOf(id) !== i)).toEqual([]);
  });
});

describe('what it says about a game that was forgotten', () => {
  it('that it can be played and has no row', () => {
    expect(homeless(gameRows(), [{ id: 'moon_ball', list: 'ROOM_GAMES', field: 'room' }])).toEqual(['“moon_ball” is in ROOM_GAMES, but no game in game-table.ts has it. Give the game its row.']);
    const without = gameRows().filter((r) => r.key !== 'football-treble');
    expect(homeless(without)).toHaveLength(3);
  });

  it('that a duty is not filled, or waits under an id nobody allowed', () => {
    expect(troubles(moonBall())).toEqual([]);
    const lacks = ['Moon Ball has no second checker of its facts. Name an agent with another AI than the writer’s, or the test and the records it is drawn from.'];
    expect(troubles(moonBall({ facts: undefined }))).toEqual(lacks);
    expect(troubles(moonBall({ facts: { by: 'open', id: 'G99' } }))).toEqual(lacks);
  });

  it('that a filled duty points at nothing', () => {
    const says = (duties: Partial<Record<DutyKey, Duty>>) => troubles(moonBall(duties)).join();
    expect(says({ writer: { by: 'maker', id: 'moon-maker' } })).toContain('HQ knows no maker “moon-maker”');
    const elsewhere = { ...moonBall(), ids: { ...moonBall().ids, hq: 'comet-ball' } };
    expect(troubles(elsewhere).join()).toContain('Moon Ball has no alarm. Its row says otherwise, but it is not in DAILY_GAMES');
    expect(troubles(elsewhere).join()).toContain('it is not in DRAWN_GAMES');
    expect(says({ sense: { by: 'agents', agents: ['moon-reader'] } })).toContain('HQ knows no agent “moon-reader”');
    expect(says({ sense: { by: 'agents', agents: [] } })).toContain('it names nobody');
    expect(says({ sense: { by: 'agents', agents: ['goal-looker'] } })).toContain('“goal-looker” does no work for it on HQ’s map');
    expect(says({ writer: { by: 'maker', id: 'goals' } })).toContain('“goals” does not work for it on HQ’s map');
    expect(says({ writer: { by: 'maker', id: 'sky-shot-builder' } })).toContain('does not name it among its games');
    expect(says({ facts: { by: 'code', test: 'src/modules/games/game-table.ts', source: 'moon records' } })).toContain('there is no test');
    expect(says({ facts: { by: 'code', test: 'tests/moon.test.ts', source: 'moon records' } })).toContain('there is no test tests/moon.test.ts');
    expect(says({ languages: { by: 'place', at: 'src/main.ts#moon languages' } })).toContain('“moon languages” is not in src/main.ts');
    expect(says({ stuck: { by: 'nobody', because: 'it is short' } })).toContain('people wait for each other');
  });

  it('that writer and checkers are the same AI', () => {
    expect(troubles(moonBall({ facts: { by: 'agents', agents: ['day-judge'], writer: 'question-maker' } })).join()).toContain('all the same AI');
    expect(troubles(moonBall({ facts: { by: 'agents', agents: ['day-judge'], writer: 'quality-judge' } }))).toEqual([]);
  });

  it('that an open id is done', () => {
    expect(troubles(moonBall({ page: { by: 'open', id: 'G01' } }))).toEqual(['Moon Ball: G01 is done. Write “listed” in its row and put G01 in CLOSED.']);
    expect(stale([moonBall({ page: { by: 'open', id: 'G01' } })], ['G01', 'G02'])).toEqual(['G02 is open in no row any more, so put it in CLOSED.']);
  });
});
