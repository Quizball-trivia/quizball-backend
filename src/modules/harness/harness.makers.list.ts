import type { FlowInput, FlowMaker } from './harness.flow.js';

// Everything that makes, checks or loads game content by itself or by hand and is NOT one of HQ's own agents. HQ →
// Content → Live map → Makers shows this list with a switch beside each. This file says what each one is; whether it
// may run and what it last said is in harness.makers. A new timer or loop belongs here before it is started.

/** Where it runs. A machine may only report for the makers that live on it. */
export type MakerHost = 'server' | 'facts' | 'desk' | 'game' | 'hand';
/** switch: HQ turns it on and off. own: it has its own switch elsewhere. none: nothing to switch. */
export type MakerControl = 'switch' | 'own' | 'none';

export interface MakerInfo {
  id: string;
  name: string;
  host: MakerHost;
  /** Which box of the live map it belongs to. */
  on: FlowMaker | FlowInput;
  games: string;
  /** When it starts, Georgia time. */
  when: string;
  what: string;
  why: string;
  /** What it changes, in plain words. */
  writes: string;
  /** Changes what players meet: HQ asks before switching it off. */
  live: boolean;
  /** What it costs in AI; null: none. */
  ai: string | null;
  control: MakerControl;
  /** Minutes between two runs; a longer silence is late. null: no rhythm. */
  every: number | null;
  /** How long it may be off before players notice, and what they notice. */
  offFor: string;
  /** May "Run now" start it. */
  canRun: boolean;
  /** Built and tested, but nobody has started it yet. Take this off when it is started. */
  waits?: true;
  /** Additional harness.policies boolean switch that must also be true for this maker to run (starts OFF). */
  requiresPolicy?: string;
}

const DAY = 1_440;
const FACTS_GAMES = 'Tic Tac Toe, Darts 501, and every game that will read the football database';
type Given = Pick<MakerInfo, 'id' | 'name' | 'when' | 'what' | 'why' | 'writes' | 'offFor'> & Partial<MakerInfo>;
/** A timer on the facts computer that feeds the shared football database. HQ cannot start one on a person's computer. */
const facts = (m: Given): MakerInfo => ({ host: 'facts', on: 'facts', games: FACTS_GAMES, live: false, ai: null, control: 'switch', every: DAY, canRun: m.host !== 'desk', ...m });
const ttt = (m: Given): MakerInfo => facts({ games: 'Tic Tac Toe', on: 'answerer', ...m });
/** Runs inside the game server. */
const game = (m: Given & Pick<MakerInfo, 'on' | 'games'>): MakerInfo => ({ host: 'game', live: true, ai: null, control: 'switch', every: null, canRun: false, ...m });
/** A script someone starts. */
const hand = (m: Pick<MakerInfo, 'id' | 'name' | 'games' | 'what' | 'writes'> & Partial<MakerInfo>): MakerInfo => ({
  host: 'hand', on: 'hand', when: 'Only when a person starts it', why: 'No agent makes this content yet.', live: false, ai: null, control: 'none', every: null, offFor: 'The game stops when its stored days end.', canRun: false, ...m,
});

