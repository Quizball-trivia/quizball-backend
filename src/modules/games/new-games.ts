// A new daily game is written down here, once. From its entry follow by themselves: its routes, its page and numbers in HQ,
// the days HQ makes ahead, the AI that reads each day, the stock count and its alarm, the check of all twelve languages, the
// report button, "make again" and "undo", the player's record and its row in the table of games.
//
// Three things are written besides, because nobody can know them from a list:
//   its code        src/modules/new-games/<key>.ts, named in new-games.code.ts: what a puzzle is, where puzzles come from,
//                   and what a move does. Without it nothing compiles.
//   its tables      one line in a migration: SELECT harness.add_daily_game('<key>', '<name>', <days ahead>, '<starts>');
//   its screen      on the website
//
// tests/games/new-games.test.ts says in a sentence what is missing. Only plain data stands here and nothing is imported, so
// every module may read it. Games against others in rooms are not made this way.

export interface NewGame {
  /** As players see it, in English. */
  name: string;
  /** One line somebody new understands. */
  what: string;
  /** Its first day, and the first one that counts for the board. */
  starts: string;
  ranked: string;
  /** Puzzles in a day, and the most points a run can have. */
  puzzles: number;
  best: number;
  /** How many days HQ keeps ready, and for how many days a puzzle does not come back. */
  ahead: number;
  rest: number;
  /** Whether players type free-text answers (`{ check }` names its refused-answer check in HQ) or only pick choices (`false`). */
  typed: false | { check: string };
  /** Whether a run has a running clock that must be settled when time expires (`timeout` in new-games.code.ts). */
  clocked: boolean;
  /** What one day holds, how it is made, from what, and what else is made from the same. For HQ. */
  content: string;
  how: string;
  from: 'pages' | 'memory' | 'facts' | 'own' | 'answers' | 'matchdata' | 'records' | 'pictures';
  shares: readonly string[];
  /** For the AI that reads every day: how it is played, what a good puzzle is, and the only reasons to call one weak. */
  reading: { about: string; good: string; weak: Readonly<Record<string, string>> };
  /** What counts as right, for the two AIs that settle a doubt. */
  rules: readonly string[];
  /** The test that holds its rules for true and false, as file#title, and the records it is drawn from. */
  facts: { test: string; source: string };
}

export const NEW_GAMES = {
} as const satisfies Readonly<Record<string, NewGame>>;
export type NewGameKey = keyof typeof NEW_GAMES;

export interface ListedGame extends NewGame { key: NewGameKey; days: string; runs: string; /** Its name where names have no hyphens: rewards, play counts. */ id: string }
/** What every other list takes from the entries (apart only so that a test can hand in a game of its own). */
export function listNewGames(entries: Readonly<Record<string, NewGame>>) {
  const newGames: readonly ListedGame[] = Object.entries(entries).map(([key, game]) => {
    const id = key.replaceAll('-', '_');
    return { ...game, key: key as NewGameKey, id, days: `${id}_days`, runs: `${id}_runs` };
  });
  /** One entry for each new game, for a list that goes by name. */
  const byNewGame = <T>(of: (game: ListedGame) => T, key: (game: ListedGame) => string = (g) => g.key): Record<string, T> => Object.fromEntries(newGames.map((g) => [key(g), of(g)]));
  return { newGames, newGameKeys: newGames.map((g) => g.key) as readonly NewGameKey[], byNewGame };
}
export const { newGames, newGameKeys, byNewGame } = listNewGames(NEW_GAMES);
