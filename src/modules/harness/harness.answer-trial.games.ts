import { sql } from '../../db/index.js';
import type { Json } from '../../db/types.js';
import { mergeLocalizedAcceptedAnswers } from '../../lib/localization.js';
import { fuzzyMatchesAnswer, matchesName, type CountdownGroup } from '../daily-challenges/verified/answer-matching.js';
import { readCountdown } from '../daily-challenges/verified/countdown.read.js';
import { missingXiServedSlots } from '../daily-challenges/missing-xi-layout.js';
import { passChainTrial } from '../daily-challenges/daily-challenges.service.js';
import { d501CategorySchema, type D501Category } from '../darts501/darts501.content.js';
import { darts501Coverage } from '../darts501/darts501.coverage.js';
import { D501, entriesOf, readDart } from '../darts501/darts501.rules.js';
import { darts501DailyContent } from '../darts501-daily/darts501-daily.service.js';
import type { Universe } from '../footballers/footballers.universe.js';
import { footballGridHqService } from '../football-grid/football-grid-hq.service.js';
import { footballGridEligibilityRepo } from '../football-grid/football-grid-eligibility.repo.js';
import { footballGridJudge, footballGridJudgeAnswer } from '../football-grid/football-grid-judge.service.js';
import { clueRule } from '../football-grid/football-grid-live-check.js';
import { footballGridRepo } from '../football-grid/football-grid.repo.js';
import { footballGridSoloService } from '../football-grid/football-grid-solo.service.js';
import type { FootballGridCriterionView } from '../football-grid/football-grid.types.js';
import { gridDailyContent } from '../grid-daily/grid-daily.service.js';
import { nameChainDailyContent } from '../name-chain-daily/name-chain-daily.service.js';
import { pistasContent } from '../pistas/pistas.service.js';
import { isAcceptedGuess, normalizeAnswer } from '../pistas/pistas.normalize.js';
import { readAgainst } from '../room/games/darts501/darts501.engine.js';
import { judge as judgeChain } from '../room/games/name-chain/name-chain.core.js';
import { sharedPlayerItemSchema, type SharedPlayerItem } from '../room/games/shared-player/shared-player.engine.js';
import { sharedPlayerDailyContent } from '../shared-player-daily/shared-player-daily.service.js';
import { checksEnabled } from '../open-answers/open-answers.check.js';
import { answerKey } from '../sky-shot/sky-shot.match.js';
import { knownVerdict, type StoredJudgement } from '../sky-shot/sky-shot.judge.js';
import { TIER_POINTS } from '../sky-shot/sky-shot.rules.js';
import { skyShotContent } from '../sky-shot/sky-shot.service.js';
import { squadSpinRepo } from '../squad-spin/squad-spin.repo.js';
import { resolveSquadSpinAnswer } from '../squad-spin/squad-spin.resolver.js';
import { tenableListSchema, type TenableList } from '../tenable/tenable.content.js';
import { tenableDirectories } from '../tenable/tenable.directories.js';
import { judge as judgeTenable, prepareBoardFully } from '../tenable/tenable.identify.js';
import { tenableDailyContent } from '../tenable-daily/tenable-daily.service.js';
import { matchOpenAnswer, ultimoCategorySchema } from '../ultimo/ultimo.match.js';
import { matchesAccepted } from '../weekend-league/wl-live-engine.js';
import { wlSkyScore, type WlSkyAnswer } from '../weekend-league/wl-sky-shot.js';
import { frozenUniverse, overlaysForStart, withUniverses } from '../wordgame-daily/wordgame-daily.shared.js';
import { comingShowSky, isShowSkyId, openShowSky, type ShowSky } from './harness.show-longshot.js';
import type { AnswerKind, Trial, TrialGame, TrialQuestion, TrialTitle } from './harness.answer-trial.js';

// One entry per game where a player types an answer: which questions it has, and what its own judge says of a text. Each
// calls the very function the game calls, never the service around it: that one writes the attempt, notes the refusal or
// asks an AI. A new typing game belongs here before it is released (a test counts them); one taken off the Play page is
// taken out.

type Rec = Record<string, unknown>;
const words = (v: unknown): string => String((v as { en?: unknown } | null | undefined)?.en ?? '').trim();
const texts = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const order = (any: boolean | undefined, column: ReturnType<typeof sql>) => (any ? sql`random()` : column);
/** Every item has the same chance to come first. */
const shuffled = <T>(items: readonly T[], any: boolean | undefined): T[] => {
  const out = [...items];
  if (any) for (let i = out.length - 1; i > 0; i -= 1) { const j = Math.floor(Math.random() * (i + 1)); [out[i], out[j]] = [out[j]!, out[i]!]; }
  return out;
};
const plain = (accepted: boolean, means: string | null = null, note = ''): Trial => ({ verdict: accepted ? 'accepted' : 'refused', means, note });

// ── Games with a stored day ──

interface Part { key: string; title: string }
/** `parts`: the questions of one stored day. A question is "2027-03-01:0", so a day corrected since is read as it is now. */
const DAY_PART = /^(\d{4}-\d{2}-\d{2}):(.+)$/;
const has = (q: string | undefined, ...in_: string[]) => !q || in_.join(' ').toLowerCase().includes(q.toLowerCase());

