// One row for each game: the names it has in our lists, and who does each of the things a game needs to run without a
// person. Only plain data stands here, so every module may read it. A new daily game goes into new-games.ts and has its row by
// itself; any other new game starts with its row. tests/games/game-table.test.ts
// says in a sentence what is still missing, and which game can be played without having a row at all.

import { newGames, type ListedGame } from './new-games.js';

/** Whose AI each agent of HQ is that checks or writes facts, as the migrations set them up. A person may move a seat in HQ; no test sees that. */
export const AGENT_AI: Readonly<Record<string, 'claude' | 'codex'>> = {
  'question-maker': 'claude', 'quality-judge': 'codex', 'fact-checker': 'codex', 'locale-checker': 'codex', 'day-builder': 'claude', 'show-checker': 'codex',
  'kickoff-writer': 'claude', 'goal-analyst': 'claude', 'goal-checker': 'claude', 'answer-checker-claude': 'claude', 'answer-checker-codex': 'codex',
  'day-judge': 'claude', 'day-judge-second': 'codex',
};

interface Maker { by: 'maker'; id: string }
interface Agents { by: 'agents'; agents: readonly string[]; writer?: string }
interface Code { by: 'code'; test: string; source: string }
interface Person { by: 'person'; does: string }
interface Place { by: 'place'; at: string }
interface Listed { by: 'listed' }
interface NotNeeded { by: 'nobody'; because: string }
interface Open { by: 'open'; id: string }

/** A maker of HQ → Content: its key in harness.flow.ts, or its id in harness.makers.list.ts. */
const maker = (id: string): Maker => ({ by: 'maker', id });
/** `writer`: who wrote it, so that somebody else's AI has to be among those who check. */
const agents = (list: readonly string[], writer?: string): Agents => ({ by: 'agents', agents: list, writer });
/** `file#title`: the active test that holds the factual rule, and the records everything is drawn from. */
const code = (test: string, source: string): Code => ({ by: 'code', test, source });
const person = (does: string): Person => ({ by: 'person', does });
/** `file#text`: where it is done. The text must stand in non-comment code of that file. */
const place = (at: string): Place => ({ by: 'place', at });
/** The list that proves it already names this game (tests/games/game-table.test.ts, LISTS). */
const listed: Listed = { by: 'listed' };
const notNeeded = (because: string): NotNeeded => ({ by: 'nobody', because });
const open = (id: string): Open => ({ by: 'open', id });

export interface Duties {
  /** Who makes its content. */
  writer: Maker | Person | Open;
  /** Whether it is true: an AI of another maker than the writer's, code over records, or a maker that compares it with them every day. */
  facts: Agents | Code | Maker | Open;
  /** Whether the whole thing makes sense: one AI or person at least. Code never does this; only a day with nothing to read goes without. */
  sense: Agents | Person | Listed | NotNeeded | Open;
  /** All twelve languages, before it is played. */
  languages: Agents | Place | NotNeeded | Open;
  /** What is made again before it runs out. */
  refill: Maker | NotNeeded | Open;
  /** Who says that nothing comes any more. */
  alarm: Maker | Place | NotNeeded | Open;
  /** Its page under HQ → Content. */
  page: Listed | Open;
  /** The flag in the game, and the question it is about. */
  reports: Listed | NotNeeded | Open;
  /** Refused answers read again every day. */
  typed: Maker | Listed | NotNeeded | Open;
  /** Taking out what is wrong, or making it again, without writing code. */
  undo: Listed | Place | Open;
  /** What ends a match that nobody can end. */
  stuck: Place | NotNeeded;
}
export type DutyKey = keyof Duties;
export type Duty = Duties[DutyKey];

export interface GameIds {
  /** harness.games.ts */
  hq?: string;
  /** Its kind of question in the older daily set. */
  kind?: string;
  /** room.types.ts, which online games and gated games use too. */
  room?: string;
  /** duel.types.ts */
  duel?: string;
  /** daily-challenges.types.ts */
  daily?: string;
  /** play.games.ts, the cards of the website. */
  cards?: readonly string[];
  /** game-reports.schemas.ts */
  reports?: readonly string[];
  /** practice-questions.ts: its name when it is played against the computer in the browser. */
  practice?: readonly string[];
  /** Its name in the daily check of refused answers. */
  typed?: readonly string[];
  tables?: readonly string[];
}
export interface GameRow {
  name: string;
  ids: GameIds;
  /** Why nobody works on it: it is not on the Play page. Everything else needs its duties. */
  off?: string;
  duties?: Duties;
}

