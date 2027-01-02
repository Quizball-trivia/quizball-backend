import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import '../setup.js';
import { AGENT_AI, gameRows, type Duty, type DutyKey, type GameRow } from '../../src/modules/games/game-table.js';
import { executableMigrationTables, hasCodeText, namesThere, runFactsTests, type FactsTestRef } from './check-helpers.js';

const { newGameKeys } = await import('../../src/modules/games/new-games.js');
const { ROOM_GAMES, ROOM_LOCALES } = await import('../../src/modules/room/room.types.js');
const { DUEL_GAMES } = await import('../../src/modules/duel/duel.types.js');
const { DAILY_RUN_TABLES, PLAY_GAME_SLUGS } = await import('../../src/modules/play/play.games.js');
const { REPORT_GAMES } = await import('../../src/modules/game-reports/game-reports.schemas.js');
const { DAILY_CHALLENGE_DEFINITIONS } = await import('../../src/modules/daily-challenges/daily-challenges.definitions.js');
const { GAMES } = await import('../../src/modules/harness/harness.games.js');
const { GAME_CHECKS } = await import('../../src/modules/harness/harness.game-checks.js');
const { GAME_SHELVES, TYPE_NAMES } = await import('../../src/modules/harness/harness.game-shelves.js');
const { MAKERS, ROUTES } = await import('../../src/modules/harness/harness.flow.js');
const { makerInfo } = await import('../../src/modules/harness/harness.makers.list.js');
const { canRemake } = await import('../../src/modules/harness/harness.days.hurt.js');
const { REMADE_GAMES } = await import('../../src/modules/harness/harness.days.remake.js');
const { DRAWN_GAMES, makerOf } = await import('../../src/modules/harness/harness.days.drawn.js');
const { DAILY_GAMES } = await import('../../src/modules/harness/harness.runway.js');
const { TYPE_KINDS } = await import('../../src/modules/harness/harness.daily-types.rules.js');
const { DAY_GAMES } = await import('../../src/modules/harness/harness.days.js');
const { LANGS } = await import('../../src/modules/harness/harness.days.facts.js');
const { DAY_LOCALES } = await import('../../src/modules/harness/harness.days.languages.js');
const { ADDED_LOCALES } = await import('../../src/modules/harness/harness.days.minuto.js');
const { CARD_LOCALES } = await import('../../src/modules/daily-challenges/card-detective.words.js');
const { TENABLE_LOCALES } = await import('../../src/modules/tenable/tenable.content.js');
const { DUAL_IDENTITY_RUN_TABLES } = await import('../../src/modules/admin-stats/admin-stats.repo.js');
const { REPORTS_REACH } = await import('../../src/modules/game-reports/game-reports.resolver.js');
const { PRACTICE_GAMES } = await import('../../src/modules/practice-questions/practice-questions.js');
const { READ_PLACES } = await import('../../src/modules/harness/harness.quality-rules.js');

type Row = GameRow & { key: string };

/**
 * What is still open on this branch (G01..G72). Only the ids stand here, because this repository is public.
 * Once a duty is genuinely done its id goes to CLOSED and is never reused; never add one without asking.
 */
const CLOSED = [
  'G02', 'G03', 'G04', 'G05', 'G06', 'G07', 'G08', 'G09', 'G10', 'G11', 'G12', 'G13', 'G14', 'G15', 'G16',
  'G17', 'G18', 'G19', 'G20', 'G23', 'G25', 'G26', 'G27', 'G28', 'G29', 'G30', 'G31', 'G32', 'G33', 'G34', 'G35', 'G36', 'G37', 'G38', 'G39',
  'G40', 'G41', 'G42', 'G43', 'G44', 'G45', 'G46', 'G47', 'G48', 'G49', 'G50', 'G51', 'G52', 'G53', 'G54', 'G55', 'G56',
  'G57', 'G58', 'G59', 'G60', 'G61', 'G62', 'G63', 'G64', 'G65', 'G69', 'G72',
];
const OPEN = Array.from({ length: 72 }, (_, i) => `G${String(i + 1).padStart(2, '0')}`).filter((id) => !CLOSED.includes(id));