async function dayTitles<Day extends { day: string }>(days: () => Promise<ReadonlyMap<string, Day>>, parts: (day: Day) => Part[] | Promise<Part[]>, { q, from, limit }: Parameters<TrialGame['list']>[0]): Promise<TrialTitle[]> {
  const out: TrialTitle[] = [];
  for (const day of [...(await days()).values()].sort((a, b) => (a.day < b.day ? -1 : 1))) {
    if (day.day < from) continue;
    for (const part of await parts(day)) if (has(q, part.title, day.day)) out.push({ id: `${day.day}:${part.key}`, day: day.day, title: part.title });
    if (out.length >= limit) break;
  }
  return out.slice(0, limit);
}

/** The sets friends and online rooms draw from: the same questions and the same judge as the day's, in another table. */
const ROOM = /^room:(.+)$/;
async function roomTitles(game: string, titleOf: ((payload: Rec) => string) | null, q: string | undefined, limit: number, any?: boolean): Promise<TrialTitle[]> {
  if (limit <= 0) return [];
  const rows = await sql<Array<{ item_id: string; payload: Rec }>>`
    SELECT item_id, ${titleOf ? sql`payload` : sql`payload -> 'title' AS payload`} FROM room_pool WHERE game = ${game} AND enabled ${q ? sql`AND strpos(lower(${titleOf ? sql`payload::text` : sql`payload ->> 'title'`}), ${q.toLowerCase()}) > 0` : sql``} ORDER BY ${order(any, sql`item_id`)} LIMIT ${limit * 3}`;
  return rows.map((r) => ({ id: `room:${r.item_id}`, day: null, title: titleOf ? titleOf(r.payload) : words(r.payload) })).filter((t) => t.title && has(q, t.title)).slice(0, limit);
}
async function roomItem(game: string, id: string): Promise<unknown> {
  const [row] = await sql<Array<{ payload: unknown }>>`SELECT payload FROM room_pool WHERE game = ${game} AND item_id = ${id} AND enabled`;
  return row?.payload ?? null;
}

interface Stored<Item, Day extends { day: string }> {
  days: () => Promise<ReadonlyMap<string, Day>>;
  items: (day: Day) => readonly Item[];
  title: (item: Item) => string;
  /** The rooms' own questions, when they hold the same thing. */
  room?: { game: string; read: (payload: unknown) => Item | null; /** The payload is large and its `title` is the title: the list reads nothing else of it. */ titled?: true };
  question: (item: Item) => Promise<Omit<TrialQuestion, keyof TrialTitle>>;
}
function stored<Item, Day extends { day: string }>(head: Pick<TrialGame, 'id' | 'name' | 'about'> & { people?: boolean }, s: Stored<Item, Day>): TrialGame {
  return {
    people: true, ...head,
    async list(query) {
      const days = await dayTitles(s.days, (day) => s.items(day).map((item, i) => ({ key: String(i), title: s.title(item) })), query);
      if (!s.room) return days;
      const { game, read, titled } = s.room;
      return [...days, ...(await roomTitles(game, titled ? null : (p) => { const item = read(p); return item === null ? '' : s.title(item); }, query.q, query.limit - days.length, query.any))];
    },
    async open(id) {
      const room = s.room && ROOM.exec(id);
      const at = DAY_PART.exec(id);
      const day = at ? (await s.days()).get(at[1]!) : undefined;
      const item = room ? s.room!.read(await roomItem(s.room!.game, room[1]!)) : day ? s.items(day)[Number(at![2])] ?? null : null;
      return item === null ? null : { id, day: day?.day ?? null, title: s.title(item), ...(await s.question(item)) };
    },
  };
}

/** The footballers of a release, read with today's Russian, Greek and Arabic names, as a game started now would. */
async function universeOf(release: string): Promise<Universe> {
  const day = (await withUniverses(async () => new Map([['x', { release }]]))()).get('x');
  if (!day) throw new Error(`Footballer release ${release} could not be loaded`);
  const o = await overlaysForStart('ar');
  return frozenUniverse(day.universe, { ...(o.russianVersion ? { ov: o.russianVersion } : {}), ...(o.greekVersion ? { oe: o.greekVersion } : {}), ...(o.arabicVersion ? { oa: o.arabicVersion } : {}) }, 'latin', true);
}

const UNIT: Record<string, string> = { eur_m: 'million euros', apps: 'matches' };

const tenable = stored<TenableList, { day: string; list: TenableList }>({
  id: 'tenable', name: 'Football Top 10', about: 'A top 10 list. The player names the ten on it, in any order. The list is complete: an eleventh name is never right.', people: false,
}, {
  days: () => tenableDailyContent.get(), items: (d) => [d.list], title: (l) => l.title.en,
  room: { game: 'tenable', read: (p) => tenableListSchema.safeParse(p).data ?? null },
  async question(list) {
    const directory = await tenableDirectories.get(list.kind, list.release);
    const nameOf = (eid: string | null | undefined) => (eid ? directory.entity(eid)?.name ?? null : null);
    return {
      kind: 'closed', total: list.slots.length, answers: list.slots.map((s) => nameOf(s.eid) ?? s.eid),
      ask: [`Top 10: ${list.title.en}`, list.note?.en, list.asOf && `Counted up to ${list.asOf}.`].filter(Boolean).join('\n'),
      judge(typed) {
        const said = judgeTenable(directory, list.slots, new Set(), typed);
        const slot = said.kind === 'right' ? list.slots[said.slot]! : null;
        if (slot) return plain(true, nameOf(slot.eid), `Number ${said.kind === 'right' ? said.slot + 1 : ''} on the list.`);
        if (said.kind === 'wrong') return plain(false, nameOf(said.eid), 'The game knows who this is: not on this list.');
        return said.kind === 'ambiguous' ? { verdict: 'unclear', means: null, note: 'Several people have this name. The game asks for the full name.' } : plain(false, null, 'The game does not know this name.');
      },
    };
  },
});

