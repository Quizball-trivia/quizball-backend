/**
 * The Dark Arts emotes: what one player can send another during a ranked match. A line is a sentence, shown to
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

/** One emote per player in this long. */
export const EMOTE_EVERY_MS = 2_000;

export const isEmoteLine = (kind: string): boolean => (EMOTE_LINES as readonly string[]).includes(kind);
