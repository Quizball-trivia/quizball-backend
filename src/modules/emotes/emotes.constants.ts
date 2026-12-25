/**
 * The Dark Arts emotes: what one player can say or do to another during a ranked match. A line is a sentence, shown to
 * each player in his own language; a move is acted out by the sender's avatar. The server knows only their names.
 * The same list is in the web's features/emotes/emotes.ts.
 */
export const EMOTE_LINES = ['robbed', 'too_broke', 'finished', 'basketball', 'google', 'who_let_you', 'free_points', 'one_handed'] as const;
export const EMOTE_MOVES = ['yawn', 'popcorn', 'violin', 'fake_tears', 'slow_clap'] as const;
export const EMOTES = [...EMOTE_LINES, ...EMOTE_MOVES] as const;
export type Emote = (typeof EMOTES)[number];

/** One emote per player in this long. */
export const EMOTE_EVERY_MS = 2_000;

export const isEmoteLine = (kind: string): boolean => (EMOTE_LINES as readonly string[]).includes(kind);