const darts = stored<D501Category, { day: string; category: D501Category }>({
  id: 'darts', name: 'Football Darts 501', about: 'A category with a number for each footballer. The player names footballers, and the number of each is taken off 501. Right: the footballer has a number in this category.',
}, {
  days: () => darts501DailyContent.get(), items: (d) => [d.category], title: (c) => c.title.en,
  room: { game: 'darts501', titled: true, read: (p) => d501CategorySchema.safeParse(p).data ?? null },
  async question(category) {
    const [directory, coverage] = await Promise.all([tenableDirectories.get('player', category.release), darts501Coverage.get(category.coverage)]);
    const board = { directory, coverage, entries: entriesOf(category) };
    const nameOf = (eid: string | null) => (eid ? directory.entity(eid)?.name ?? null : null);
    const best = [...category.entries].sort((a, b) => (directory.entity(b.eid)?.fame ?? 0) - (directory.entity(a.eid)?.fame ?? 0));
    return {
      kind: 'many', total: category.entries.length, answers: best.slice(0, 200).map((e) => `${nameOf(e.eid) ?? e.eid} (${e.value})`),
      ask: [category.title.en, category.note?.en, `The number is in ${UNIT[category.unit] ?? category.unit}, counted up to ${category.asOf}. A right answer is a footballer whose number is 1 or more.`].filter(Boolean).join('\n'),
      async judge(typed) {
        const said = readDart(board, new Set(), D501.start, typed, null);
        const counted = (r: Extract<typeof said, { free: false }>) => plain(r.value !== null, nameOf(r.eid), r.value === null ? 'The game says he has no number here, so the dart is lost.' : `Worth ${r.value}.`);
        if (!said.free) return counted(said);
        if (said.verdict === 'uncovered') return { verdict: 'no_data', means: nameOf(said.eid), note: 'We have no complete numbers for him, so the game says it has no data. No dart is lost.' };
        await prepareBoardFully(directory, board.entries, () => [...board.entries.keys()]);
        const read = readDart(readAgainst(board), new Set(), D501.start, typed, null);
        if (!read.free) return counted(read);
        return said.verdict === 'ambiguous' ? { verdict: 'unclear', means: null, note: 'Several footballers have this name. The game asks for the full name.' } : plain(false, null, 'The game does not know this name. No dart is lost.');
      },
    };
  },
});

const CLUB_LETTERS = new Set(['fc', 'cf', 'ac', 'as', 'sc', 'afc', 'acf', 'ca', 'cd', 'sv', 'bc', 'bsc', 'cfc', 'losc', 'ogc', 'vfb', 'vfl', 'ssc', 'ss', 'sl', 'rc', 'rcd', 'ud', 'sd', 'us', 'tsg', 'club', 'calcio']);
/** Pure: how a page may write the club: our name for it, and without its letters and numbers when that is no other club ("Benfica", but never "Milan" for AC Milan beside Inter Milan). */
export function clubNames(label: string, all: Iterable<string>): string[] {
  const core = label.split(/\s+/).filter((w) => !/^\d+\.?$/.test(w) && !CLUB_LETTERS.has(w.toLowerCase().replaceAll('.', ''))).join(' ');
  if (!core || core === label) return [label];
  return [...all].some((other) => other !== label && ` ${other.toLowerCase()} `.includes(` ${core.toLowerCase()} `)) ? [label] : [label, core];
}

const playedForBoth = stored<SharedPlayerItem, { day: string; pairs: SharedPlayerItem[] }>({
  id: 'shared-player', name: 'Played for Both', about: 'Two clubs. The player names a footballer who played for both.',
}, {
  days: () => sharedPlayerDailyContent.get(), items: (d) => d.pairs, title: (p) => `${p.a.label.en} and ${p.b.label.en}`,
  room: { game: 'shared_player', read: (p) => sharedPlayerItemSchema.safeParse(p).data ?? null },
  async question(pair) {
    const universe = await universeOf(pair.release);
    // A room's pair is on no day.
    const clubs = new Set([pair, ...[...(await sharedPlayerDailyContent.get()).values()].flatMap((d) => d.pairs)].flatMap((p) => [p.a.label.en, p.b.label.en]));
    return {
      kind: 'many', total: pair.accepted.length, answers: pair.accepted.slice(0, 200).map((pid) => universe.player(pid)?.name ?? pid),
      ask: `Name footballers who played for both ${pair.a.label.en} and ${pair.b.label.en} (men's first team, official matches).`,
      conditions: [pair.a, pair.b].map(({ label }) => ({ say: `He played for the men's first team of ${label.en}.`, names: clubNames(label.en, clubs) })),
      judge(typed) {
        const pid = universe.pickAmong(typed, pair.accepted);
        if (pid !== null) return plain(true, universe.player(pid)?.name ?? null);
        const known = universe.resolve(typed)[0];
        return plain(false, known ? universe.player(known)?.name ?? null : null, known ? 'The game knows him, but he is not among the answers of this pair.' : 'The game does not know this name.');
      },
    };
  },
});

