/**
 * The Toxic Cards emotes: what one player can send another during a ranked match. A line is a sentence, shown to
 * each player in his own language; a face is an emoji. The server knows only their names.
 * The same list is in the web's features/emotes/emotes.ts.
 */
export const EMOTE_LINES = [
  'robbed', 'too_broke', 'finished', 'nobody_wanted', 'all_that_money', 'pub_team', 'last_place', 'no_defence', 'wake_keeper', 'my_bench',
  'google', 'guessing', 'time_wont_help', 'fetch_ball', 'too_easy', 'legs_shaking', 'bottle_it', 'under_your_nose',
  'free_points', 'one_handed', 'delete_game', 'lucky', 'who_let_you', 'basketball',
] as const;
export const EMOTE_FACES = ['yawn', 'popcorn', 'violin', 'fake_tears', 'clown'] as const;
export const EMOTES = [...EMOTE_LINES, ...EMOTE_FACES] as const;
export type Emote = (typeof EMOTES)[number];

/** Everybody's (owner 2026-12-25): two short words in each ranked game, as the Auction has "Steal!" and "Overpaid!" (auction2.constants.ts). By game key. */
export const FREE_WORDS = {
  zone_match: ['great_save', 'too_slow'],
  football_grid: ['my_square', 'so_close'],
} as const satisfies Record<string, readonly string[]>;
export type EmoteGame = keyof typeof FREE_WORDS;
export const ALL_FREE_WORDS = [...FREE_WORDS.zone_match, ...FREE_WORDS.football_grid] as const;
export type MatchEmote = Emote | (typeof ALL_FREE_WORDS)[number];

/** Sold separately as sets, never one by one: the store's `emote_set` items (their products list the names too). */
export const EMOTE_SETS = {
  auction: EMOTE_LINES.slice(0, 10),
  match: EMOTE_LINES.slice(10, 18),
  whistle: EMOTE_LINES.slice(18),
  faces: [...EMOTE_FACES],
} as const satisfies Record<string, readonly Emote[]>;

/** One emote per player in this long. */
export const EMOTE_EVERY_MS = 2_000;

export const isEmoteLine = (kind: string): boolean => (EMOTE_LINES as readonly string[]).includes(kind);