export const OUTSIDE_MAKERS: readonly MakerInfo[] = [
  // ── the HQ server, beside the agents ──
  {
    id: 'sky-shot-builder', name: 'Sky Shot builder', host: 'server', on: 'longshot', games: 'Sky Shot', when: 'Always on; looks every 10 minutes', every: 90, live: false, control: 'switch', canRun: false,
    what: 'Thinks up questions, lists every right answer, has Opus check the facts and GPT read them as the players will, and loads the ones both approve. When GPT has no room they wait.', why: 'The game needs 7 new questions a day.',
    writes: 'Finished questions. Another job checks them once more and copies them to the live game twice a day.', ai: 'The biggest AI user here, on subscriptions we already pay for.', offFor: 'Until the ready questions run out.',
  },
  {
    id: 'quiz-pages', name: 'Quiz page agent', host: 'server', on: 'questions', games: 'Quiz pages on the website', when: 'Always on; at most 2 new pages and 8 updates a day', every: 2 * DAY, live: true, control: 'switch', canRun: false,
    what: 'Picks clubs and teams, builds a quiz page from our bank, checks it, publishes it and refreshes old ones.', why: 'Brings people from search engines.',
    writes: 'Quiz pages on the live website.', ai: 'On a subscription we already pay for.', offFor: 'As long as you like: the pages stay, no new ones come.',
  },
  {
    id: 'old-question-line', name: 'Old question line', host: 'server', on: 'oldline', games: 'Daily challenges, old ranked bank', when: 'Every day at 05:00', every: DAY, live: false, control: 'own', canRun: false,
    what: 'Writes, checks and translates question drafts and puts them in a review queue.', why: 'It was the first question factory, before HQ.',
    writes: 'Question drafts in the live database. The Daily questions maker, when it is on, checks some of them each day.', ai: 'On a subscription we already pay for.', offFor: 'As long as you like: a draft reaches no player until agents have checked it.',
  },
  {
    id: 'auction-values-monthly', name: 'Monthly footballer import', host: 'server', on: 'matchdata', games: 'Auction', when: 'The 1st of each month at 07:00', every: 31 * DAY, live: false, control: 'switch', canRun: true,
    what: 'Refreshes footballers for the Auction. Market values stand since June 2026: their source refuses us.', why: 'Card prices should follow the market.', writes: 'Footballers and values on staging.', ai: null, offFor: 'A few months: values move slowly.',
  },

  // ── the facts computer ──
  facts({ id: 'squad-reader', name: 'Squad reader', when: 'Every day at 00:30', what: 'Reads squads and match counts slowly and adds them to the football database.', why: 'The newest season.', writes: 'Squads in the football database.', offFor: 'The newest season gets old.' }),
  facts({ id: 'world-careers', name: 'World careers', when: 'Every day at 02:00, about 95 minutes', what: 'Reads again the encyclopedia pages that changed and builds a new careers file, if its safety checks hold.', why: 'Careers of footballers for many games.', writes: 'The careers file.', offFor: 'Careers stop getting fresher.' }),
  facts({ id: 'kickoff-numbers', name: 'Kick Off number facts', games: 'Kick Off', when: 'Every day at 03:30', what: 'Counts number facts again from match data.', why: 'Kick Off number questions are written from them.', writes: 'Fact files for the Kick Off writer.', offFor: 'The last good files stay in use.' }),
  facts({ id: 'career-store', name: 'Football database rebuild', when: 'Every day at 05:30', what: 'Builds a fresh, checked copy of the football database and swaps it in.', why: 'The main store of who played where.', writes: 'The football database.', offFor: 'About 3 days. Then Tic Tac Toe loses its match proof.' }),
  facts({ id: 'old-careers', name: 'Older careers reader', when: 'Every day at 23:00', what: 'Reads the careers of older footballers, 50 batches a night.', why: 'Fills careers from before 2012.', writes: 'Files the database rebuild takes in.', offFor: 'The backlog stops shrinking.' }),
  facts({ id: 'season-pages', name: 'Season page reader', when: 'Every day at 03:20', what: "Reads this season's club pages of the encyclopedia: who plays there and who has played, and fetches footballers we do not have.", why: 'New transfers and young players were missing until somebody edited their own page.', writes: 'Files the database rebuild takes in at 05:30.', offFor: 'A few weeks: new transfers come later.' }),
  facts({ id: 'world-leagues', name: 'World league history', when: 'Every day at 21:30', what: 'Updates public result archives and league pages.', why: 'League history from everywhere.', writes: 'League records in the football database.', offFor: 'History stops growing.' }),
  facts({ id: 'league-pages', name: 'League page reader', when: '07:20, 10:20, 13:20, 16:20 and 19:20', every: 13 * 60, what: 'The same league reader in small daytime portions. Steps aside for bigger jobs.', why: 'Finishes the backlog sooner.', writes: 'League records in the football database.', offFor: 'The backlog shrinks slower.' }),
  facts({ id: 'georgian-sheets', name: 'Georgian match sheets', when: 'Every hour', every: 60, what: 'Reads up to 12 match pages of the Georgian league an hour.', why: 'Georgian football facts.', writes: 'Georgian matches in the football database.', offFor: 'The Georgian archive stops growing.' }),
  facts({ id: 'regional-archives', name: 'Regional archives', when: 'Every hour', every: 60, what: 'Reads the pages of small regional archives.', why: 'More sources for the same fact.', writes: 'Regional pages in the football database.', offFor: 'Nothing players see.' }),
  facts({ id: 'german-goals', name: 'German league goals', when: 'Every day at 18:15', what: 'Reads German league matches and goals.', why: 'Goal minutes and scorers.', writes: 'German matches in the football database.', offFor: 'German results stop.' }),
  facts({ id: 'match-archives', name: 'Big match archives', when: 'Sundays at 15:15', every: 7 * DAY, what: 'Refreshes large open match archives.', why: 'Line-ups and match events.', writes: 'Match archives in the football database.', offFor: 'Nothing players see yet.' }),
  // ── the guard of the football database ──
  facts({ id: 'facts-gate', name: 'Safety gate', control: 'none', canRun: false, when: 'After each rebuild, before the new copy is used', what: 'Runs eight tests on a new copy of the football database. One failed test keeps the old copy in use.', why: 'A bad night must not replace good facts.', writes: 'A yes or a no, with the reason.', offFor: 'A bad copy could get in unseen.' }),
  facts({ id: 'facts-gaps', name: 'Nightly gap count', when: 'Every day at 06:30', what: 'Counts every kind of fault in the football database and lists the cases players meet most.', why: 'We see each morning whether it got better or worse.', writes: 'The faults you see under Football database.', offFor: 'Faults are not counted. Nothing players see.' }),
  facts({ id: 'facts-watch', name: 'Watchman', every: DAY, when: '08:30 and 12:30', what: 'Looks whether every night job ran, and whether it brought something in.', why: 'Jobs used to end well and bring nothing for weeks.', writes: 'The list "Is everything really running?" above.', offFor: 'A dead job is seen late.' }),
  facts({ id: 'football-copy', name: 'Football numbers for HQ', when: 'Every day at 10:30', what: 'Counts clubs, footballers and faults in the football database and sends them here, slowly.', why: 'This page must show what the games use today.', writes: 'The page Football data.', offFor: 'The page shows old numbers. Nothing players see.' }),
  facts({ id: 'facts-fixer', name: 'Nightly gap fixer', waits: true, canRun: false, when: 'Every night, after the gap count, once its computer has its own login to both AIs', ai: 'Paid by use. It stops at $5 a day.', what: 'Takes the cases players meet most, looks for the answer in sources we may read, and proposes a fix. Two checks must agree.', why: 'The database gets better every day without a person.', writes: 'Fixes for the next copy. The safety gate decides.', offFor: 'Gaps stay as they are.' }),
  facts({ id: 'refused-answers', name: 'Refused answers', on: 'answerer', games: 'All games with typed names', when: 'Every day, after the typed-answer check', what: 'Reads every answer the games refused, finds the right ones, says why each was refused, and prepares the fix.', why: 'Nobody should lose with a right answer.', writes: 'The page Refused answers. Proven answers wait for the next load.', offFor: 'Right answers we refuse are not found.' }),
  facts({ id: 'sky-shot-live', name: 'Sky Shot, new questions to the live game', on: 'longshot', games: 'Sky Shot', live: true, every: 13 * 60, when: '08:10 and 20:10', what: 'Takes the questions the builder approved, checks them once more and copies the good ones to the live game.', why: 'Before, a person had to copy them.', writes: 'New questions in the live game.', offFor: 'Until the ready questions run out, about a week.' }),
  facts({ id: 'darts-days', name: 'Darts 501, new days', on: 'days', games: 'Darts 501', live: true, when: 'Every day at 12:20', what: 'Counts which boards the football database can make, checks them against every rule and adds new days until 45 are ready.', why: 'Before, a person had to build every day.', writes: 'New days in the live game. It never changes a day that is there.', offFor: 'Until the ready days run out, about 6 weeks.' }),
  facts({ id: 'auction-keeper-staging', name: 'Auction footballers, staging', waits: true, on: 'answerer', games: 'Auction', when: 'Every day at 10:50', what: 'Compares the clubs of every footballer in Auction with the football database, adds a club that is missing, takes out a wrong one, puts him in the right club and league pack, and brings in footballers who are missing.', why: 'The lists were made once: transfers and mistakes stayed in the game.', writes: 'Staging.', offFor: 'A few weeks: new transfers are missing.' }),
  facts({ id: 'auction-keeper-prod', name: 'Auction footballers, live', on: 'answerer', games: 'Auction', live: true, when: 'Every day at 11:00', what: 'The same for the live game. It stops itself when a night would change too much.', why: 'The lists were made once: transfers and mistakes stayed in the game.', writes: 'The footballers and packs of the live game.', offFor: 'A few weeks: new transfers are missing.' }),
  facts({ id: 'transfer-watcher', name: 'Transfer Watcher', on: 'matchdata', games: 'Tic Tac Toe first, then every game with typed names', when: 'Every day at 08:00', what: 'Reads which clubs play in which league and every transfer of the season, takes the news of the Transfer Scout, and looks whether our database and the games know each one.', why: 'A footballer who changed club must count for his new club and league after his first match.', writes: 'The transfer list the morning update of Tic Tac Toe reads. HQ shows it under Transfers.', offFor: 'A few days in a transfer window, weeks outside it.' }),
  facts({ id: 'typed-answer-check', name: 'Daily typed-answer check (old)', on: 'answerer', games: 'All games with typed names', when: 'Every day at 07:00', what: "Replays yesterday's typed answers and lists the right ones we refused.", why: 'Refused answers and the Tic Tac Toe morning update start from its list.', writes: 'A report. Its own fixes are not used: some put a fact on the wrong man.', offFor: 'A few days: then both work from old cases.' }),
  facts({ id: 'judge-test', name: 'Weekly judge test', on: 'answerer', games: 'Tic Tac Toe and games with typed names', when: 'Mondays at 07:20', every: 7 * DAY, what: 'Feeds made-up right and wrong answers through the real judges.', why: 'Finds judge mistakes before players do.', writes: 'A report.', offFor: 'A few weeks: judge mistakes are found later.' }),
  ttt({ id: 'ttt-morning', name: 'Tic Tac Toe morning answers, staging', when: 'Every day at 08:45', what: 'Finds right answers that are missing, builds a new checked answer list and switches it on.', why: 'Fills answer gaps every day.', writes: 'The answer list on staging.', offFor: 'The staging list stops growing.' }),
  ttt({ id: 'ttt-morning-live', name: 'Tic Tac Toe morning answers, live', when: 'Every day at 09:10', live: true, what: 'The same for the live game. It stops itself when a right answer would get lost or the size is unusual.', why: 'Fills answer gaps every day.', writes: 'The live answer list.', offFor: 'A few weeks: new transfers are refused.' }),
  ttt({ id: 'ttt-country-boards', name: 'Country boards', when: 'Every day at 12:15, when HQ ordered some', live: true, what: 'Makes new Tic Tac Toe boards about one country out of clues the answer list already knows, by rules that can be counted. No AI.', why: 'A country’s own daily boards run out.', writes: 'A set of boards for the live game. The next morning update checks each one before players can get it.', offFor: 'A month: HQ orders when a country has less than 30 days left.' }),
  ttt({ id: 'ttt-refusals-staging', name: 'Instant refusals, staging', when: 'Every day at 09:30', what: 'Works out which squares each career rules out.', why: 'A clear wrong answer is refused at once and explained.', writes: 'Staging.', offFor: '5 days.' }),
  ttt({ id: 'ttt-refusals', name: 'Instant refusals, live', when: 'Every day at 09:50', live: true, what: 'Works out which squares each career rules out.', why: 'A clear wrong answer is refused at once and explained.', writes: 'The live game.', offFor: '5 days.' }),
  ttt({ id: 'ttt-pages-staging', name: 'Career pages, staging', when: 'Every day at 10:15', what: 'Keeps a short career page for each footballer.', why: 'New days of Odd One Out, Connections, Minesweeper and Played for Both are made from it.', writes: 'Staging.', offFor: '2 weeks.' }),
  ttt({ id: 'ttt-pages', name: 'Career pages, live', when: 'Every day at 11:15', live: true, what: 'Keeps a short career page for each footballer.', why: 'New days of Odd One Out, Connections, Minesweeper and Played for Both are made from it.', writes: 'The live game.', offFor: '2 weeks. Then those four games get no new days.' }),
  facts({ id: 'shared-player-lists-staging', name: 'Played for Both answers, staging', on: 'answerer', games: 'Played for Both', when: 'Every day at 11:40', what: 'Compares the answer list of every pair of clubs with the football database and adds the footballers who are proven at both.', why: 'The lists were made once and refused right answers.', writes: 'Staging.', offFor: 'A few weeks: new transfers are refused.' }),
  facts({ id: 'shared-player-lists-prod', name: 'Played for Both answers, live', on: 'answerer', games: 'Played for Both', live: true, when: 'Every day at 11:50', what: 'The same for the live game: friend rooms, online and the days to come. It stops itself when a night would change too much.', why: 'The lists were made once and refused right answers.', writes: 'The live game. It only adds, and never to a day that has begun.', offFor: 'A few weeks: new transfers are refused.' }),
  facts({ id: 'squad-spin-lists-staging', name: 'Squad Spin answers, staging', waits: true, on: 'answerer', games: 'Squad Spin', when: 'Every day at 06:20', what: 'Compares the answer lists with the football database, adds the footballers that are missing and sets the prize so the game pays out as before.', why: 'The lists were made once and refused right answers.', writes: 'Staging.', offFor: 'A few weeks: new transfers are refused.' }),
  facts({ id: 'squad-spin-lists-prod', name: 'Squad Spin answers, live', on: 'answerer', games: 'Squad Spin', live: true, when: 'Every day at 06:40', what: 'The same for the live game. It stops itself when a night would change too much.', why: 'The lists were made once and refused right answers.', writes: 'The live game.', offFor: 'A few weeks: new transfers are refused.' }),
  facts({ id: 'squad-spin-price-prod', name: 'Squad Spin prize check', on: 'answerer', games: 'Squad Spin', when: 'Every day at 04:08', what: 'Checks that the prizes of the new day fit the answer lists. It only looks.', why: 'Longer lists make spins easier; the prize must follow the same day.', writes: 'Nothing. It reports a wrong prize here.', offFor: 'A day: a wrong prize would not be seen.' }),
  facts({ id: 'treble-men', name: 'Football Treble footballers', waits: true, on: 'men', games: 'Football Treble', when: 'Every day at 11:20', what: 'Looks whether every footballer on sale is still at his club. For one who left it takes the best known man of that league who is not on sale yet, with the same points.', why: 'The list was made once: men who left their club stayed in the game.', writes: 'A new list for HQ, which checks it. It reaches players only after the Quality Reader has read it.', offFor: 'A few weeks: new transfers are missing.' }),
  facts({ id: 'missing-xi-prod', name: 'Missing XI line-ups, live', on: 'answerer', games: 'Missing XI', live: true, requiresPolicy: 'types.missing_xi', when: 'Every day at 12:30', what: 'Finds line-ups of World Cups and Copa Américas that the football database and the Wikipedia page of the match agree on, man by man, with shirts, places and score, and puts them in as drafts. The Daily questions maker checks each one and publishes the good ones. It adds none while 60 still wait.', why: 'Every line-up came from a script a person ran.', writes: 'Drafts in the live question bank. Players see none of them before the Daily questions maker has passed it.', offFor: 'As long as line-ups still wait: nobody misses anything until then.' }),
  facts({ id: 'country-careers-prod', name: 'Careers for one country, live', on: 'answerer', games: 'Career Path', live: true, when: 'Every night at 01:20, when HQ ordered some', what: 'Makes careers of footballers with at least 20 matches for their country whom the game does not have yet, the best known at home first, and hands them in for the countries HQ ordered some for. The Daily questions maker checks each one and publishes the good ones. No AI.', why: 'A country’s own careers last less than 30 days.', writes: 'Drafts in the live question bank, never more than HQ ordered. Players see none of them before the Daily questions maker has passed it.', offFor: 'Three days: then HQ gives an order up that nobody filled.' }),
  facts({ id: 'pass-chain-prod', name: 'Pass Chain clubs and footballers, live', on: 'answerer', games: 'Pass Chain', live: true, when: 'Every day at 12:00', what: 'Gives the game the clubs and well-known footballers that the football database has and the game has not. It stops itself when a night would change too much, or when a name that worked would stop working.', why: 'The game had its own old list: footballers without some of their clubs, and many well-known ones missing.', writes: 'The live game. It only adds.', offFor: 'A few weeks: new transfers are refused.' }),
  facts({ id: 'daily-player', name: 'Daily player', on: 'answerer', games: 'Every game on the Play page', when: 'Every day at 06:45', what: 'Plays every game with the stored content of today and the next 30 days, in all 12 languages: is the day there, is the right answer accepted and a wrong one refused, is every text translated, can the round be finished.', why: 'We meet a mistake before players do.', writes: 'Nothing in the games. It only reads, and shows its faults here.', offFor: 'A day: a broken day would be found by players first.' }),
  facts({ id: 'pass-chain-puzzles-prod', name: 'Pass Chain puzzles, live', on: 'answerer', games: 'Pass Chain', live: true, requiresPolicy: 'types.pass_chain', when: 'Every day at 12:45', what: 'Builds new puzzles from the footballers the game knows: two well-known men who never shared a club or a coach, and a way between them over clubs two sources agree on. It puts them in as drafts, and the Daily questions maker checks each one and publishes the good ones. It adds none while 60 still wait.', why: 'Every puzzle came from a script a person ran.', writes: 'Drafts in the live question bank. Players see none of them before the Daily questions maker has passed it.', offFor: 'As long as puzzles still wait: nobody misses anything until then.' }),
  facts({ id: 'stock-alarm', name: 'Low content alarm', on: 'draw', games: 'All daily games', when: '11:00 and 19:00', every: 16 * 60, what: 'Sends a message when a game runs low on content or a job looks stopped.', why: 'Nothing warned us before.', writes: 'Messages to the team.', offFor: 'No warnings at all.' }),

  ttt({ id: 'career-proofs', name: 'Match proof', live: true, when: 'Every day at 10:45, after the new answer lists', what: "Matches the game's footballers to people in the football database and copies the proof that each one played for his clubs, first to the test game, then to the live game.", why: 'An answer proven by a match is accepted at once.', writes: 'Staging, then the live game. The live game is left alone when the test game went wrong.', offFor: '5 days. Then the proof runs out.' }),
  facts({ id: 'goal-video-check', name: 'Goal video check', on: 'pictures', games: 'Guess the Goal', when: 'Mondays at 11:00', every: 7 * DAY, what: 'Checks that the clip of every published goal opens.', why: 'A missing clip leaves the player without the goal.', writes: 'Messages to the team. "Failed" here means a clip does not open.', offFor: 'A month. Then a dead video can stay in the game.' }),

  // ── inside the game server ──
  game({ id: 'live-answer-check', name: 'Live answer check', on: 'answers', games: 'Tic Tac Toe, Sky Shot, Monday show', when: 'On every answer our lists do not know', what: 'Asks an AI, and searches the web if needed, whether the answer is right.', why: 'No list is ever complete.', writes: 'A verdict on that answer.', ai: 'Claude Sonnet, on one of our own subscriptions.', offFor: 'Right answers missing from our lists are refused at once, so the lists must grow every day.' }),
  game({ id: 'sky-shot-learner', name: 'Sky Shot learner', on: 'longshot', games: 'Sky Shot', when: 'Every hour', every: 180, what: 'Looks again at answers players typed and adds the proven ones to the list.', why: 'The lists get better from play.', writes: "The live questions' answer lists.", ai: 'Claude Sonnet, on one of our own subscriptions, within a daily limit.', offFor: 'As long as you like: the lists stop growing. It also stops while the live answer check is off.' }),
  game({ id: 'sky-shot-days', name: 'Sky Shot day keeper', on: 'longshot', games: 'Sky Shot', when: 'Every hour', every: 180, what: 'Puts seven ready questions into each coming day, 14 days ahead.', why: 'Days fill without a person.', writes: 'Coming days of the live game.', offFor: 'Until the stored days end.' }),
  game({ id: 'ttt-difficulty', name: 'Board difficulty check', on: 'answerer', games: 'Tic Tac Toe', when: 'Once a day', every: 2 * DAY, live: false, what: 'Scores how hard each board is and suggests a label.', why: 'Fair easy, medium and hard boards.', writes: 'Suggestions. Board labels, below, puts them on the boards.', offFor: 'Suggestions get old.' }),
  game({ id: 'ttt-labels', name: 'Board labels', on: 'answerer', games: 'Tic Tac Toe', when: 'Once a day, after the board difficulty check', every: 2 * DAY, what: 'Gives every board that people have really played the easy, normal or hard label their answers earned.', why: 'Half of the labels were a guess that did not fit.', writes: 'The labels the live game picks boards by.', offFor: 'Labels stay as they are.' }),
  game({ id: 'kickoff-labels', name: 'Kick Off labels', on: 'kickoff', games: 'Kick Off', when: 'Every night, after 04:00', every: DAY, what: "Looks at people's answers and corrects easy, medium and hard where the label does not fit. A question needs 30 answers first.", why: 'Whoever writes a question can only guess how hard it is.', writes: 'The label of the question in the game and in the question bank.', offFor: 'As long as you like: new labels stay guesses.' }),
  game({ id: 'report-reader', name: 'Report Reader', on: 'answers', games: 'All games', when: 'Every night, from 23:00. While the words of players are read, every half hour', every: 2 * DAY, ai: 'Two agents check what players call wrong, for at most $5 a day. Two without tools read what players wrote.',
    what: 'Reads what players report with the flag in every game and puts it together per question.', why: 'A mistake a player sees should not stay in the game.',
    writes: 'A reported question goes first to the Question Checker. Anything else both checkers call wrong gets a "Bad" mark. What two readers call not about the question is closed.', offFor: 'As long as you like: reports are kept and wait.' }),

  // ── by hand ──
  hand({ id: 'hand-days', name: 'Daily game loaders', games: 'Minesweeper, Tenable, Darts 501, Connections, Odd One Out, Played for Both and others', what: 'Check a file of ready days and store them.', writes: 'Coming days, staging or live.' }),
  hand({ id: 'hand-pools', name: 'Room and duel pools', games: 'Online and friend rooms, Closest Wins, Kick Off, partner games', what: 'Load the pools that rooms draw from.', writes: 'Pools, staging or live.' }),
  hand({ id: 'hand-goals', name: 'Guess the Goal makers', games: 'Guess the Goal', what: 'Load goals, translate them and copy the clips.', writes: 'Goals and clips.' }),
  hand({ id: 'hand-ttt', name: 'Tic Tac Toe list builders', games: 'Tic Tac Toe', on: 'answerer', what: 'Build, correct and switch on answer lists and boards.', writes: 'Answer lists and boards.' }),
  hand({ id: 'hand-auction', name: 'Auction pack tools', games: 'Auction', what: 'Put packs of footballers together, rate them and find their pictures.', writes: 'Packs and ratings.' }),
  hand({ id: 'hand-show', name: 'Monday show loaders', games: 'Monday show', on: 'show', what: "Load or build a show's question pack.", writes: 'Show packs.' }),
  hand({ id: 'hand-translate', name: 'Translators', games: 'All games', what: 'Fill one language, then copy it from staging to the live game.', writes: 'Every content table.', offFor: 'New content would miss languages.' }),
  hand({ id: 'hand-old-facts', name: 'Old question fact check', games: 'Question bank and list games', on: 'oldline', ai: 'Two AI models, only while a person runs it.', what: 'Two AI models read all old questions again; wrong ones are fixed or taken out.', writes: 'The question bank.', offFor: 'Old questions go out of date.' }),
];

export const makerInfo = (id: string): MakerInfo | undefined => OUTSIDE_MAKERS.find((m) => m.id === id);