/** Tables that end like those of a game and belong to none. */
const NOT_A_GAME = new Set([
  'card_pipeline_runs', 'content_check_runs', 'content_gap_days', 'daily_country_days', 'football_grid_answer_runs', 'import_runs', 'llm_generation_runs', 'partner_quota_days', 'ranked_coin_days', 'reward_days', 'reward_freeze_days',
  'season_award_runs', 'season_close_runs', 'streak_cover_days', 'streak_days', 'wl_question_runs',
]);

/** Nobody works on these. A game that joins them loses all its duties, so it has to be written here as well. */
const OFF_ROWS = [
  'last-answer', 'squad-spin', 'free-kicks', 'road-to-goal', 'trivia-mines', 'true-false', 'higher-lower', 'imposter', 'football-logic', 'put-in-order', 'clues', 'fifa-cards', 'football-chess', 'old-kickoff',
  'friendly-kickoff', 'weekend-league', 'partner-games', 'duels', 'daily-challenges',
];

/** Pre-existing room modes on origin/main not yet wired in GAMES (tracked separately from the empty new-game registry). */
const PREEXISTING_UNCOUNTED_ROOMS = new Set(['room_buscaminas', 'room_pistas', 'room_minuto', 'room_countdown', 'room_career_path']);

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

/**
 * A step on HQ's map is there to be shown, and nothing starts from it. It counts only for a game whose days the code itself hands
 * to the Day Judge: a day maker does before it stores them, and the reader of Codenames boards once they are stored.
 */
const handedToJudge = (game: string): boolean => !!makerOf(game) || game === 'codenames';
const readOnMap = (makers: ReadonlyArray<{ steps: ReadonlyArray<{ kinds: readonly string[]; games?: readonly string[] }> }>, game: string): boolean =>
  handedToJudge(game) && makers.some((m) => m.steps.some((s) => s.kinds.includes('day_judge') && s.games?.includes(game)));