const nameChain: TrialGame = {
  id: 'name-chain', name: 'Name Chain', about: 'Each footballer must start with the last letter of the one before. The player names any footballer whose first name or surname starts with the letter.', people: true,
  async list({ q, limit, any }) {
    const release = [...(await nameChainDailyContent.get()).values()].at(-1)?.release;
    if (!release) return [];
    const universe = await universeOf(release);
    return shuffled(universe.alphabet, any).filter((l) => universe.starting(l).length > 0 && has(q, l)).slice(0, limit).map((l) => ({ id: l, day: null, title: `Starts with ${l.toUpperCase()}` }));
  },
  async open(letter) {
    const release = [...(await nameChainDailyContent.get()).values()].at(-1)?.release;
    if (!release) return null;
    const universe = await universeOf(release);
    const all = universe.starting(letter);
    if (all.length === 0) return null;
    return {
      id: letter, day: null, title: `Starts with ${letter.toUpperCase()}`, kind: 'many', total: all.length, answers: all.slice(0, 200).map((pid) => universe.player(pid)?.name ?? pid),
      ask: `Name footballers whose first name or surname starts with the letter ${letter.toUpperCase()}.`,
      judge(typed) {
        const said = judgeChain(universe, new Set(), letter, typed);
        return plain(said.verdict === 'ok', said.pid ? universe.player(said.pid)?.name ?? null : null, said.verdict === 'letter' ? 'The game knows him, but he starts with another letter.' : said.verdict === 'unknown' ? 'The game does not know this name.' : '');
      },
    };
  },
};

interface PistasRound { clues: ReadonlyArray<{ text: unknown }>; display: unknown; accepted: ReadonlySet<string> }
const whoAmI = stored<PistasRound, { day: string; rounds: readonly PistasRound[] }>({
  id: 'who-am-i', name: 'Who Am I?', about: 'Ten clues about one footballer, opened one by one. The player types his name.',
}, {
  days: () => pistasContent.get(), items: (d) => d.rounds, title: (r) => words(r.display),
  async question(round) {
    return {
      kind: 'one', total: 1, answers: [words(round.display), ...round.accepted].filter((a, i, all) => a && all.indexOf(a) === i),
      ask: `Which footballer is this?\n${round.clues.map((c, i) => `${i + 1}. ${words(c.text)}`).join('\n')}`,
      judge: (typed) => { const yes = isAcceptedGuess(round.accepted, normalizeAnswer(typed)); return plain(yes, yes ? words(round.display) : null); },
    };
  },
});

const lastAnswer: TrialGame = {
  id: 'last-answer', name: 'Last Answer Standing', about: 'A list with a fixed number of answers. Two players name them in turn until one cannot. The list is complete.', people: false,
  async list({ q, limit, any }) {
    const rows = await sql<Array<{ item_id: string; payload: unknown }>>`SELECT item_id, payload FROM duel_pool WHERE game = 'ultimo' AND enabled ORDER BY ${order(any, sql`item_id`)}`;
    return rows.flatMap((r) => { const c = ultimoCategorySchema.safeParse(r.payload).data; const title = c ? words((c as { title?: unknown }).title) : ''; return title && has(q, title) ? [{ id: r.item_id, day: null, title }] : []; }).slice(0, limit);
  },
  async open(id) {
    const [row] = await sql<Array<{ payload: unknown }>>`SELECT payload FROM duel_pool WHERE game = 'ultimo' AND item_id = ${id} AND enabled`;
    const category = ultimoCategorySchema.safeParse(row?.payload).data;
    if (!category) return null;
    const title = words((category as { title?: unknown }).title);
    return {
      id, day: null, title, kind: 'closed', total: category.answers.length, answers: category.answers.map((a) => a.display.en), ask: title,
      judge(typed) {
        const said = matchOpenAnswer(category, typed, []);
        return said.kind === 'answer' ? plain(true, category.answers[said.index]!.display.en) : said.kind === 'ambiguous' ? { verdict: 'unclear', means: null, note: 'It fits several answers. The game asks for the full name.' } : plain(false);
      },
    };
  },
};

// ── Sky Shot ──

/** Not on our list, and an AI would be asked while the player waits. For the Answer Tester that is a gap in the list, not an answer taken. */
const LEFT_TO_THE_CHECK: Trial = { verdict: 'unclear', means: null, note: 'Not on the list. The live check would decide.', unlisted: true };

type SkyDay = Awaited<ReturnType<typeof skyShotContent.get>> extends ReadonlyMap<string, infer D> ? D : never;
type SkyItem = { prompt: SkyDay['prompts'][number]; matcher: SkyDay['matchers'][number] };
const skyShot = stored<SkyItem, SkyDay>({
  id: 'sky-shot', name: 'Sky Shot', about: 'A question with many right answers. One right answer scores, and a rarer one scores more.',
}, {
  days: () => skyShotContent.get(), items: (d) => d.prompts.map((prompt, i) => ({ prompt, matcher: d.matchers[i]! })), title: ({ prompt }) => prompt.question.en,
  async question({ prompt, matcher }) {
    return {
      kind: prompt.open ? 'many' : 'closed', total: prompt.answers.length, answers: prompt.answers.slice(0, 200).map((a) => a.name.en),
      ask: [prompt.question.en, prompt.rule && `What counts: ${prompt.rule}`].filter(Boolean).join('\n'),
      async judge(typed) {
        // As the game reads it (sky-shot.service answer): the list, what HQ decided, the shared reader, an earlier check; any other slip counts only while no AI check runs.
        const listed = (at: number) => plain(true, prompt.answers[at]!.name.en, `Worth ${TIER_POINTS[prompt.answers[at]!.tier]} points.`);
        const at = matcher.exact(typed);
        if (at !== null) return listed(at);
        const [row] = await sql<StoredJudgement[]>`SELECT fits, unsure, name, tier, answer_id AS "answerId", review = 'pending' AS pending FROM sky_shot_judgements WHERE question_id = ${prompt.id} AND key = ${answerKey(typed)}`;
        const said = knownVerdict(prompt, matcher, typed, row ?? null);
        if (said?.fits && said.answer !== null && !row?.fits) return listed(said.answer);
        if (said) return plain(said.fits, row!.name, said.fits ? 'It was checked before and counts.' : 'It was checked before and does not count.');
        const live = checksEnabled();
        const slip = live ? null : matcher.find(typed);
        if (slip !== null) return listed(slip);
        return live ? LEFT_TO_THE_CHECK : plain(false, null, 'Not on the list, and the live check is off.');
      },
    };
  },
});