const ROOM = place('src/realtime/services/room-realtime.service.ts#startRecovery');
const ALONE = notNeeded('it is played alone, so nobody waits');
const ATTEMPT = place('src/modules/daily-challenges/verified/attempt.service.ts#startDailyAttemptSweeper');
/** A bad stored day is made again, and its old self kept. */
const READERS = place('src/modules/harness/harness.days.readers.ts#export const mayReplace');
const NOTHING_TYPED = notNeeded('nothing is typed');
const STOCK = maker('stock-alarm');
const FACT_LANGUAGES = place('src/modules/harness/harness.days.facts.ts#LANGS');
const LANGUAGE_CHECK = agents(['locale-checker']);
/** The question bank: Money Drop and the Party Quiz ask from it. */
const BANK = {
  writer: maker('questions'), facts: agents(['fact-checker'], 'question-maker'), sense: agents(['quality-judge']), languages: LANGUAGE_CHECK, refill: maker('questions'),
  undo: place("src/modules/harness/harness.question-checker.ts#SET status = 'published'"),
} as const;
/** The kinds the Daily questions maker takes from drafts. */
const DRAFTS = {
  writer: maker('types'), facts: agents(['answer-checker-claude', 'fact-checker']), sense: listed, languages: LANGUAGE_CHECK, refill: maker('types'),
  undo: place('src/modules/harness/harness.daily-types.ts#async undo('),
} as const;
const OFF = 'It is not on the Play page';