/** What HQ's own lists say of a duty: true or false, whatever the row claims. */
const LISTS: Partial<Record<DutyKey, (row: Row) => boolean>> = {
  sense: ({ ids }) => readOnMap(MAKERS, ids.hq ?? '') || READ_PLACES.some((p) => (p.game === ids.hq && !p.group) || (p.game === 'daily-challenges' && !!ids.kind && p.group === ids.kind)),
  page: ({ ids }) => (!!ids.hq && GAMES.some((g) => g.key === ids.hq) && !!GAME_SHELVES[ids.hq]?.length) || (!!ids.kind && ids.kind in TYPE_NAMES),
  // The button alone is not enough: what is reported has to be found again.
  reports: ({ ids }) => !!ids.reports?.length && ids.reports.every((r) => (REPORT_GAMES as readonly string[]).includes(r)
    && (ids.tables && r === ids.hq ? REPORTS_REACH.daily.has(r) : REPORTS_REACH.match.has(r) || REPORTS_REACH.solo.has(r) || r.replaceAll('-', '_') === ids.room)),
  typed: ({ ids }) => !!ids.typed?.length && ids.typed.every((t) => GAME_CHECKS[ids.hq ?? 'daily-challenges']?.typed?.includes(t)),
  undo: ({ ids }) => canRemake(ids.hq ?? '') || (REMADE_GAMES as readonly string[]).includes(ids.hq ?? ''),
};
/** Makers that work for the games on a list of theirs: being a maker is not enough, the game has to be on it. */
const WORKS_FOR: Readonly<Record<string, { list: string; has: (row: Row) => boolean }>> = {
  days: { list: 'DAY_GAMES', has: ({ ids }) => (ids.hq ?? '') in DAY_GAMES },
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
/** Whose questions a game takes over, which were written and checked there. */
const TAKES_FROM: Readonly<Record<string, string>> = { aproximado: 'zone-match', orshabatoba: 'party-quiz' };
/** What the agents do in the makers that work for it. */
const stepsFor = (row: Row) => [...routesOf(row), ...(ROUTES[TAKES_FROM[row.ids.hq ?? ''] ?? '']?.routes ?? [])]
  .flatMap((r) => MAKERS.find((m) => m.key === r.maker)?.steps ?? []).filter((s) => !s.games || s.games.includes(row.ids.hq ?? ''))
  .filter((s) => !s.kinds.includes('day_judge') || handedToJudge(row.ids.hq ?? ''));
const worksFor = (row: Row, agent: string): boolean => stepsFor(row).some((s) => s.agent === agent || s.with?.includes(agent));
const WRITES = ['make', 'content_write', 'round_write', 'goal_draw'];
const writersOf = (row: Row): string[] => stepsFor(row).filter((s) => s.kinds.some((k) => WRITES.includes(k))).map((s) => s.agent);
/** Makers that hold what is in the game against the records. */
const COMPARES = ['auction-keeper-prod', 'fact-verify'];

/** Here an open duty is closed as soon as the list names the game. A report needs more than the button, so it is not among them. */
const CLOSES: readonly DutyKey[] = ['sense', 'page', 'typed', 'undo'];

const agentsThere = new Set(MAKERS.flatMap((m) => m.steps.flatMap((s) => [s.agent, ...(s.with ?? [])])));
const aiOf = (agent: string): string | undefined => AGENT_AI[agent];

type ReadFn = (file: string) => string | null;

/** A name, as one would write it to point at a function or a constant; anything else is a quoted piece of code. */
const A_NAME = /^(?:export )?(?:async )?(?:function |const )?([A-Za-z_]\w*)\(?$/;
/** So short a piece of code says nothing. */
const LEAST_CODE = 12;

/**
 * `file#text`: null when the file has, outside its comments, the function or constant that is named, or the piece of code that is quoted.
 * What this does not prove: a quoted piece of code is only looked for, not understood (`return null;` with twelve letters would pass),
 * and no check shows that what is named really does the duty.
 */
function notIn(at: string, read?: ReadFn): string | null {
  const hash = at.indexOf('#');
  const [file, text] = hash >= 0 ? [at.slice(0, hash), at.slice(hash + 1)] : [at, ''];
  if (!hasCodeText(file, text, read)) return `“${text}” is not in ${file}`;
  const name = A_NAME.exec(text)?.[1];
  if (name) return namesThere(file, name, read) ? null : `${file} declares and takes in no function or constant “${name}”`;
  return text.length >= LEAST_CODE ? null : `“${text}” is too little code to mean anything`;
}

/**
 * Duties nobody has to do, or a person does: no code can check that, so each is written down here as well. A new one fails until
 * somebody adds it, and its reason stands in its row of the table. Not the games of new-games.ts: theirs follow from what each
 * declares about itself there (`typed`, `clocked`).
 */
const EXCUSED = [
  'auction.sense', 'auction.typed', 'closest-wins.typed', 'codenames.typed', 'connections.typed', 'daily-tic-tac-toe.stuck', 'draft.languages', 'draft.sense', 'draft.typed',
  'football-treble.typed', 'guess-the-goal.stuck', 'guess-the-goal.typed', 'horserace.sense', 'horserace.typed', 'kick-off.typed', 'minesweeper.typed', 'monday-show.languages',
  'monday-show.reports', 'monday-show.sense', 'money-drop.typed', 'name-chain.languages', 'name-chain.sense', 'odd-one-out.typed', 'party-quiz.typed', 'sky-shot.stuck',
  'tic-tac-toe.refill', 'what-minute.typed',
];
const excused = (rows: readonly Row[]): string[] =>
  rows.filter((r) => !(newGameKeys as readonly string[]).includes(r.key)).flatMap((r) => Object.entries(r.duties ?? {}).flatMap(([key, d]: [string, Duty]) => (d.by === 'nobody' || d.by === 'person' ? [`${r.key}.${key}`] : []))).sort();

/** `file#title`: parses a test reference, or returns an error sentence if malformed. */
function parseTestRef(ref: string): FactsTestRef | string {
  if (!/^tests\/.+\.test\.ts#./.test(ref)) return `there is no test ${ref}`;
  const hash = ref.indexOf('#');
  return { file: ref.slice(0, hash), title: ref.slice(hash + 1) };
}

/**
 * Verifies a `code(file#title, source)` duty. When `executed` is provided, uses the live Vitest execution map;
 * otherwise runs Vitest directly on the referenced file and title.
 */
function checkCodeTest(ref: string, executed?: ReadonlyMap<string, string | null>): string | null {
  const parsed = parseTestRef(ref);
  if (typeof parsed === 'string') return parsed;
  if (executed && executed.has(ref)) return executed.get(ref) ?? null;
  const res = runFactsTests([parsed]);
  return res.failures.get(ref) ?? null;
}

/** Why what the row says of a duty is not so; null when it is. */
function wrong(row: Row, key: DutyKey, duty: Duty, read?: ReadFn, executed?: ReadonlyMap<string, string | null>): string | null {
  switch (duty.by) {
    case 'maker': {
      if (!MAKERS.some((m) => m.key === duty.id) && !makerInfo(duty.id)) return `HQ knows no maker “${duty.id}”`;
      if (key === 'facts' && !COMPARES.includes(duty.id)) return `“${duty.id}” compares nothing with the records`;
      return idle(row, key, duty.id);
    }
    case 'agents': {
      const unknown = [...duty.agents, ...(duty.writer ? [duty.writer] : [])].find((a) => !agentsThere.has(a));
      if (unknown) return `HQ knows no agent “${unknown}”`;
      if (duty.agents.length === 0) return 'it names nobody';
      const stranger = duty.agents.find((a) => !worksFor(row, a));
      if (stranger) return `“${stranger}” does no work for it on HQ’s map`;
      if (key !== 'facts') return null;
      const writers = writersOf(row);
      if (duty.writer ? !writers.includes(duty.writer) : writers.length > 0) return `it is written by ${writers.map((w) => `“${w}”`).join(', ') || 'no agent'}, and the row says ${duty.writer ? `“${duty.writer}”` : 'nothing of it'}`;
      const ais = new Set([...duty.agents, ...(duty.writer ? [duty.writer] : [])].map(aiOf));
      if (ais.has(undefined)) return 'AGENT_AI does not say whose AI one of its agents is';
      const others = duty.agents.filter((a) => !duty.writer || aiOf(a) !== aiOf(duty.writer));
      return ais.size > 1 && others.length ? null : 'its writer and its checkers are all the same AI';
    }
    case 'code': return !duty.source ? 'it does not say which records' : checkCodeTest(duty.test, executed);
    case 'place': return notIn(duty.at, read);
    case 'person': return duty.does ? null : 'it does not say what the person does';
    case 'listed': return LISTS[key]?.(row) ? null : 'HQ’s own list does not name it';
    case 'nobody': return !duty.because ? 'it does not say why nobody is needed' : key === 'stuck' && row.ids.room ? 'people wait for each other in its rooms' : null;
    case 'open': return null;
  }
}

/** Runs every `code(...)` facts test across `rows` once in Vitest (with `expect.hasAssertions()`), returning per-ref error or null. */
function executeAllCodeTests(rows: readonly Row[]): Map<string, string | null> {
  const refs: FactsTestRef[] = [];
  for (const row of rows) {
    if (row.off || !row.duties) continue;
    for (const key of KEYS) {
      const duty = row.duties[key];
      if (duty?.by === 'code') {
        const parsed = parseTestRef(duty.test);
        if (typeof parsed !== 'string') refs.push(parsed);
      }
    }
  }
  const res = runFactsTests(refs);
  const map = new Map<string, string | null>();
  for (const ref of refs) {
    const k = `${ref.file}#${ref.title}`;
    map.set(k, res.failures.get(k) ?? null);
  }
  return map;
}

/** Everything that is wrong with a row, each in one sentence. */
function troubles(row: Row, open: readonly string[] = OPEN, read?: ReadFn, executed?: ReadonlyMap<string, string | null>): string[] {
  if (row.off) return row.duties ? [`${row.name} is off the Play page, so it has no duties. Take out one of the two.`] : [];
  return KEYS.flatMap((key) => {
    const duty = row.duties?.[key];
    const lacks = `${row.name} has ${DUTIES[key].lacks}.`;
    if (!duty || (duty.by === 'open' && !open.includes(duty.id))) return [`${lacks} ${DUTIES[key].how}.`];
    if (duty.by === 'open') return CLOSES.includes(key) && LISTS[key]!(row) ? [`${row.name}: ${duty.id} is done. Write “listed” in its row and put ${duty.id} in CLOSED.`] : [];
    const no = wrong(row, key, duty, read, executed);
    return no ? [`${lacks} Its row says otherwise, but ${no}.`] : [];
  });
}

/** Runs that are in one of the lists below by another way, or have no day. */
const COUNTED_ELSEWHERE: Readonly<Record<string, string>> = { sky_shot_runs: 'its own banner reads the day', draft_free_runs: 'played as often as one likes, it is no day' };
/** Every place where plays are counted, and what is in none of them although it is played. */
function uncounted(row: Row): string[] {
  if (row.off) return [];
  // One without a page in HQ has that as its open duty; from then on it is counted there too.
  const def = GAMES.find((g) => g.key === (row.ids.hq ?? (row.ids.daily ? 'daily-challenges' : '')));
  const runs = [...DUAL_IDENTITY_RUN_TABLES].filter((t) => names(row, 'tables').some((n) => new RegExp(`^${n.replace('*', '[a-z]+')}$`).test(t)));
  const says = (list: string, what: string) => `${row.name}: “${what}” is not in ${list}, so nobody counts it there.`;
  return [
    ...names(row, 'tables').filter((n) => /_runs(_\*)?$/.test(n) && !runs.some((t) => t.startsWith(n.replace('*', '')))).map((n) => says('DUAL_IDENTITY_RUN_TABLES', n)),
    ...runs.filter((t) => !(t in COUNTED_ELSEWHERE)).flatMap((t) => [...(def?.runs?.includes(t) ? [] : [says('GAMES (runs)', t)]), ...(t in DAILY_RUN_TABLES ? [] : [says('DAILY_RUN_TABLES', t)])]),
    ...names(row, 'room').filter((r) => def && !PREEXISTING_UNCOUNTED_ROOMS.has(`room_${r}`) && !def.modes?.includes(`room_${r}`)).map((r) => says('GAMES (modes)', `room_${r}`)),
  ];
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
  const migrationSqls = readdirSync('supabase/migrations').filter((f) => f.endsWith('.sql')).map((f) => readFileSync(`supabase/migrations/${f}`, 'utf8'));
  const tables = executableMigrationTables(migrationSqls);
  const mounts = readFileSync('src/http/routes/index.ts', 'utf8');
  const files = new Map([...mounts.matchAll(/import \{ (\w+) \} from '\.\/([\w.-]+)\.js'/g)].map((m) => [m[1]!, `src/http/routes/${m[2]}.ts`]));
  const played = [...mounts.matchAll(/router\.use\('\/api\/v1\/([a-z0-9-]+)', (\w+)\)/g)].filter(([, , routes]) => files.has(routes!) && STARTS.test(readFileSync(files.get(routes!)!, 'utf8'))).map((m) => m[1]!);
  return [
    ...of([...played.filter((p) => p !== 'guest'), ...newGameKeys], 'the routes', 'hq'),
    ...of(ROOM_GAMES, 'ROOM_GAMES', 'room'), ...of(DUEL_GAMES, 'DUEL_GAMES', 'duel'), ...of(PRACTICE_GAMES, 'PRACTICE_GAMES', 'practice'), ...of(Object.keys(DAILY_CHALLENGE_DEFINITIONS), 'the daily challenges', 'daily'), ...of(PLAY_GAME_SLUGS, 'PLAY_GAME_SLUGS', 'cards'),
    ...of(REPORT_GAMES, 'REPORT_GAMES', 'reports'), ...of(GAMES.map((g) => g.key), 'GAMES', 'hq'), ...of(new Set(tables.filter((t) => !NOT_A_GAME.has(t))), 'the migrations', 'tables'),
  ];
}
const names = (row: Row, field: keyof GameRow['ids']): readonly string[] => [row.ids[field] ?? []].flat();
const homeless = (rows: readonly Row[], found = playable()): string[] =>
  found.filter(({ id, field }) => !rows.some((r) => names(r, field).includes(id))).map(({ id, list }) => `“${id}” is in ${list}, but no game in game-table.ts has it. Give the game its row.`);
/** Names in a row that no list knows, so a game that was taken away takes its row with it. */
const unknown = (rows: readonly Row[], found = playable()): string[] =>
  rows.flatMap((r) => (['room', 'duel', 'daily', 'cards', 'reports', 'hq', 'tables', 'practice'] as const).flatMap((field) =>
    names(r, field).filter((id) => !found.some((f) => f.field === field && f.id === id)).map((id) => `${r.name} is called “${id}” in game-table.ts (${field}), but nothing else calls it that.`)));

const moonBall = (duties: Partial<Record<DutyKey, Duty>> = {}): Row => {
  const like = gameRows().find((r) => r.key === 'connections')!;
  return { key: 'moon-ball', name: 'Moon Ball', ids: like.ids, duties: { ...like.duties, ...duties } as Row['duties'] };
};

// Execute every referenced `code(...)` facts test once via Vitest so `test:games` genuinely runs them all.
const EXECUTED_FACTS = executeAllCodeTests(gameRows());

describe('the table of games', () => {
  it('has a row for everything that can be played', () => {
    expect(homeless(gameRows())).toEqual([]);
    expect(unknown(gameRows())).toEqual([]);
  });

  it('says for every game on the Play page who does what (and runs every named facts test)', () => {
    expect(EXECUTED_FACTS.size).toBeGreaterThanOrEqual(5);
    expect(gameRows().flatMap((r) => troubles(r, OPEN, undefined, EXECUTED_FACTS))).toEqual([]);
  });

  it('leaves nobody without duties but the games written down here', () => {
    expect(gameRows().filter((r) => r.off).map((r) => r.key).sort()).toEqual([...OFF_ROWS].sort());
  });

  it('lets nobody, or a person, stand for a duty only where it is written down here', () => {
    expect(excused(gameRows())).toEqual(EXCUSED);
    expect(excused([{ ...moonBall({ alarm: { by: 'nobody', because: 'it is small' } }), key: 'comet-ball' }])).toContain('comet-ball.alarm');
  });

  it('does not take a game’s name on HQ’s map for somebody reading it', () => {
    const map = [{ steps: [{ kinds: ['day_judge'], games: ['grid-daily', 'tenable', 'codenames'] }] }];
    expect(['grid-daily', 'tenable', 'codenames', 'buscaminas'].map((game) => readOnMap(map, game))).toEqual([false, true, true, false]);
    // Nor by naming the Day Judge in the row.
    const games = MAKERS.find((m) => m.key === 'draw')!.steps[0]!.games!;
    const daily = gameRows().find((r) => r.key === 'daily-tic-tac-toe')!;
    games.push('grid-daily');
    try {
      expect(troubles({ ...daily, duties: { ...daily.duties, sense: { by: 'agents', agents: ['day-judge'] } } as Row['duties'] }, OPEN, undefined, EXECUTED_FACTS).join()).toContain('“day-judge” does no work for it');
    } finally {
      games.pop();
    }
  });

  it('counts everything that is played', () => {
    expect(gameRows().flatMap(uncounted)).toEqual([]);
    const row = moonBall();
    expect(uncounted({ ...row, ids: { ...row.ids, room: 'comet_ball', tables: ['comet_ball_days', 'comet_ball_runs'] } })).toEqual([
      'Moon Ball: “comet_ball_runs” is not in DUAL_IDENTITY_RUN_TABLES, so nobody counts it there.', 'Moon Ball: “room_comet_ball” is not in GAMES (modes), so nobody counts it there.',
    ]);
  });

  it('asks for the same twelve languages everywhere', () => {
    const all = [...ROOM_LOCALES].sort();
    expect(all).toHaveLength(12);
    // A goal comes with four of them.
    for (const list of [LANGS, DAY_LOCALES, CARD_LOCALES, TENABLE_LOCALES, ['en', 'ka', 'es', 'tr', ...ADDED_LOCALES]]) expect([...list].sort()).toEqual(all);
  });

  it('keeps no open id that is done', () => {
    expect(stale(gameRows(), OPEN)).toEqual([]);
  });

  it('gives one name to one game, but for the shared flag of the daily challenges', () => {
    const all = gameRows().flatMap((r) => (['room', 'duel', 'daily', 'cards', 'hq', 'kind', 'tables', 'typed', 'practice'] as const).flatMap((f) => names(r, f).map((id) => `${f}:${id}`)));
    expect(all.filter((id, i) => all.indexOf(id) !== i)).toEqual([]);
  });
});

describe('what it says about a game that was forgotten', () => {
  it('that it can be played and has no row', () => {
    expect(homeless(gameRows(), [{ id: 'moon_ball', list: 'ROOM_GAMES', field: 'room' }])).toEqual(['“moon_ball” is in ROOM_GAMES, but no game in game-table.ts has it. Give the game its row.']);
    const without = gameRows().filter((r) => r.key !== 'football-treble');
    expect(homeless(without)).toHaveLength(5);
  });

  it('that a duty is not filled, or waits under an id nobody allowed', () => {
    expect(troubles(moonBall(), OPEN, undefined, EXECUTED_FACTS)).toEqual([]);
    for (const key of KEYS) {
      const expected = [`Moon Ball has ${DUTIES[key].lacks}. ${DUTIES[key].how}.`];
      expect(troubles(moonBall({ [key]: undefined }), OPEN, undefined, EXECUTED_FACTS), `missing ${key}`).toEqual(expected);
      expect(troubles(moonBall({ [key]: { by: 'open', id: 'G99' } }), OPEN, undefined, EXECUTED_FACTS), `unlisted open ${key}`).toEqual(expected);
    }
  });

  it('that a filled duty points at nothing', () => {
    const says = (duties: Partial<Record<DutyKey, Duty>>, read?: ReadFn) => troubles(moonBall(duties), OPEN, read, EXECUTED_FACTS).join();
    expect(says({ writer: { by: 'maker', id: 'moon-maker' } })).toContain('HQ knows no maker “moon-maker”');
    const elsewhere = { ...moonBall(), ids: { ...moonBall().ids, hq: 'comet-ball' } };
    expect(troubles(elsewhere, OPEN, undefined, EXECUTED_FACTS).join()).toContain('Moon Ball has no alarm. Its row says otherwise, but it is not in DAILY_GAMES');
    expect(troubles(elsewhere, OPEN, undefined, EXECUTED_FACTS).join()).toContain('it is not in DRAWN_GAMES');
    expect(says({ sense: { by: 'agents', agents: ['moon-reader'] } })).toContain('HQ knows no agent “moon-reader”');
    expect(says({ sense: { by: 'agents', agents: [] } })).toContain('it names nobody');
    expect(says({ sense: { by: 'agents', agents: ['goal-looker'] } })).toContain('“goal-looker” does no work for it on HQ’s map');
    expect(says({ writer: { by: 'maker', id: 'goals' } })).toContain('“goals” does not work for it on HQ’s map');
    expect(says({ writer: { by: 'maker', id: 'sky-shot-builder' } })).toContain('does not name it among its games');
    expect(says({ facts: { by: 'code', test: 'src/modules/games/game-table.ts#moon', source: 'moon records' } })).toContain('there is no test');
    expect(says({ facts: { by: 'code', test: 'tests/hq/harness.days.grid.test.ts', source: 'moon records' } })).toContain('there is no test');
    expect(says({ facts: { by: 'code', test: 'tests/hq/harness.days.grid.test.ts#moon rule', source: 'moon records' } })).toContain('no executed test with exact title “moon rule”');
    expect(says({ facts: { by: 'maker', id: 'stock-alarm' } })).toContain('compares nothing with the records');
    expect(says({ writer: { by: 'maker', id: 'days' } })).toContain('it is not in DAY_GAMES');
    expect(says({ languages: { by: 'place', at: 'src/main.ts#moon languages' } })).toContain('“moon languages” is not in src/main.ts');
    expect(says({ stuck: { by: 'nobody', because: 'it is short' } })).toContain('people wait for each other');
  });

  it('refuses a commented-out symbol, if(false), {skip:true}, it.skip, bare expect(1), empty test, or unrelated title by running Vitest', () => {
    const readWith = (target: string, src: string): ReadFn => (f) => (f === target ? src : readFileSync(f, 'utf8'));
    // Commented-out code in place(...) fails
    const fakePlace = (src: string) => troubles(moonBall({ languages: { by: 'place', at: 'src/fake.ts#checkLanguages' } }), OPEN, readWith('src/fake.ts', src), EXECUTED_FACTS).join();
    expect(fakePlace('// export function checkLanguages() {}')).toContain('“checkLanguages” is not in src/fake.ts');
    expect(fakePlace('/* export function checkLanguages() {} */')).toContain('“checkLanguages” is not in src/fake.ts');
    expect(fakePlace('export function checkLanguages() {}')).toBe('');
    expect(fakePlace('export const a = 1; log("checkLanguages");')).toContain('no function or constant “checkLanguages”');
    for (const text of ['export', 'const', 'a = 1', 'length']) {
      expect(troubles(moonBall({ languages: { by: 'place', at: `src/fake.ts#${text}` } }), OPEN, readWith('src/fake.ts', 'export const a = [1].length;'), EXECUTED_FACTS), text).toHaveLength(1);
    }

    // Planted bypass tests executed live in Vitest with require-assertions.setup.ts
    const tmpFile = `tests/games/__planted_facts_${randomUUID().slice(0, 8)}.test.ts`;
    writeFileSync(tmpFile, `
      import { describe, expect, it } from 'vitest';
      // it('planted-comment', () => { expect(1).toBe(1); });
      if (false) it('planted-if-false', () => { expect(1).toBe(1); });
      it('planted-opt-skip', { skip: true }, () => { expect(1).toBe(1); });
      it.skip('planted-dot-skip', () => { expect(1).toBe(1); });
      it.todo('planted-todo');
      describe.skip('skipped-suite', () => {
        it('planted-suite-skip', () => { expect(1).toBe(1); });
      });
      it('planted-bare-expect', () => { expect(1); });
      it('planted-empty', () => {});
      it('unrelated-body', () => { expect('planted-unrelated').toBeTruthy(); });
      it('planted-real-pass', () => { expect(2 + 2).toBe(4); });
    `, 'utf8');
    try {
      const badTitles = [
        'planted-comment',
        'planted-if-false',
        'planted-opt-skip',
        'planted-dot-skip',
        'planted-todo',
        'planted-suite-skip',
        'planted-bare-expect',
        'planted-empty',
        'planted-unrelated',
      ];
      const badRes = runFactsTests(badTitles.map((title) => ({ file: tmpFile, title })));
      for (const title of badTitles) {
        expect(badRes.failures.get(`${tmpFile}#${title}`), `planted bypass “${title}” must fail`).toBeDefined();
      }
      const goodRes = runFactsTests([{ file: tmpFile, title: 'planted-real-pass' }]);
      expect(goodRes.ok).toBe(true);
      expect(goodRes.failures.size).toBe(0);
    } finally {
      rmSync(tmpFile, { force: true });
    }
  });

  it('that writer and checkers are the same AI, or that somebody else wrote it', () => {
    const kickOff = gameRows().find((r) => r.key === 'kick-off')!;
    const says = (facts: Duty) => troubles({ ...kickOff, duties: { ...kickOff.duties, facts } as Row['duties'] }, OPEN, undefined, EXECUTED_FACTS).join();
    expect(says({ by: 'agents', agents: ['answer-checker-codex'], writer: 'kickoff-writer' })).toBe('');
    expect(says({ by: 'agents', agents: ['answer-checker-claude'], writer: 'kickoff-writer' })).toContain('all the same AI');
    expect(says({ by: 'agents', agents: ['answer-checker-claude'], writer: 'quality-judge' })).toContain('the row says “quality-judge”');
    expect(says({ by: 'agents', agents: ['answer-checker-claude', 'answer-checker-codex'] })).toContain('the row says nothing of it');
    // The Day Judge reads the days of some games only.
    const draft = gameRows().find((r) => r.key === 'draft')!;
    expect(troubles({ ...draft, duties: { ...draft.duties!, sense: { by: 'agents', agents: ['day-judge'] } } }, OPEN, undefined, EXECUTED_FACTS).join()).toContain('“day-judge” does no work for it');
  });

  it('that a report leads nowhere, or its refused answers are read for another game only', () => {
    const like = (key: string, ids: Partial<GameRow['ids']>) => { const row = gameRows().find((r) => r.key === key)!; return troubles({ ...row, ids: { ...row.ids, ...ids } }, OPEN, undefined, EXECUTED_FACTS).join(); };
    expect(like('party-quiz', {})).toBe('');
    expect(like('party-quiz', { reports: ['ultimo'] })).toContain('Friends room and Party Quiz has no place for what players report');
    expect(like('top-10', { typed: ['pistas'] })).toContain('Top 10 has nobody who reads its refused answers again');
  });

  it('that an open id is done', () => {
    const id = OPEN[0]!;
    expect(troubles(moonBall({ page: { by: 'open', id } }), OPEN, undefined, EXECUTED_FACTS)).toEqual([`Moon Ball: ${id} is done. Write “listed” in its row and put ${id} in CLOSED.`]);
    expect(stale([moonBall({ page: { by: 'open', id } })], [id, 'G02'])).toEqual(['G02 is open in no row any more, so put it in CLOSED.']);
  });
});