// ── Tic Tac Toe ──

const labels = (view: { rows: readonly FootballGridCriterionView[]; columns: readonly FootballGridCriterionView[] }) => ({ rows: view.rows.map((c) => c.labelEn), columns: view.columns.map((c) => c.labelEn) });
const square = (l: { rows: string[]; columns: string[] }, cell: number) => `${l.rows[Math.floor(cell / 3)]} and ${l.columns[cell % 3]}`;
const CELLS = [0, 1, 2, 3, 4, 5, 6, 7, 8];
const TTT_ABOUT = 'A 3 by 3 board. Each square has two conditions (a club, a country, a trophy and so on). The player names a footballer who meets both at any time of his career.';
// A coach or team-mate clue carries the game's own rule: "Manager or teammate" had men who only played beside a coach proposed.
const tttClue = (c: FootballGridCriterionView): string => (c.family === 'manager' || c.family === 'teammate'
  ? `${c.labelEn} (${c.family === 'manager' ? 'coach' : 'team-mate'}: ${clueRule(c)!.replaceAll('manager', 'coach').replaceAll('teammate', 'team-mate')})`
  : c.labelEn);
export const tttAsk = (view: { rows: readonly FootballGridCriterionView[]; columns: readonly FootballGridCriterionView[] }, cell: number) => `Name footballers who meet both conditions, at any time of their career:\n1. ${tttClue(view.rows[Math.floor(cell / 3)]!)}\n2. ${tttClue(view.columns[cell % 3]!)}\n(Club: played for its first team. Country: played for or was called up by its senior national team, or is a citizen.)`;
const tttSays = (outcome: string, means: string | null): Trial =>
  outcome === 'correct' ? plain(true, means)
    : outcome === 'ambiguous' ? { verdict: 'unclear', means: null, note: 'Several footballers have this name. The game asks for the full name.' }
      : plain(false, means, means ? 'The game knows him, but he is not among the answers of this square.' : 'The game does not know this name.');

const ttt: TrialGame = {
  id: 'tic-tac-toe', name: 'Tic Tac Toe', about: TTT_ABOUT, people: true,
  async list({ q, limit, any }) {
    const { boards } = await footballGridHqService.boards({ q, limit: any ? 100_000 : limit * 3, offset: 0 });
    // One square of a board for the agent: nine of one board are nine times the same few names.
    if (any) return shuffled(boards.filter((b) => b.judged), any).slice(0, limit).map((b) => { const cell = Math.floor(Math.random() * 9); return { id: `${b.id}:${cell}`, day: null, title: square({ rows: [...b.rows], columns: [...b.columns] }, cell) }; });
    return boards.filter((b) => b.judged).flatMap((b) => CELLS.map((cell) => ({ id: `${b.id}:${cell}`, day: null, title: square({ rows: [...b.rows], columns: [...b.columns] }, cell) })))
      .filter((t) => has(q, t.title)).slice(0, limit);
  },
  async open(id) {
    const [boardId, at] = id.split(':');
    const cell = Number(at);
    if (!UUID.test(boardId ?? '') || !CELLS.includes(cell)) return null;
    const versionId = await footballGridEligibilityRepo.getActiveVersionForBoard(sql as never, boardId!, false);
    if (!versionId) return null;
    const [view, board] = await Promise.all([footballGridRepo.getBoardView(boardId!), footballGridJudge.getJudgedBoard(boardId!, versionId)]);
    const l = labels(view);
    const nameOf = (pid: string | null | undefined) => (pid ? board.playerNamesById.get(pid)?.nameEn ?? null : null);
    const right = board.validPlayerIdsByCell.get(cell) ?? [];
    return {
      id, day: null, title: square(l, cell), kind: 'many', total: right.length, answers: right.slice(0, 200).map((pid) => nameOf(pid) ?? pid), ask: tttAsk(view, cell),
      async judge(typed) {
        const said = await footballGridJudgeAnswer(board, cell, typed, null, async () => []);
        // Of a slip the game names who was nearly typed: that is nobody it knows.
        const only = said.diagnostics.reason === 'recognized_not_in_cell' && said.diagnostics.candidateCount === 1 ? said.diagnostics.candidatePlayerIds[0] : null;
        return tttSays(said.outcome, nameOf(said.playerId ?? only));
      },
    };
  },
};

