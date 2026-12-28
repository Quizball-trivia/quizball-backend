/** What the daily player writes down: how much it played, how much went right, and what a player would have stumbled over. */
export const FAULT_KINDS = {
  missing: 'No content for the day',
  refused: 'A right answer was refused',
  wrong_accepted: 'A wrong answer was accepted',
  lists_disagree: 'Two games disagree about the same footballer',
  text_missing: 'A text is empty in a language',
  text_english: 'A text is still English in another language',
  text_broken: 'A text shows something that is not a text',
  unfillable: 'A square or round nobody can fill',
  cannot_finish: 'A round that cannot be finished',
  bad_numbers: 'Options, ties, times or numbers out of range',
  broken: 'The game itself gave an error',
} as const;
export type FaultKind = keyof typeof FAULT_KINDS;

export interface Fault { game: string; day: string | null; unit: string; kind: FaultKind; piece: string; detail: string; locales?: string[] }

/** The same thing on another day, or worded with other numbers, is another fault; the detail is only for reading. */
export const faultKey = (f: Fault): string => [f.game, f.day ?? '-', f.unit, f.kind, f.piece].join('|');

export interface StockLine {
  /** Pieces in play, and those of them the game really deals. */
  items: number; dealable: number;
  /** Left out by the game's own rules: a list too long to race on. */
  onPurpose: number;
  /** Pieces nobody could try in time: neither good nor bad. */
  untried: number;
  tries: number; failed: number;
}

/** One day of a game, or one piece of endless stock, being played. */
export class Sheet {
  played = 0;
  right = 0;
  /** Things worth knowing that no player would call a mistake (a surname asked back), counted by name. */
  readonly notes = new Map<string, number>();
  /** The languages it was played in to the end, and those its texts were read in. */
  readonly playedIn = new Set<string>();
  readonly readIn = new Set<string>();
  private readonly found = new Map<string, Fault>();

  constructor(readonly game: string, readonly day: string | null, readonly unit: string) {}

  ok(): void { this.played += 1; this.right += 1; }
  /** Counts the piece as played; `true` when it went as it should. */
  check(good: boolean, kind: FaultKind, piece: string, detail: string | (() => string)): boolean {
    if (good) { this.ok(); return true; }
    this.played += 1;
    this.fault(kind, piece, typeof detail === 'string' ? detail : detail());
    return false;
  }
  fault(kind: FaultKind, piece: string, detail: string, locale?: string): void {
    const fault: Fault = { game: this.game, day: this.day, unit: this.unit, kind, piece, detail: detail.slice(0, 600), ...(locale ? { locales: [locale] } : {}) };
    const key = faultKey(fault);
    const seen = this.found.get(key);
    if (!seen) this.found.set(key, fault);
    else if (locale && !seen.locales?.includes(locale)) seen.locales = [...(seen.locales ?? []), locale];
  }
  /** Goes through the languages and writes down each one that was played through. */
  *playing<L extends string>(locales: readonly L[]): Generator<L> { for (const l of locales) { yield l; this.playedIn.add(l); } }
  note(name: string): void { this.notes.set(name, (this.notes.get(name) ?? 0) + 1); }
  /** Told on the page in a group of its own, never a fault: a person has still to decide whether it is one. */
  readonly undecided = new Set<string>();
  /** What an online game can deal from its stock; the report has a line for every one. */
  stock: StockLine | null = null;
  get faults(): Fault[] { return [...this.found.values()]; }
}

/** One thing to play. `day`: the day a player would meet it; null for endless stock. */
export interface Unit { day: string | null; id: string; play(sheet: Sheet): Promise<void> }

export interface PlayContext {
  /** Buenos Aires day, the one most daily games turn on. */
  today: string;
  /** The last day looked at. */
  until: string;
  /** How many pieces of endless stock to play per game. */
  sample: number;
  /** Footballers of a club's women's side, by id (from a private file: nothing the games store says so). */
  womensSide: ReadonlySet<string>;
  /** The same for the same day and name: a second try plays the same pieces, tomorrow plays others. */
  rand(name: string): () => number;
}

export interface GamePlayer {
  id: string;
  name: string;
  /** What this one plays: Play page slugs, HQ game keys and daily calendars (see daily-player.games). */
  covers: readonly string[];
  units(ctx: PlayContext): Promise<Unit[]>;
  /** Read the content again before a second try. */
  refresh?(): void;
}

/** mulberry32 on a text: the same picks for the same text. */
export function randomOf(text: string): () => number {
  let a = 2166136261;
  for (const c of text) a = Math.imul(a ^ c.codePointAt(0)!, 16777619);
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export function pickSome<T>(items: readonly T[], n: number, rand: () => number): T[] {
  const left = [...items];
  const out: T[] = [];
  while (out.length < n && left.length) out.push(left.splice(Math.floor(rand() * left.length), 1)[0]!);
  return out;
}