export const GAME_TABLE = {
  // ── against others ──
  'kick-off': {
    name: 'Kick Off', ids: { hq: 'zone-match', room: 'zone_match', cards: ['match'], reports: ['zone-match'] },
    duties: {
      writer: maker('kickoff'), facts: agents(['answer-checker-codex', 'answer-checker-claude'], 'kickoff-writer'), sense: agents(['quality-judge']),
      languages: place('src/modules/harness/harness.content-writer.ts#languages: ROOM_LOCALES'), refill: maker('kickoff'), alarm: STOCK, page: listed, reports: listed,
      typed: NOTHING_TYPED, undo: place('src/modules/room/games/zone-match/zone-match.hq.ts#SET enabled = false'), stuck: ROOM,
    },
  },
  'tic-tac-toe': {
    name: 'Tic Tac Toe', ids: { hq: 'football-grid', cards: ['mini-football-grid'], reports: ['football-grid'], typed: ['tic-tac-toe'] },
    duties: {
      writer: maker('hand-ttt'), facts: open('G70'), sense: open('G01'),
      languages: place('src/modules/football-grid/football-grid.languages.ts#labelGaps'), refill: notNeeded('its boards are dealt again and again'), alarm: place("src/modules/harness/harness.output.ts#of('football-grid', ttt"), page: listed, reports: listed,
      typed: listed, undo: place('src/modules/football-grid/football-grid-hq.repo.ts#offBoards'), stuck: place('src/realtime/services/stale-match-sweeper.service.ts#footballGridService.cancelAdministratively'),
    },
  },
  auction: {
    name: 'Auction', ids: { hq: 'auction', cards: ['auction'], reports: ['auction'] },
    duties: {
      writer: maker('cards'), facts: maker('auction-keeper-prod'), sense: person('puts the packs together'), languages: place("src/modules/harness/harness.game-supply.ts#'Auction', title FROM auction_packs"),
      refill: maker('auction-keeper-prod'), alarm: maker('auction-keeper-prod'), page: listed, reports: listed, typed: NOTHING_TYPED,
      undo: place('src/modules/auction/v2/auction2-packs-admin.ts#async removeCard'), stuck: place('src/realtime/services/auction2-realtime.service.ts#async rearmOnBoot('),
    },
  },
  codenames: {
    name: 'Codenames', ids: { hq: 'codenames', room: 'codenames', cards: ['football-codenames'], reports: ['codenames'], tables: ['codenames_days', 'codenames_word_days', 'codenames_runs'] },
    duties: {
      writer: maker('draw'), facts: agents(['day-judge', 'day-judge-second']), sense: listed, languages: place("src/modules/harness/harness.game-supply.ts#'Codenames', lang, count(*)"), refill: maker('draw'), alarm: STOCK, page: listed,
      reports: listed, typed: NOTHING_TYPED, undo: READERS, stuck: ROOM,
    },
  },
  'football-treble': {
    name: 'Football Treble', ids: { hq: 'football-treble', room: 'football_treble', cards: ['football-treble'], practice: ['treble'], reports: ['football-treble'] },
    // Its questions are the bank's and are looked after there; this is about its list of footballers.
    duties: {
      writer: maker('men'), facts: code('tests/hq/harness.treble-men.test.ts#detects footballers on sale who changed club in January transfers and skips legends', 'the football database'), sense: listed,
      languages: place('src/modules/harness/harness.treble-men.rules.ts#ROOM_LOCALES.filter'), refill: maker('men'), alarm: place("src/modules/harness/harness.output.ts#key: 'treble-stale-men'"), page: listed, reports: listed,
      typed: notNeeded('the game deals only cards with choices'), undo: place('src/modules/harness/harness.treble-men.ts#async put('), stuck: ROOM,
    },
  },
  'party-quiz': {
    name: 'Friends room and Party Quiz', ids: { hq: 'party-quiz', cards: ['friendly'], reports: ['party-quiz'] },
    duties: { ...BANK, alarm: place("src/modules/harness/harness.game-supply.ts#'party-quiz', 'Party Quiz (largest category)'"), page: listed, reports: listed, typed: NOTHING_TYPED, stuck: place('src/realtime/services/stale-match-sweeper.service.ts#startStaleMatchSweeper') },
  },
  'monday-show': {
    name: 'Monday show', ids: { hq: 'orshabatoba' },
    duties: {
      writer: maker('show'), facts: agents(['show-checker'], 'question-maker'), sense: person('approves the pack'), languages: notNeeded('it is played in Georgia only'), refill: maker('show'),
      alarm: place("src/modules/harness/harness.output.ts#if (show) alarms.unshift"), page: listed, reports: notNeeded('a person leads it live and each question is asked once, so a report comes too late to change anything'), typed: open('G21'), undo: place('src/modules/harness/harness.show.ts#async swap'), stuck: place('src/modules/weekend-league/wl-orchestrator.ts#startWlOrchestrator'),
    },
  },

  // ── a new day every day ──
  'daily-tic-tac-toe': {
    name: 'Daily Tic Tac Toe', ids: { hq: 'grid-daily', reports: ['grid-daily'], typed: ['daily-tic-tac-toe'], tables: ['grid_daily_days', 'grid_daily_runs'] },
    duties: {
      writer: maker('draw'), facts: open('G71'), sense: open('G22'),
      languages: place('src/modules/football-grid/football-grid.languages.ts#labelGaps'), refill: maker('draw'), alarm: STOCK, page: listed, reports: listed, typed: listed, undo: place('scripts/grid-daily-seed-days.ts#if (args.write && blocked.length > 0)'), stuck: ALONE,
    },
  },
  'sky-shot': {
    name: 'Sky Shot', ids: { hq: 'sky-shot', reports: ['sky-shot'], tables: ['sky_shot_days', 'sky_shot_runs'] },
    duties: {
      writer: maker('sky-shot-builder'), facts: open('G24'), sense: listed, languages: place('src/modules/sky-shot/sky-shot.library.ts#missingLanguages'), refill: maker('sky-shot-days'), alarm: STOCK, page: listed,
      reports: listed, typed: maker('sky-shot-learner'), undo: place('src/http/routes/admin-sky-shot.routes.ts#/days/:day/swap'), stuck: ALONE,
    },
  },
  draft: {
    name: 'Football Draft', ids: { hq: 'draft', room: 'draft', cards: ['football-draft'], reports: ['draft'], tables: ['draft_days', 'draft_runs_*', 'draft_free_runs'] },
    duties: {
      writer: maker('draw'), facts: open('G68'),
      sense: notNeeded('a day is a league, a formation and a draw: there is nothing to read, and code plays it through first'), languages: notNeeded('a day is a league, a formation and a draw, with no sentence'),
      refill: maker('draw'), alarm: STOCK, page: listed, reports: listed, typed: NOTHING_TYPED, undo: READERS, stuck: ROOM,
    },
  },
  darts501: {
    name: 'Darts 501', ids: { hq: 'darts501', room: 'darts501', cards: ['football-darts-501'], reports: ['darts501'], typed: ['darts'], tables: ['darts501_days', 'darts501_runs'] },
    duties: {
      writer: maker('darts'), facts: maker('fact-verify'), sense: listed, languages: place("src/modules/harness/harness.game-supply.ts#'Darts 501', body->'title'"), refill: maker('darts-days'), alarm: STOCK, page: listed, reports: listed,
      typed: listed, undo: listed, stuck: ROOM,
    },
  },
  connections: {
    name: 'Connections', ids: { hq: 'conexiones', room: 'conexiones', cards: ['conexiones-futboleras'], reports: ['conexiones'], tables: ['conexiones_days', 'conexiones_runs'] },
    duties: {
      writer: maker('draw'), facts: code('tests/hq/harness.days.connections.test.ts#counts a club as his only when the page has games for it, and as not his only when his career rules it out', 'the checked answers of Tic Tac Toe and career pages'), sense: listed, languages: FACT_LANGUAGES, refill: maker('draw'), alarm: STOCK,
      page: listed, reports: listed, typed: NOTHING_TYPED, undo: listed, stuck: ROOM,
    },
  },
  'top-10': {
    name: 'Top 10', ids: { hq: 'tenable', room: 'tenable', cards: ['tenable'], reports: ['tenable'], typed: ['tenable'], tables: ['tenable_days', 'tenable_runs'] },
    duties: {
      writer: maker('draw'), facts: open('G67'), sense: listed, languages: place('src/modules/harness/harness.days.top10.ts#TENABLE_LOCALES'),
      refill: maker('draw'), alarm: STOCK, page: listed, reports: listed, typed: listed, undo: listed, stuck: ROOM,
    },
  },
  'what-minute': {
    name: 'What Minute?', ids: { hq: 'minuto', room: 'minuto', duel: 'minuto', cards: ['minuto'], reports: ['minuto'], tables: ['minuto_days', 'minuto_runs'] },
    duties: {
      writer: maker('days'), facts: code("tests/hq/harness.days.minuto.test.ts#refuses a round whose checked goal or official minute is not the candidate's", 'the organisers’ own match records'), sense: listed, languages: place('src/modules/harness/harness.days.minuto.ts#ADDED_LOCALES'), refill: maker('days'), alarm: STOCK, page: listed, reports: listed,
      typed: notNeeded('a minute is typed, not a name'), undo: place('src/modules/minuto/minuto.seed.ts#ON CONFLICT (day) DO UPDATE SET number = EXCLUDED.number, content_version = EXCLUDED.content_version, goals = EXCLUDED.goals'), stuck: ROOM,
    },
  },
  'played-for-both': {
    name: 'Played for Both', ids: { hq: 'shared-player', room: 'shared_player', cards: ['shared-player'], reports: ['shared-player'], typed: ['played-for-both'], tables: ['shared_player_days', 'shared_player_runs'] },
    duties: {
      writer: maker('draw'), facts: code('tests/hq/harness.days.pairs.test.ts#counts a footballer for a club only when his own page has games for him there', 'career pages, the checked answers of Tic Tac Toe and official matches'), sense: listed, languages: FACT_LANGUAGES, refill: maker('draw'), alarm: STOCK, page: listed,
      reports: listed, typed: listed, undo: listed, stuck: ROOM,
    },
  },
  'name-chain': {
    name: 'Name Chain', ids: { hq: 'name-chain', room: 'name_chain', cards: ['name-chain'], reports: ['name-chain'], typed: ['name-chain'], tables: ['name_chain_days', 'name_chain_runs'] },
    duties: {
      writer: maker('draw'), facts: open('G66'), sense: notNeeded('a day is a list of footballers and a draw: there is nothing to read'), languages: notNeeded('a day is a list of footballers and a draw, with no sentence'),
      refill: maker('draw'), alarm: STOCK, page: listed, reports: listed, typed: listed, undo: place('src/modules/wordgame-daily/wordgame-daily.seed.ts#ON CONFLICT (day) DO UPDATE SET number = EXCLUDED.number, content_version = EXCLUDED.content_version'), stuck: ROOM,
    },
  },
  horserace: {
    name: 'Horserace', ids: { hq: 'football-race', room: 'football_race', cards: ['football-horserace'], reports: ['football-race'], tables: ['football_race_days', 'football_race_runs'] },
    duties: {
      writer: maker('draw'), facts: code('tests/hq/harness.days.checks.test.ts#holds the numbers and the names against our records', 'results of tournaments'), sense: notNeeded('a day is four teams over numbers: there is nothing to read, and code runs the race first'),
      languages: place("src/modules/harness/harness.game-supply.ts#'Horserace', lang, count(*)"), refill: maker('draw'), alarm: STOCK, page: listed, reports: listed, typed: NOTHING_TYPED, undo: listed, stuck: ROOM,
    },
  },
  'odd-one-out': {
    name: 'Odd One Out', ids: { hq: 'dato-falso', room: 'dato_falso', cards: ['dato-falso-futbolero'], reports: ['dato-falso'], tables: ['dato_falso_days', 'dato_falso_runs'] },
    duties: {
      writer: maker('draw'), facts: code('tests/hq/harness.days.oddone.test.ts#says nothing false of somebody whose page could not be read in full', 'the checked answers of Tic Tac Toe and career pages'), sense: listed, languages: FACT_LANGUAGES, refill: maker('draw'), alarm: STOCK,
      page: listed, reports: listed, typed: NOTHING_TYPED, undo: listed, stuck: ROOM,
    },
  },
  minesweeper: {
    name: 'Minesweeper', ids: { hq: 'buscaminas', room: 'buscaminas', duel: 'buscaminas', cards: ['buscaminas'], reports: ['buscaminas'], tables: ['buscaminas_days', 'buscaminas_runs'] },
    duties: {
      writer: maker('draw'), facts: code('tests/hq/harness.days.mines.test.ts#is right about every card it can deal, on both sides', 'the checked answers of Tic Tac Toe and career pages'), sense: listed, languages: FACT_LANGUAGES, refill: maker('draw'), alarm: STOCK,
      page: listed, reports: listed, typed: NOTHING_TYPED, undo: listed, stuck: ROOM,
    },
  },
  'who-am-i': {
    name: 'Who Am I?', ids: { hq: 'pistas', room: 'pistas', duel: 'pistas', cards: ['pistas'], reports: ['pistas'], typed: ['pistas'], tables: ['pistas_days', 'pistas_runs'] },
    duties: {
      writer: maker('days'), facts: agents(['fact-checker'], 'day-builder'), sense: listed, languages: place('src/modules/harness/harness.days.languages.ts#DAY_LOCALES'), refill: maker('days'), alarm: STOCK, page: listed,
      reports: listed, typed: listed, undo: listed, stuck: ROOM,
    },
  },

  // ── the older daily set, one row for each kind ──
  'money-drop': {
    name: 'Money Drop', ids: { kind: 'mcq_single', daily: 'moneyDrop', cards: ['daily-moneyDrop'], reports: ['daily-challenges'] },
    duties: { ...BANK, alarm: place("src/modules/harness/harness.game-supply.ts#'moneyDrop', 'Money Drop'"), page: listed, reports: listed, typed: NOTHING_TYPED, stuck: ATTEMPT },
  },
  countdown: {
    name: 'Countdown', ids: { kind: 'countdown_list', daily: 'countdown', room: 'countdown', cards: ['daily-countdown'], reports: ['countdown', 'daily-challenges'], typed: ['countdown'] },
    duties: { ...DRAFTS, alarm: place("src/modules/harness/harness.game-supply.ts#'countdown', 'Countdown'"), page: listed, reports: listed, typed: listed, stuck: ROOM },
  },
  'career-path': {
    name: 'Career Path', ids: { kind: 'career_path', daily: 'careerPath', room: 'career_path', cards: ['daily-careerPath'], reports: ['career-path', 'daily-challenges'], typed: ['career-path'] },
    duties: { ...DRAFTS, alarm: place("src/modules/harness/harness.game-supply.ts#'careerPath', 'Career Path'"), page: listed, reports: listed, typed: listed, stuck: ROOM },
  },
  'card-detective': {
    name: 'Card Detective', ids: { hq: 'card-detective', daily: 'cardDetective', cards: ['daily-cardDetective'], reports: ['daily-challenges'], typed: ['card-detective'], tables: ['card_detective_days'] },
    duties: {
      writer: maker('draw'), facts: agents(['day-judge', 'day-judge-second']), sense: listed, languages: place('src/modules/harness/harness.days.cards.ts#rows.filter((r) => languagesOf(r, words).length === CARD_LOCALES.length)'), refill: maker('draw'), alarm: STOCK, page: listed, reports: listed, typed: listed, undo: listed, stuck: ATTEMPT,
    },
  },
  'missing-xi': {
    name: 'Missing XI', ids: { kind: 'missing_xi', daily: 'missingXi', cards: ['lab-missing-xi'], reports: ['daily-challenges'], typed: ['missing-xi'] },
    duties: {
      writer: maker('missing-xi-prod'), facts: DRAFTS.facts, sense: listed, languages: place('src/modules/harness/harness.daily-pool-health.ts#export function missingXiLacks'), refill: maker('missing-xi-prod'), alarm: place("src/modules/harness/harness.daily-pool-health.ts#'missing-xi'"), page: listed, reports: listed, typed: listed,
      undo: DRAFTS.undo, stuck: ATTEMPT,
    },
  },
  'pass-chain': {
    name: 'Pass Chain', ids: { kind: 'pass_chain', daily: 'passChain', cards: ['daily-passChain'], reports: ['daily-challenges'], typed: ['pass-chain'] },
    duties: {
      writer: maker('pass-chain-puzzles-prod'), facts: DRAFTS.facts, sense: listed, languages: place('src/modules/harness/harness.daily-pool-health.ts#export function passChainLacks'), refill: maker('pass-chain-puzzles-prod'), alarm: place("src/modules/harness/harness.daily-pool-health.ts#'pass-chain'"), page: listed, reports: listed, typed: listed, undo: place("src/modules/harness/harness.doubts.fix.ts#pass_chain: 'passChain'"),
      stuck: ATTEMPT,
    },
  },
  'closest-wins': {
    name: 'Closest Wins', ids: { hq: 'aproximado', kind: 'stat_sniper', daily: 'statSniper', room: 'aproximado', cards: ['daily-statSniper'], reports: ['aproximado', 'daily-challenges'] },
    duties: {
      writer: maker('share'), facts: agents(['answer-checker-codex', 'answer-checker-claude'], 'kickoff-writer'), sense: listed, languages: place("src/modules/harness/harness.game-supply.ts#'Closest Wins', body->'prompt'"), refill: maker('share'), alarm: place("src/modules/harness/harness.game-supply.ts#'statSniper', 'Closest Wins daily'"), page: listed,
      reports: listed, typed: notNeeded('a number is typed, not a name'), undo: place('src/modules/harness/harness.closest-wins.ts#SET enabled = false'), stuck: ROOM,
    },
  },

  'guess-the-goal': {
    name: 'Guess the Goal', ids: { hq: 'guess-the-goal', cards: ['mini-guess-the-goal'], reports: ['guess-the-goal'] },
    duties: {
      writer: maker('goals'), facts: agents(['goal-checker', 'fact-checker'], 'goal-analyst'), sense: agents(['goal-reader', 'goal-looker']), languages: place('src/modules/harness/harness.goal-texts.ts#ROOM_LOCALES'),
      refill: maker('goals'), alarm: place("src/modules/harness/harness.output.ts#of('guess-the-goal', goals"), page: listed, reports: listed, typed: notNeeded('the goal is picked from four'),
      undo: place("src/modules/harness/harness.goal-boards.ts#SET status = 'draft'"), stuck: ALONE,
    },
  },

  // ── not on the Play page ──
  'last-answer': { name: 'Last Answer Standing', off: OFF, ids: { hq: 'ultimo', room: 'ultimo', duel: 'ultimo', reports: ['ultimo'], typed: ['ultimo'], tables: ['ultimo_days', 'ultimo_runs'] } },
  'squad-spin': { name: 'Squad Spin', off: OFF, ids: { hq: 'squad-spin', cards: ['mini-squad-spin'], reports: ['squad-spin'], typed: ['squad-spin'] } },
  'free-kicks': { name: 'Free Kicks', off: OFF, ids: { hq: 'free-kicks', cards: ['mini-final-third'], reports: ['free-kicks'] } },
  'road-to-goal': { name: 'Road to Goal', off: OFF, ids: { hq: 'road-to-goal' } },
  'trivia-mines': { name: 'Trivia Mines', off: OFF, ids: { hq: 'trivia-mines' } },
  'true-false': { name: 'True or False', off: OFF, ids: { kind: 'true_false', daily: 'trueFalse', cards: ['daily-trueFalse'] } },
  'higher-lower': { name: 'Higher or Lower', off: OFF, ids: { kind: 'high_low', daily: 'highLow' } },
  imposter: { name: 'Imposter', off: OFF, ids: { kind: 'imposter_multi_select', daily: 'imposter' } },
  'football-logic': { name: 'Football Logic', off: OFF, ids: { kind: 'football_logic', daily: 'footballLogic' } },
  'put-in-order': { name: 'Put in Order', off: OFF, ids: { kind: 'put_in_order', daily: 'putInOrder' } },
  clues: { name: 'Who Am I? (the older one)', off: 'Its place was taken by Who Am I?', ids: { kind: 'clue_chain', daily: 'clues', typed: ['who-am-i'] } },
  'fifa-cards': { name: 'Card quiz (the older one)', off: 'Its place was taken by Card Detective', ids: { daily: 'fifaCards' } },
  'football-chess': { name: 'Football Chess', off: OFF, ids: { cards: ['football-chess'], practice: ['chess'] } },
  'old-kickoff': { name: 'Old Kickoff', off: 'Only the phone app still plays it', ids: { hq: 'ranked' } },
  'friendly-kickoff': { name: 'Friendly Kickoff', off: 'Only the phone app still plays it', ids: { hq: 'friendly' } },
  'weekend-league': { name: 'Weekend League', off: 'It is paused', ids: { hq: 'weekend-league' } },
  'partner-games': { name: 'Partner games', off: 'They are on the partner’s site', ids: { hq: 'partner-games', tables: ['partner_mines_runs', 'partner_rtg_runs'] } },
  // Rows of HQ that stand for several games at once.
  duels: { name: 'Friend duels', off: 'A way to play other games', ids: { hq: 'duels' } },
  'daily-challenges': { name: 'Daily challenges', off: 'Each kind has its own row', ids: { hq: 'daily-challenges' } },
} as const satisfies Readonly<Record<string, GameRow>>;
export type GameKey = keyof typeof GAME_TABLE;

const newRow = (g: ListedGame): GameRow & { key: string } => ({
  key: g.key, name: g.name, ids: { hq: g.key, cards: [g.key], reports: [g.key], tables: [g.days, g.runs], ...(g.typed ? { typed: [g.typed.check] } : {}) },
  duties: {
    writer: maker('draw'), facts: code(g.facts.test, g.facts.source), sense: listed, languages: place('src/modules/harness/harness.days.new.ts#dayLanguageFaults(code, parts)'), refill: maker('draw'), alarm: STOCK, page: listed,
    reports: listed, typed: g.typed ? listed : notNeeded('players pick from choices; nothing is typed'), undo: listed,
    stuck: g.clocked ? place('src/modules/new-games/new-games.service.ts#settleOverdue') : ALONE,
  },
});

/** The rows as plain data, in their order: the table, then the games of new-games.ts. */
export const gameRows = (): Array<GameRow & { key: string }> => [...Object.entries(GAME_TABLE as Readonly<Record<string, GameRow>>).map(([key, row]) => ({ key, ...row })), ...newGames.map(newRow)];