const dailyTtt: TrialGame = {
  id: 'daily-tic-tac-toe', name: 'Daily Tic Tac Toe', about: TTT_ABOUT, people: true,
  list: (query) => dayTitles(() => gridDailyContent.get(), async (day) => {
    const l = labels(await footballGridRepo.getBoardView(day.boardId));
    return CELLS.map((cell) => ({ key: String(cell), title: square(l, cell) }));
  }, { ...query, limit: Math.min(query.limit, 45) }),
  async open(id) {
    const at = DAY_PART.exec(id);
    const day = at && (await gridDailyContent.get()).get(at[1]!);
    const cell = Number(at?.[2]);
    if (!day || !CELLS.includes(cell)) return null;
    const judgeVersionId = await footballGridEligibilityRepo.getActiveVersionForBoard(sql as never, day.boardId, false);
    const [view, cells] = await Promise.all([footballGridRepo.getBoardView(day.boardId), judgeVersionId ? footballGridJudge.getBoardAnswers(day.boardId, judgeVersionId) : null]);
    const l = labels(view);
    const right = (cells?.get(cell) ?? []).map((p) => p.name);
    return {
      id, day: day.day, title: square(l, cell), kind: 'many', total: cells ? right.length : null, answers: right.slice(0, 200), ask: tttAsk(view, cell),
      async judge(typed) {
        const said = await footballGridSoloService.judge({ boardId: day.boardId, cellIndex: cell, text: typed, usedPlayerIds: [], judgeVersionId });
        return tttSays(said.outcome, said.player?.name ?? null);
      },
    };
  },
};

// ── Squad Spin ──

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const POSITION: Record<string, string> = { GK: 'goalkeeper', DEF: 'defender', MID: 'midfielder', FWD: 'forward' };
interface SpinRow { id: string; position_group: string; labels: string[]; answer_ids: string[] }
const spinTitle = (r: SpinRow) => [...r.labels, POSITION[r.position_group] ?? r.position_group].join(', ');
const spinRows = (where: ReturnType<typeof sql>, limit: number, any?: boolean) => sql<SpinRow[]>`
  SELECT c.id, c.position_group, c.answer_ids,
         ARRAY(SELECT k.label_en FROM unnest(ARRAY[c.club_id, c.nation_id] || c.extra_ids) WITH ORDINALITY AS u(id, n) JOIN squad_spin_criteria k ON k.id = u.id ORDER BY u.n) AS labels
    FROM squad_spin_combos c WHERE c.active ${where} ORDER BY ${order(any, sql`c.id`)} LIMIT ${limit}`;
const squadSpin: TrialGame = {
  id: 'squad-spin', name: 'Squad Spin', about: 'The reels stop on a club, a country, a position and sometimes more. The player names a footballer who fits all of them.', people: true,
  async list({ q, limit, any }) {
    const where: ReturnType<typeof sql> = q ? sql`AND EXISTS (SELECT 1 FROM squad_spin_criteria k WHERE k.id = ANY(ARRAY[c.club_id, c.nation_id] || c.extra_ids) AND strpos(lower(k.label_en), ${q.toLowerCase()}) > 0)` : sql``;
    return (await spinRows(where, limit, any)).map((r) => ({ id: r.id, day: null, title: spinTitle(r) }));
  },
  async open(id) {
    if (!UUID.test(id)) return null;
    const [row] = await spinRows(sql`AND c.id = ${id}`, 1);
    if (!row) return null;
    const [players, aliases] = await Promise.all([squadSpinRepo.getPlayersByIds(row.answer_ids), squadSpinRepo.getAliasesForPlayers(row.answer_ids)]);
    return {
      id, day: null, title: spinTitle(row), kind: 'many', total: players.length, answers: players.slice(0, 200).map((p) => p.name_en),
      ask: `Name footballers who fit all of these at any time of their career: ${spinTitle(row)}.`,
      judge(typed) {
        const { playerId } = resolveSquadSpinAnswer(typed, aliases, players);
        return plain(playerId !== null, players.find((p) => p.id === playerId)?.name_en ?? null);
      },
    };
  },
};

// ── Games from the question bank ──

interface BankRow { id: string; payload: Rec; prompt: unknown }
const bankRows = (type: string, where: ReturnType<typeof sql>, limit: number, any?: boolean) => sql<BankRow[]>`
  SELECT q.id, qp.payload, q.prompt FROM questions q JOIN question_payloads qp ON qp.question_id = q.id JOIN categories c ON c.id = q.category_id
   WHERE q.type = ${type} AND q.status = 'published' AND q.visibility = 'public' AND c.is_active ${where} ORDER BY ${order(any, sql`q.id`)} LIMIT ${limit}`;
interface BankPart { key: string; title: string; question: Omit<TrialQuestion, keyof TrialTitle> }
/** `parts`: the questions of one stored row (a line-up has eleven). A row that cannot be read is left out. */
function bank(head: Pick<TrialGame, 'id' | 'name' | 'about'> & { people?: boolean }, type: string, parts: (row: BankRow) => BankPart[]): TrialGame {
  const read = (row: BankRow): BankPart[] => { try { return parts(row); } catch { return []; } };
  return {
    people: true, ...head,
    async list({ q, limit, any }) {
      const rows = await bankRows(type, q ? sql`AND strpos(lower(qp.payload::text || coalesce(q.prompt::text, '')), ${q.toLowerCase()}) > 0` : sql``, limit, any);
      return rows.flatMap((r) => read(r).map((p) => ({ id: `${r.id}:${p.key}`, day: null, title: p.title }))).slice(0, limit);
    },
    async open(id) {
      const [rowId, ...key] = id.split(':');
      if (!UUID.test(rowId ?? '')) return null;
      const [row] = await bankRows(type, sql`AND q.id = ${rowId!}`, 1);
      const part = row && read(row).find((p) => p.key === key.join(':'));
      return part ? { id, day: null, title: part.title, ...part.question } : null;
    },
  };
}
const namedBy = (payload: Rec): string[] => mergeLocalizedAcceptedAnswers(texts(payload.accepted_answers), payload.display_answer as Json);
/** One right answer, read by the check the four typed daily challenges share. */
function oneAnswer(accepted: string[], shown: string, ask: string | null): Omit<TrialQuestion, keyof TrialTitle> {
  return { kind: 'one', ask, total: 1, answers: accepted, judge: (typed) => { const yes = fuzzyMatchesAnswer(typed, accepted); return plain(yes, yes ? shown : null); } };
}

const careerPath = bank({ id: 'career-path', name: 'Career Path', about: 'The clubs of one footballer, in order. The player types his name.' }, 'career_path', ({ payload }) => {
  const shown = words(payload.display_answer);
  const clubs = (payload.clubs as unknown[]).map(words);
  return [{ key: 'answer', title: `${shown}: ${clubs.join(', ')}`, question: oneAnswer(namedBy(payload), shown, `Which footballer had this career? His clubs, in order: ${clubs.join(', ')}.`) }];
});
interface XiSlot { id: string; position: string; number?: number | null; x: number; y: number; name: unknown; accepted_answers: string[] }
const missingXi = bank({ id: 'missing-xi', name: 'Missing XI', about: 'The line-up of one real match. The player names the footballer in each place.' }, 'missing_xi', ({ payload }) => {
  const match = [`${words(payload.team)} against ${words(payload.opponent)}`, words(payload.match_label), typeof payload.score === 'string' ? payload.score : ''].filter(Boolean).join(', ');
  const slots = missingXiServedSlots(payload as never) as unknown as XiSlot[];
  return slots.map((slot) => {
    const shown = words(slot.name);
    // Two centre backs without a number are told apart by where they stand.
    const line = slots.filter((o) => o.position === slot.position).sort((a, b) => a.x - b.x);
    const place = `${slot.position}${slot.number ? `, number ${slot.number}` : line.length > 1 ? `, place ${line.indexOf(slot) + 1} of ${line.length} from the left` : ''}`;
    return { key: slot.id, title: `${match}: ${place}, ${shown}`, question: oneAnswer(mergeLocalizedAcceptedAnswers(texts(slot.accepted_answers), slot.name as Json), shown, `The starting line-up of ${match}. Who started for ${words(payload.team)} as ${place}?`) };
  });
});
const countdown = bank({ id: 'countdown', name: 'Countdown', about: 'A list with a fixed set of answers. The player names as many as possible before the clock runs out.', people: false }, 'countdown_list', ({ payload, prompt }) => {
  const stored_ = payload.answer_groups as Array<{ id: string; display: unknown; accepted_answers: string[] }>;
  const groups: CountdownGroup[] = stored_.map((g) => ({ id: g.id, acceptedAnswers: mergeLocalizedAcceptedAnswers(texts(g.accepted_answers), g.display as Json) }));
  const shownOf = new Map(stored_.map((g) => [g.id, words(g.display)]));
  const title = words(payload.prompt) || words(prompt);
  return [{ key: 'list', title, question: { kind: 'many', total: groups.length, answers: [...shownOf.values()], ask: title, judge: (typed) => { const id = readCountdown(typed, groups, []); return plain(id !== null, id === null ? null : shownOf.get(id) ?? null); } } }];
});

interface CardRow { id: string; edition_label: string; name: string; name_ka: string | null; accepted: string[]; overall: number; position: string; nation: string; league: string; club: string }
const cardDetective: TrialGame = {
  id: 'card-detective', name: 'Card Detective', about: 'A player card with its picture hidden: rating, position, country, league and club are opened one by one. The player types the name.', people: true,
  async list({ q, limit, any }) {
    const rows = await sql<CardRow[]>`SELECT * FROM fifa_cards WHERE is_active ${q ? sql`AND strpos(lower(name || ' ' || club || ' ' || edition_label), ${q.toLowerCase()}) > 0` : sql``} ORDER BY ${order(any, sql`id`)} LIMIT ${limit}`;
    return rows.map((r) => ({ id: r.id, day: null, title: `${r.name}, ${r.edition_label}` }));
  },
  async open(id) {
    if (!UUID.test(id)) return null;
    const [r] = await sql<CardRow[]>`SELECT * FROM fifa_cards WHERE id = ${id} AND is_active`;
    if (!r) return null;
    const accepted = [...new Set([r.name, r.name_ka ?? '', ...r.accepted].map((v) => v.trim()).filter(Boolean))];
    return {
      id, day: null, title: `${r.name}, ${r.edition_label}`, kind: 'one', total: 1, answers: accepted,
      ask: `Which footballer has this card in ${r.edition_label}? Rating ${r.overall}, ${r.position}, ${r.nation}, ${r.club} (${r.league}).`,
      judge: (typed) => { const yes = matchesName(typed, accepted); return plain(yes, yes ? r.name : null); },
    };
  },
};

const passChain: TrialGame = {
  id: 'pass-chain', name: 'Pass Chain', about: 'The player links one footballer to another through shared clubs or coaches. Each name must share a club or a coach with the one before.', people: true,
  list: async ({ q, limit, any }) => shuffled(await passChainTrial.players(), any).filter((p) => has(q, p.name)).slice(0, limit).map((p) => ({ id: p.id, day: null, title: `Shared a club or coach with ${p.name}` })),
  async open(id) {
    const from = (await passChainTrial.players()).find((p) => p.id === id);
    if (!from) return null;
    const linked = await passChainTrial.linked(id);
    return {
      id, day: null, title: `Shared a club or coach with ${from.name}`, kind: 'many', total: linked.length, answers: linked.slice(0, 200),
      // Several footballers have one name: his clubs say which of them is meant.
      ask: `Name well-known footballers who played for a club ${from.name} also played for (not necessarily at the same time), or under a coach he also had.${from.clubs.length ? `\n${from.name} here is the footballer who played for ${from.clubs.join(', ')}.` : ''}`,
      async judge(typed) {
        const said = await passChainTrial.judge(id, typed);
        if (said.why === 'which_one') return { verdict: 'unclear', means: null, note: 'The game asks which of several footballers is meant.' };
        return plain(said.status === 'linked', said.name, said.status === 'noLink' ? 'The game knows him, but finds no shared club or coach.' : said.status === 'unknown' ? 'The game does not know this name.' : `Through ${said.via}.`);
      },
    };
  },
};

// ── Monday show ──

interface ShowRow { id: string; kind: string; payload: Rec; evaluation: Rec; day: string | null }
const showRows = (where: ReturnType<typeof sql>, limit: number) => sql<ShowRow[]>`
  SELECT q.question_id AS id, q.kind, q.payload, q.evaluation, (t.qualifier_starts_at AT TIME ZONE 'Asia/Tbilisi')::date::text AS day
    FROM wl_questions q JOIN wl_tournaments t ON t.id = q.tournament_id
   WHERE q.kind IN ('career_path', 'who_am_i', 'sky_shot') AND (NOT t.is_test OR t.config ? 'host_email') AND t.status NOT IN ('cancelled', 'voided') ${where}
   ORDER BY t.qualifier_starts_at DESC NULLS LAST, q.game_index, q.round_index NULLS LAST, q.question_index, q.question_id LIMIT ${limit}`;
const showTitle = (r: ShowRow) => (r.kind === 'sky_shot' ? words(r.payload.question) || words(r.payload.prompt) : words(r.evaluation.display_answer)) || r.kind;
const asShowRow = (q: ShowSky): ShowRow => ({ ...q, kind: 'sky_shot' });
const show: TrialGame = {
  id: 'monday-show', name: 'Monday show', about: 'The typed questions of the Monday show: Sky Shot, Career Path and Who Am I. The coming show first.', people: true, evening: true,
  async list({ q, limit, from }) {
    const coming = (await comingShowSky(from)).map(asShowRow);
    // The Sky Shot questions of an event nobody has started are a copy of the stored pack's.
    const rows = (await showRows(sql``, 300)).filter((r) => r.day !== null || r.kind !== 'sky_shot');
    return [...coming, ...rows].map((r) => ({ id: r.id, day: r.day, title: showTitle(r) })).filter((t) => has(q, t.title, t.day ?? '')).slice(0, limit);
  },
  async open(id) {
    const coming = isShowSkyId(id) ? await openShowSky(id) : null;
    if (!coming && !UUID.test(id)) return null;
    const [r] = coming ? [asShowRow(coming)] : await showRows(sql`AND q.question_id = ${id}`, 1);
    if (!r) return null;
    const head = { id, day: r.day, title: showTitle(r) };
    if (r.kind === 'sky_shot') {
      const answers = (Array.isArray(r.evaluation.answers) ? r.evaluation.answers : []) as WlSkyAnswer[];
      const open = r.evaluation.open === true;
      return {
        ...head, kind: open ? 'many' as AnswerKind : 'closed', total: answers.length, answers: answers.slice(0, 200).map((a) => a.n.en ?? ''),
        ask: [head.title, typeof r.evaluation.rule === 'string' && r.evaluation.rule && `What counts: ${r.evaluation.rule}`].filter(Boolean).join('\n'),
        judge(typed) {
          const said = wlSkyScore(r.evaluation, typed);
          if (said.correct) return plain(true, answers[said.index!]?.n.en ?? null, `Worth ${said.points} points.`);
          return open && checksEnabled() ? LEFT_TO_THE_CHECK : plain(false, null, 'Not on the list.');
        },
      };
    }
    const shown = words(r.evaluation.display_answer);
    const said = r.kind === 'career_path' ? `Which footballer had this career? His clubs, in order: ${((r.payload.clubs as unknown[]) ?? []).map(words).join(', ')}.` : `Who is this?\n${((r.payload.clues as Array<{ content?: unknown }>) ?? []).map((c, i) => `${i + 1}. ${words(c.content ?? c)}`).join('\n')}`;
    return { ...head, kind: 'one', total: 1, answers: mergeLocalizedAcceptedAnswers(texts(r.evaluation.accepted_answers), r.evaluation.display_answer as Json), ask: said, judge: (typed) => { const yes = matchesAccepted(typed, r.evaluation); return plain(yes, yes ? shown : null); } };
  },
};

export const TRIAL_GAMES: readonly TrialGame[] = [
  ttt, dailyTtt, tenable, darts, skyShot, playedForBoth, whoAmI, squadSpin, show, countdown, careerPath, missingXi, cardDetective, passChain, nameChain, lastAnswer,
];
