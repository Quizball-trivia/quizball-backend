// COPY of the web's src/features/football-board/board.rules.ts (one rules implementation; keep byte-identical apart from import paths).
/**
 * Football Treble, the football board game (after the 412 board-game video format), as a pure state machine: state in, state out, `now` passed in,
 * a deadline on every waiting phase and the RNG state kept in the state, so a room runtime can persist it and replay a
 * retried command without rerolling.
 *
 * Loop: roll one die, walk the 20-square ring, act on the square. League squares sell footballers (points cost money),
 * challenge squares are football questions for money, the jail costs turns. Trophies are handed out only when a player
 * passes Start: the third one (the treble) wins.
 */

export type L10n = Record<string, string>;
export const l10n = (text: L10n, locale: string) => text[locale] ?? text.en ?? Object.values(text)[0] ?? "";

export type SquareKind = "start" | "league" | "legend" | "challenge" | "luck" | "jail" | "market" | "toJail" | "badLuck";
export interface Square { kind: SquareKind; league?: string }

export const JAIL = 5;
/** Start top-left, then clockwise; the four corners are Start, Jail, Transfer market and Go to jail. */
export const BOARD: Square[] = [
  { kind: "start" },
  { kind: "league", league: "ENG" },
  { kind: "challenge" },
  { kind: "league", league: "ESP" },
  { kind: "luck" },
  { kind: "jail" },
  { kind: "challenge" },
  { kind: "league", league: "ITA" },
  { kind: "challenge" },
  { kind: "league", league: "GER" },
  { kind: "market" },
  { kind: "league", league: "FRA" },
  { kind: "badLuck" },
  { kind: "league", league: "BRA" },
  { kind: "challenge" },
  { kind: "toJail" },
  { kind: "league", league: "ARG" },
  { kind: "legend", league: "LEG" },
  { kind: "league", league: "SAU" },
  { kind: "challenge" },
];

export interface Footballer { id: string; name: string; club: string; league: string; points: number }
export interface League { id: string; name: L10n; short: string }

export type Challenge =
  | { id: string; kind: "choice"; prompt: L10n; options: L10n[]; answer: number; league?: string }
  | { id: string; kind: "false"; prompt: L10n; options: L10n[]; answer: number }
  | { id: string; kind: "year"; prompt: L10n; answer: number }
  | { id: string; kind: "list"; prompt: L10n; need: number; accepted: string[][] };

export interface BoardPack { leagues: League[]; players: Footballer[]; challenges: Challenge[]; scouting: Challenge[] }

export interface BoardConfig {
  startMoney: number;
  /** League Cup, League, Champions League. The last one is the treble that wins. */
  targets: [number, number, number];
  lapBonus: number;
  bail: number;
  jailTurns: number;
  challengeWin: number;
  challengeLoss: number;
  /** Money a seat takes from the other when only one of the two is right in a head-to-head card. */
  duelStake: number;
  /** Price in millions per point. */
  pricePerPoint: number;
  marketDiscount: number;
  /**
   * The one variant the video does not have: a scouting question before a signing.
   * "off" = sign freely (the video); "discount" = right answer, 30% off; "gate" = right answer or no signing this turn.
   */
  scouting: "off" | "discount" | "gate";
  /** Every n-th challenge card is a head-to-head (0 = never): with the next player, or (party rules) a rival the roller picks. */
  duelEvery: number;
  /** Party rules (our proposal on top of the video's): see PARTY_RULES. */
  everyoneAnswers: boolean;
  /** Money each other seat wins for a right answer to a challenge card everyone answers. */
  othersWin: number;
  pickRival: boolean;
  /** Lucky break can be a red card the roller shows a rival of their choice. */
  rivalCards: boolean;
  /** A league square also offers a rival's footballer from that league, at price × (1 + premium); the rival gets the base price. */
  releaseClause: boolean;
  clausePremium: number;
  /** Before a challenge card, the roller sees only its type and may play it for double (Superliga's sponsor wheel). */
  doubleOrNothing: boolean;
  /** League sets (colour groups on the board): `setSize` footballers of one league give `setBonus` points, and a rival landing there pays `setRent`. */
  leagueSets: boolean;
  setSize: number;
  setBonus: number;
  setRent: number;
  /** Image rights: a rival landing on a league pays you this per footballer you own there (doubled with the full set; 0 = off). */
  imageRights: number;
  /** Trophy points for a right answer on your own challenge card (0 = money only, as in the video). */
  challengePoints: number;
  /** Can't afford anyone on a league square: a youth-trial question instead; right signs the cheapest footballer free. */
  youthTrial: boolean;
  /** A treble does not end the game at once: the round is finished so every seat has had as many turns (best table wins). */
  finishRound: boolean;
  /** Extra New-season money for the seat with the fewest points (a light catch-up; 0 = off). */
  underdogBonus: number;
  /** Extra start money per place after the opener (later seats pick from a thinner market). */
  lateSeatBonus: number;
  /** After a turn that passes New season, one signing from any league at full price (spends quiz money on points). */
  seasonWindow: boolean;
  /** The final: once someone is one trophy from the treble (or in the last rounds), challenge money and set rent are multiplied. */
  finale: boolean;
  finaleRounds: number;
  finaleMult: number;
  /** What the final multiplies: challenge money and rent ("money"), or the trophy points a right answer gives ("points"). */
  finaleOn: "money" | "points";
  maxRounds: number;
  rollMs: number;
  decideMs: number;
  answerMs: number;
  listMs: number;
  showMs: number;
  /** Screen time of a die roll, one square walked, and one moment card (trophy, red card…): added to the next clock. */
  diceMs: number;
  stepMs: number;
  momentMs: number;
}

export const DEFAULT_CONFIG: BoardConfig = {
  startMoney: 500,
  targets: [20, 40, 60],
  lapBonus: 150,
  bail: 100,
  jailTurns: 2,
  challengeWin: 100,
  challengeLoss: 50,
  duelStake: 50,
  pricePerPoint: 10,
  marketDiscount: 0.5,
  scouting: "off",
  duelEvery: 3,
  everyoneAnswers: false,
  othersWin: 40,
  pickRival: false,
  rivalCards: false,
  releaseClause: false,
  clausePremium: 0.5,
  doubleOrNothing: false,
  leagueSets: false,
  setSize: 3,
  setBonus: 5,
  setRent: 30,
  imageRights: 0,
  challengePoints: 0,
  youthTrial: false,
  finishRound: false,
  underdogBonus: 0,
  lateSeatBonus: 0,
  seasonWindow: false,
  finale: false,
  finaleRounds: 3,
  finaleMult: 2,
  finaleOn: "money",
  maxRounds: 20,
  rollMs: 15_000,
  decideMs: 20_000,
  answerMs: 20_000,
  listMs: 35_000,
  showMs: 3_000,
  diceMs: 1_900,
  stepMs: 340,
  momentMs: 2_200,
};

export const IDLE_LIMIT = 3;

/** The party rules: every challenge card is answered by everyone, the roller picks duel rivals and red-card targets, and rivals' footballers can be bought out. */
export const PARTY_RULES: Partial<BoardConfig> = {
  everyoneAnswers: true, pickRival: true, rivalCards: true, releaseClause: true, doubleOrNothing: true, duelStake: 100, leagueSets: true, finale: true,
  setSize: 2, setBonus: 3, imageRights: 20, challengePoints: 3, clausePremium: 1, pricePerPoint: 15, startMoney: 400, lapBonus: 100,
  youthTrial: true, finishRound: true, finaleOn: "points", lateSeatBonus: 20, seasonWindow: true, decideMs: 25_000,
};

/** The default party game: everyone answers, head to heads, sets and image rights, youth trials, the final. The four
 *  extras (double up, red cards for a rival, release clauses, the season window) stay in PARTY_RULES ("Extra rules"). */
export const STANDARD_RULES: Partial<BoardConfig> = { ...PARTY_RULES, doubleOrNothing: false, rivalCards: false, releaseClause: false, seasonWindow: false };

export type GameLength = "quick" | "normal" | "long";
export const GAME_LENGTHS: readonly GameLength[] = ["quick", "normal", "long"];
/** Per lobby size (index 0 = 2 seats … 4 = 6 seats). Bot simulation, party rules, ~11 s a turn: a game lasts about 4 / 8 / 12 min,
 *  except that a quick 5–6 seat game cannot go under ~6–8 min (the treble needs three laps). Second and third trophies at 2× and 3×. */
const FIRST_TARGET: Record<GameLength, readonly number[]> = { quick: [11, 8, 7, 7, 7], normal: [28, 18, 14, 11, 10], long: [42, 30, 24, 18, 15] };
const LENGTH_ROUNDS: Record<GameLength, readonly number[]> = { quick: [20, 14, 12, 12, 12], normal: [38, 24, 18, 16, 14], long: [50, 34, 28, 22, 18] };
const LENGTH_MINUTES: Record<GameLength, readonly number[]> = { quick: [4, 4, 5, 6, 8], normal: [8, 8, 8, 7, 8], long: [12, 12, 12, 12, 12] };
const lobby = (seats: number) => Math.min(4, Math.max(0, seats - 2));

export const targetsFor = (seats: number, length: GameLength = "normal"): BoardConfig["targets"] => {
  const t = FIRST_TARGET[length][lobby(seats)];
  return [t, 2 * t, 3 * t];
};

export const lengthConfig = (seats: number, length: GameLength): Pick<BoardConfig, "targets" | "maxRounds"> =>
  ({ targets: targetsFor(seats, length), maxRounds: LENGTH_ROUNDS[length][lobby(seats)] });

export const lengthMinutes = (seats: number, length: GameLength) => LENGTH_MINUTES[length][lobby(seats)];

export interface Seat {
  name: string;
  pos: number;
  money: number;
  points: number;
  owned: string[];
  trophies: number;
  laps: number;
  /** Turns still to sit out; 0 = free. */
  jail: number;
  left: boolean;
  idle: number;
  /** Trophy points that are not footballers (right answers with challengePoints); a release clause never takes them. */
  extra: number;
  /** Passed New season this turn: the season window opens when the turn ends (BoardConfig.seasonWindow). */
  window: boolean;
}

/** `from` = a rival's footballer bought out with the release clause. */
export interface Offer { playerId: string; price: number; from?: number }

export type Phase =
  | { k: "roll"; extra: boolean }
  | { k: "jail" }
  | { k: "scout"; square: number; card: string; trial?: boolean; lists?: ListProgress[] }
  | { k: "buy"; square: number; offers: Offer[]; note: "list" | "scouted" | "market" | "season" }
  | { k: "stake"; card: string }
  | { k: "challenge"; card: string; reason: "square" | "jail"; rival: number | null; all: boolean; double?: boolean; answers: Array<Answer | null>; lists?: ListProgress[] }
  | { k: "pick"; why: "duel" | "redCard" }
  /** A pause before the next move; `reveal` = the id of the question event the screen shows the answer of. */
  | { k: "show"; then: "next" | "roll"; reveal?: number }
  | { k: "over"; winner: number | null; reason: "treble" | "rounds" | "alone" };

export type Answer = { kind: "index"; value: number } | { kind: "year"; value: number } | { kind: "list"; values: string[] } | { kind: "timeout" };

/** A seat's typed guesses on a list card, judged one at a time on the server: which accepted entries it found, what it tried. */
export interface ListProgress { hits: number[]; tried: string[]; right: boolean[] }
/** Wrong guesses a seat may make on a list card beyond the number it needs (then its answer is final). */
export const LIST_SPARE_GUESSES = 3;
/** An answer may arrive this much before the clock starts on the server (screens and server clocks differ slightly). */
export const EARLY_GRACE_MS = 300;

/** What just happened, for the screen (the last few are kept; ids grow so a screen can animate each once). */
export type BoardEvent =
  | { id: number; seat: number; k: "roll"; dice: number; from: number; to: number }
  | { id: number; seat: number; k: "lap"; bonus: number; trophies: number; gained: number }
  | { id: number; seat: number; k: "buy"; playerId: string; price: number; from?: number }
  | { id: number; seat: number; k: "pass"; why: "choice" | "broke" | "soldOut" | "scoutMissed" }
  | { id: number; seat: number; k: "challenge"; card: string; right: boolean; money: number; points?: number; comeback?: boolean; rival?: { seat: number; right: boolean; money: number }; others?: Array<{ seat: number; right: boolean; money: number }>; double?: boolean }
  | { id: number; seat: number; k: "pick"; why: "duel" | "redCard"; target: number }
  | { id: number; seat: number; k: "luck"; outcome: "forward" | "again" | "card"; steps: number }
  | { id: number; seat: number; k: "badLuck"; steps: number }
  | { id: number; seat: number; k: "jail"; how: "sent" | "paid" | "freed" | "stays" | "served" }
  | { id: number; seat: number; k: "scout"; card: string; right: boolean; trial?: boolean }
  | { id: number; seat: number; k: "left" }
  | { id: number; seat: number; k: "rent"; to: number; league: string; money: number }
  | { id: number; seat: number; k: "set"; league: string; complete: boolean }
  | { id: number; seat: number; k: "finale" }
  | { id: number; seat: number; k: "lastRound"; rest: number[] };

type EventBody = BoardEvent extends infer E ? (E extends BoardEvent ? Omit<E, "id"> : never) : never;

export interface BoardState {
  config: BoardConfig;
  seats: Seat[];
  turn: number;
  round: number;
  phase: Phase;
  deadline: number;
  rng: number;
  /** Players still on sale per league, in deal order. */
  stock: Record<string, string[]>;
  deck: string[];
  scoutDeck: string[];
  drawn: number;
  dice: number | null;
  /** The final is on (see BoardConfig.finale). */
  finale: boolean;
  /** The seat that opened the game: a round ends when the turn comes back to it. */
  first: number;
  /** Someone has the treble and the round is being finished (BoardConfig.finishRound). */
  lastRound: boolean;
  events: BoardEvent[];
  nextEventId: number;
  version: number;
  /** Bumped every time the game starts waiting for something new: a move carries the window it was made in. */
  window: number;
  /** When the current clock really starts (after the cards on screen); `deadline` is when it ends. */
  opensAt: number;
}

/** `window`: the window the move was made in (a move from an earlier one is refused); online moves always carry it. */
export type Action = (
  | { k: "roll" }
  | { k: "buy"; playerId: string | null }
  | { k: "answer"; answer: Answer }
  | { k: "guess"; text: string }
  | { k: "jail"; choice: "pay" | "challenge" | "wait" }
  | { k: "pick"; seat: number }
  | { k: "stake"; double: boolean }
) & { window?: number };

// ── RNG (state kept in BoardState so a retried command never rerolls) ──────────────────────────────────────────────

function next(s: BoardState): number {
  s.rng = (s.rng + 0x6d2b79f5) >>> 0;
  let t = s.rng;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const int = (s: BoardState, lo: number, hi: number) => lo + Math.floor(next(s) * (hi - lo + 1));
function shuffle<T>(s: BoardState, list: T[]): T[] {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(next(s) * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// ── Setup ─────────────────────────────────────────────────────────────────────────────────────────────────────────

export function createGame(pack: BoardPack, names: string[], seed: number, now: number, config: Partial<BoardConfig> = {}): BoardState {
  const cfg = { ...DEFAULT_CONFIG, targets: targetsFor(names.length), ...config };
  const s: BoardState = {
    config: cfg,
    seats: names.map((name) => ({ name, pos: 0, money: cfg.startMoney, points: 0, owned: [], trophies: 0, laps: 0, jail: 0, left: false, idle: 0, extra: 0, window: false })),
    turn: 0,
    round: 1,
    phase: { k: "roll", extra: false },
    deadline: now + cfg.rollMs,
    rng: seed >>> 0,
    stock: {},
    deck: [],
    scoutDeck: [],
    drawn: 0,
    dice: null,
    finale: false,
    first: 0,
    lastRound: false,
    events: [],
    nextEventId: 1,
    version: 0,
    window: 1,
    opensAt: now,
  };
  for (const league of pack.leagues) {
    s.stock[league.id] = shuffle(s, pack.players.filter((p) => p.league === league.id)).map((p) => p.id);
  }
  s.deck = shuffle(s, pack.challenges.map((c) => c.id));
  s.scoutDeck = shuffle(s, pack.scouting.map((c) => c.id));
  s.turn = int(s, 0, names.length - 1);
  s.first = s.turn;
  s.seats.forEach((seat, i) => { seat.money += ((i - s.first + names.length) % names.length) * cfg.lateSeatBonus; });
  return s;
}

// ── Lookups ───────────────────────────────────────────────────────────────────────────────────────────────────────

/** Which accepted entry of a list card a typed name means; "several" when it fits more than one, null when none. */
export type ListReader = (card: Extract<Challenge, { kind: "list" }>, text: string) => number | "several" | null;
/** `read`: how typed names are read; the exact accepted names without one (the server gives its own reader). */
export interface PackIndex { players: Map<string, Footballer>; cards: Map<string, Challenge>; leagues: Map<string, League>; read?: ListReader }
export function indexPack(pack: BoardPack, read?: ListReader): PackIndex {
  return {
    ...(read ? { read } : {}),
    players: new Map(pack.players.map((p) => [p.id, p])),
    cards: new Map([...pack.challenges, ...pack.scouting].map((c) => [c.id, c])),
    leagues: new Map(pack.leagues.map((l) => [l.id, l])),
  };
}

export const trophiesFor = (points: number, targets: BoardConfig["targets"]) => targets.filter((t) => points >= t).length;

/** Leagues where the seat holds a full set (Legends never makes a set). */
export function setsOf(s: BoardState, idx: PackIndex, seatNo: number): string[] {
  if (!s.config.leagueSets) return [];
  const count = new Map<string, number>();
  for (const id of s.seats[seatNo].owned) {
    const league = idx.players.get(id)!.league;
    if (league !== "LEG") count.set(league, (count.get(league) ?? 0) + 1);
  }
  return [...count].filter(([, n]) => n >= s.config.setSize).map(([l]) => l);
}

/** Points = the footballers' points plus the set bonuses; emits a "set" event when a set is made or broken. */
function recount(s: BoardState, idx: PackIndex, seatNo: number, before: string[]) {
  const seat = s.seats[seatNo];
  const after = setsOf(s, idx, seatNo);
  seat.points = seat.extra + seat.owned.reduce((sum, id) => sum + idx.players.get(id)!.points, 0) + after.length * s.config.setBonus;
  for (const l of after) if (!before.includes(l)) emit(s, { seat: seatNo, k: "set", league: l, complete: true });
  for (const l of before) if (!after.includes(l)) emit(s, { seat: seatNo, k: "set", league: l, complete: false });
}

const mult = (s: BoardState) => (s.finale && s.config.finaleOn === "money" ? s.config.finaleMult : 1);
const pointsMult = (s: BoardState) => (s.finale && s.config.finaleOn === "points" ? s.config.finaleMult : 1);

function checkFinale(s: BoardState, seatNo: number) {
  if (!s.config.finale || s.finale) return;
  const close = s.seats.some((x) => !x.left && x.trophies >= s.config.targets.length - 1);
  if (close || s.round > s.config.maxRounds - s.config.finaleRounds) {
    s.finale = true;
    emit(s, { seat: seatNo, k: "finale" });
  }
}

/** Up to three offers: the best, a middle and the cheapest footballer still on sale in that league. */
export function offersFor(s: BoardState, idx: PackIndex, league: string, discount = 0): Offer[] {
  const left = (s.stock[league] ?? []).map((id) => idx.players.get(id)!).sort((a, b) => b.points - a.points);
  if (!left.length) return [];
  const picks = left.length <= 3 ? left : [left[0], left[Math.floor(left.length / 2)], left[left.length - 1]];
  return picks.map((p) => ({ playerId: p.id, price: Math.round(p.points * s.config.pricePerPoint * (1 - discount)) }));
}

/** The transfer-market corner: the best footballer left in four random leagues, at the market discount. */
/** The season window: the best footballer left in each league (Legends too), best four, full price. */
function seasonOffers(s: BoardState, idx: PackIndex, money: number): Offer[] {
  const all = Object.keys(s.stock).flatMap((l) => offersFor(s, idx, l))
    .sort((a, b) => idx.players.get(b.playerId)!.points - idx.players.get(a.playerId)!.points);
  const best = all.filter((o, k) => all.findIndex((x) => idx.players.get(x.playerId)!.league === idx.players.get(o.playerId)!.league) === k).slice(0, 3);
  const affordable = all.find((o) => o.price <= money && !best.includes(o));
  return affordable && !best.some((o) => o.price <= money) ? [...best, affordable] : best;
}

function marketOffers(s: BoardState, idx: PackIndex): Offer[] {
  const leagues = shuffle(s, Object.keys(s.stock).filter((l) => s.stock[l].length));
  return leagues.slice(0, 4).map((l) => offersFor(s, idx, l, s.config.marketDiscount)[0]);
}

const active = (s: BoardState) => s.seats.map((seat, i) => (seat.left ? -1 : i)).filter((i) => i >= 0);
function nextActive(s: BoardState, from: number): number {
  for (let k = 1; k <= s.seats.length; k++) {
    const i = (from + k) % s.seats.length;
    if (!s.seats[i].left) return i;
  }
  return from;
}

/** Takes up to `amount` from the seat (money never goes below zero) and returns what was taken. */
function debit(seat: Seat, amount: number): number {
  const paid = Math.max(0, Math.min(amount, seat.money));
  seat.money -= paid;
  return paid;
}

function emit(s: BoardState, e: EventBody) {
  s.events = [...s.events.slice(-11), { ...e, id: s.nextEventId++ } as BoardEvent];
}

/** Doubling needs the money to cover the doubled loss (a broke seat would otherwise risk nothing). */
export const canDouble = (s: BoardState, seatNo: number) => s.seats[seatNo].money >= 2 * s.config.challengeLoss * mult(s);

/** The pause after a question: the screen keeps the card up and reveals its answer (event `id`). */
const revealPause = (id: number, then: "next" | "roll" = "next") => ({ k: "show" as const, then, reveal: id });

function draw(s: BoardState, deck: "deck" | "scoutDeck"): string {
  const list = s[deck];
  const id = list[0];
  s[deck] = [...list.slice(1), id];
  return id;
}

function waitFor(s: BoardState, phase: Phase, now: number) {
  s.phase = phase;
  s.window += 1;
  s.opensAt = now;
  const c = s.config;
  s.deadline =
    phase.k === "roll" || phase.k === "jail" ? now + c.rollMs
    : phase.k === "buy" || phase.k === "pick" || phase.k === "stake" ? now + c.decideMs
    : phase.k === "show" ? now + c.showMs
    : phase.k === "over" ? Number.MAX_SAFE_INTEGER
    : now + c.answerMs;
}

function waitAnswer(s: BoardState, idx: PackIndex, phase: Extract<Phase, { k: "challenge" | "scout" }>, now: number) {
  waitFor(s, phase, now);
  const card = idx.cards.get(phase.card)!;
  if (card.kind === "list") {
    s.deadline = now + s.config.listMs;
    phase.lists = s.seats.map(() => ({ hits: [], tried: [], right: [] }));
  }
}

/** The clock waits for cards on screen: both its start and its end move. */
function delay(s: BoardState, ms: number) {
  s.deadline += ms;
  s.opensAt += ms;
}

/**
 * The server lost time (an outage): the open phase gets the same window again from `now`, without the screen time it
 * already had. Nobody is charged for the outage.
 */
export function rebase(state: BoardState, now: number): BoardState {
  if (state.phase.k === "over") return state;
  const length = state.deadline - state.opensAt;
  const s = structuredClone(state);
  s.opensAt = now;
  s.deadline = now + Math.max(0, length);
  return s;
}

// ── Turn flow ─────────────────────────────────────────────────────────────────────────────────────────────────────

function endTurn(s: BoardState, now: number, extra = false, idx?: PackIndex) {
  if (s.phase.k === "over") return;
  if (extra) return waitFor(s, { k: "roll", extra: true }, now);
  const current = s.seats[s.turn];
  if (current.window && idx && !current.left) {
    current.window = false;
    const offers = seasonOffers(s, idx, current.money);
    if (offers.length && current.money >= Math.min(...offers.map((o) => o.price))) return waitFor(s, { k: "buy", square: 0, offers, note: "season" }, now);
  }
  const from = s.turn;
  const to = nextActive(s, from);
  const order = (i: number) => (i - s.first + s.seats.length) % s.seats.length;
  if (order(to) <= order(from)) {
    s.round += 1;
    if (s.lastRound) return finishByTable(s, "treble");
  }
  if (s.round > s.config.maxRounds) return finishByTable(s, "rounds");
  s.turn = to;
  checkFinale(s, to);
  s.dice = null;
  waitFor(s, s.seats[to].jail > 0 ? { k: "jail" } : { k: "roll", extra: false }, now);
}

function finishByTable(s: BoardState, reason: "treble" | "rounds" | "alone") {
  const order = rankSeats(s);
  const [a, b] = order;
  // A seat that left never shares first place with one still playing (the standings rank it below).
  const tie = b !== undefined && s.seats[a].left === s.seats[b].left && compareSeats(s.seats[a], s.seats[b]) === 0;
  s.phase = { k: "over", winner: tie ? null : a, reason: reason === "treble" && s.seats[a].trophies < s.config.targets.length ? "rounds" : reason };
  s.deadline = Number.MAX_SAFE_INTEGER;
}

const compareSeats = (a: Seat, b: Seat) => (b.trophies - a.trophies) || (b.points - a.points) || (b.money - a.money);
/** Seats best first: trophies, then points, then money; players who left go last. */
export function rankSeats(s: BoardState): number[] {
  return s.seats.map((_, i) => i).sort((x, y) => Number(s.seats[x].left) - Number(s.seats[y].left) || compareSeats(s.seats[x], s.seats[y]));
}

/** Walks `steps` squares forward; passing or landing on Start pays the lap bonus and hands out trophies. */
function walk(s: BoardState, seatNo: number, steps: number): { won: boolean } {
  const seat = s.seats[seatNo];
  const to = (seat.pos + steps) % BOARD.length;
  const crossed = seat.pos + steps >= BOARD.length;
  seat.pos = to;
  if (!crossed) return { won: false };
  seat.laps += 1;
  if (s.config.seasonWindow) seat.window = true;
  const last = s.seats.every((x, i) => i === seatNo || x.left || x.points >= seat.points);
  seat.money += s.config.lapBonus + (last ? s.config.underdogBonus : 0);
  const before = seat.trophies;
  // Every trophy the points allow, even several in one lap: one a lap would need three laps, too long for big lobbies.
  seat.trophies = Math.max(seat.trophies, trophiesFor(seat.points, s.config.targets));
  emit(s, { seat: seatNo, k: "lap", bonus: s.config.lapBonus, trophies: seat.trophies, gained: seat.trophies - before });
  checkFinale(s, seatNo);
  if (seat.trophies >= s.config.targets.length && s.config.finishRound) {
    if (!s.lastRound) {
      s.lastRound = true;
      const order = (i: number) => (i - s.first + s.seats.length) % s.seats.length;
      emit(s, { seat: seatNo, k: "lastRound", rest: active(s).filter((i) => order(i) > order(seatNo)) });
    }
    return { won: false };
  }
  if (seat.trophies >= s.config.targets.length) {
    s.phase = { k: "over", winner: seatNo, reason: "treble" };
    s.deadline = Number.MAX_SAFE_INTEGER;
    return { won: true };
  }
  return { won: false };
}

/** The release clause: the best footballer from this league held by a rival with more points. */
export function clauseOffer(s: BoardState, idx: PackIndex, league: string, buyer: number): Offer[] {
  if (!s.config.releaseClause) return [];
  let best: { p: Footballer; from: number } | null = null;
  s.seats.forEach((seat, i) => {
    // Only from someone ahead of you: a catch-up, not a way for the leader to pull further away.
    if (i === buyer || seat.left || seat.points <= s.seats[buyer].points) return;
    for (const id of seat.owned) {
      const p = idx.players.get(id)!;
      if (p.league === league && (!best || p.points > best.p.points)) best = { p, from: i };
    }
  });
  if (!best) return [];
  const { p, from } = best as { p: Footballer; from: number };
  return [{ playerId: p.id, price: Math.round(p.points * s.config.pricePerPoint * (1 + s.config.clausePremium)), from }];
}

/** Who the roller can target: every other seat still playing. */
const rivalsOf = (s: BoardState, seatNo: number) => active(s).filter((i) => i !== seatNo);

function startChallenge(s: BoardState, idx: PackIndex, now: number, rival: number | null) {
  let card = draw(s, "deck");
  // A head-to-head (and a card everyone answers at once) needs a card that is not a typed list.
  const quick = (id: string) => idx.cards.get(id)!.kind !== "list";
  if (rival !== null || s.config.everyoneAnswers) {
    for (let tries = 0; tries < s.deck.length && !(rival !== null ? idx.cards.get(card)!.kind === "choice" : quick(card)); tries++) card = draw(s, "deck");
  }
  if (rival === null && s.config.doubleOrNothing) return waitFor(s, { k: "stake", card }, now);
  openCard(s, idx, now, card, rival, false);
}

function openCard(s: BoardState, idx: PackIndex, now: number, card: string, rival: number | null, double: boolean) {
  const all = rival === null && s.config.everyoneAnswers && active(s).length > 1;
  waitAnswer(s, idx, { k: "challenge", card, reason: "square", rival, all, ...(double ? { double } : {}), answers: s.seats.map(() => null) }, now);
}

function land(s: BoardState, idx: PackIndex, now: number) {
  const seatNo = s.turn;
  const seat = s.seats[seatNo];
  const square = BOARD[seat.pos];
  switch (square.kind) {
    case "league":
    case "legend": {
      const claims = s.seats.map((owner, i) => {
        if (i === seatNo || owner.left) return 0;
        const held = owner.owned.filter((id) => idx.players.get(id)!.league === square.league).length;
        const full = setsOf(s, idx, i).includes(square.league!);
        return (s.config.imageRights ? s.config.imageRights * held * (full ? 2 : 1) : full ? s.config.setRent : 0) * mult(s);
      });
      // Short of money, every owner gets the same share of their claim (whole millions; leftovers go round in seat order).
      const total = claims.reduce((a, b) => a + b, 0);
      const pot = debit(seat, total);
      const shares = claims.map((c) => (total ? Math.floor((c * pot) / total) : 0));
      for (let left = pot - shares.reduce((a, b) => a + b, 0), i = 0; left > 0; i = (i + 1) % claims.length) if (claims[i] > shares[i]) { shares[i]++; left--; }
      shares.forEach((paid, i) => {
        if (!paid) return;
        s.seats[i].money += paid;
        emit(s, { seat: seatNo, k: "rent", to: i, league: square.league!, money: paid });
      });
      const offers = [...offersFor(s, idx, square.league!), ...clauseOffer(s, idx, square.league!, seatNo)];
      if (!offers.length) {
        emit(s, { seat: seatNo, k: "pass", why: "soldOut" });
        return waitFor(s, { k: "show", then: "next" }, now);
      }
      if (seat.money < Math.min(...offers.map((o) => o.price)) * (s.config.scouting === "discount" ? 0.7 : 1)) {
        if (s.config.youthTrial && s.stock[square.league!]?.length && square.kind === "league") {
          return waitAnswer(s, idx, { k: "scout", square: seat.pos, card: draw(s, "scoutDeck"), trial: true }, now);
        }
        emit(s, { seat: seatNo, k: "pass", why: "broke" });
        return waitFor(s, { k: "show", then: "next" }, now);
      }
      if (s.config.scouting !== "off" && square.kind === "league") {
        return waitAnswer(s, idx, { k: "scout", square: seat.pos, card: draw(s, "scoutDeck") }, now);
      }
      return waitFor(s, { k: "buy", square: seat.pos, offers, note: "list" }, now);
    }
    case "market": {
      const offers = marketOffers(s, idx);
      if (!offers.length || seat.money < Math.min(...offers.map((o) => o.price))) {
        emit(s, { seat: seatNo, k: "pass", why: offers.length ? "broke" : "soldOut" });
        return waitFor(s, { k: "show", then: "next" }, now);
      }
      return waitFor(s, { k: "buy", square: seat.pos, offers, note: "market" }, now);
    }
    case "challenge": {
      s.drawn += 1;
      const duel = s.config.duelEvery > 0 && s.drawn % s.config.duelEvery === 0 && active(s).length > 1;
      if (duel && s.config.pickRival) return waitFor(s, { k: "pick", why: "duel" }, now);
      return startChallenge(s, idx, now, duel ? nextActive(s, seatNo) : null);
    }
    case "luck": {
      const roll = int(s, 1, s.config.rivalCards && rivalsOf(s, seatNo).length ? 5 : 4);
      if (roll === 5) {
        emit(s, { seat: seatNo, k: "luck", outcome: "card", steps: 0 });
        return waitFor(s, { k: "pick", why: "redCard" }, now);
      }
      if (roll === 4) {
        emit(s, { seat: seatNo, k: "luck", outcome: "again", steps: 0 });
        return waitFor(s, { k: "show", then: "roll" }, now);
      }
      emit(s, { seat: seatNo, k: "luck", outcome: "forward", steps: roll });
      if (walk(s, seatNo, roll).won) return;
      return land(s, idx, now);
    }
    case "badLuck": {
      const steps = int(s, 1, 3);
      seat.pos -= steps;
      emit(s, { seat: seatNo, k: "badLuck", steps });
      return land(s, idx, now);
    }
    case "toJail": {
      seat.pos = JAIL;
      seat.jail = s.config.jailTurns;
      emit(s, { seat: seatNo, k: "jail", how: "sent" });
      return waitFor(s, { k: "show", then: "next" }, now);
    }
    default:
      return waitFor(s, { k: "show", then: "next" }, now);
  }
}

/** How long the screen needs to show a batch of events (the die, the walk, moment cards) before the next move. */
/** A trophy card stays up a little longer than other moment cards (its sting is ~2.7 s). */
export const trophyMs = (c: Pick<BoardConfig, "momentMs">) => c.momentMs + 500;

/** The one presentation timeline: what the screen plays for a batch of events (die, walk, moment cards, one after
 *  another). The engine waits this long before the next move, the screen schedules its cards with the same numbers. */
export function presentMs(c: Pick<BoardConfig, "diceMs" | "stepMs" | "momentMs">, events: BoardEvent[]): number {
  let ms = 0;
  for (const e of events) {
    if (e.k === "roll") ms += c.diceMs + ((e.to - e.from + BOARD.length) % BOARD.length) * c.stepMs;
    else if (e.k === "luck") ms += e.steps * c.stepMs + c.momentMs;
    else if (e.k === "badLuck") ms += e.steps * c.stepMs + c.momentMs;
    else if (e.k === "jail" && e.how === "sent") ms += 3 * c.stepMs + c.momentMs;
    else if (e.k === "lap" && e.gained > 0) ms += e.gained * trophyMs(c);
    else if (e.k === "finale" || e.k === "lastRound") ms += trophyMs(c);
    else if (e.k === "rent" || e.k === "buy" || e.k === "set" || e.k === "pick" || e.k === "challenge") ms += c.momentMs;
  }
  return ms;
}

function roll(s: BoardState, idx: PackIndex, now: number) {
  const seatNo = s.turn;
  const dice = int(s, 1, 6);
  s.dice = dice;
  const from = s.seats[seatNo].pos;
  const firstEvent = s.nextEventId;
  const { won } = walk(s, seatNo, dice);
  emit(s, { seat: seatNo, k: "roll", dice, from, to: s.seats[seatNo].pos });
  if (!won) land(s, idx, now);
  if (s.phase.k !== "over") delay(s, presentMs(s.config, s.events.filter((e) => e.id >= firstEvent)));
}

export function judge(card: Challenge, answer: Answer): boolean {
  if (answer.kind === "timeout") return false;
  if ((card.kind === "choice" || card.kind === "false") && answer.kind === "index") return answer.value === card.answer;
  if (card.kind === "year" && answer.kind === "year") return Math.abs(answer.value - card.answer) <= 1;
  if (card.kind === "list" && answer.kind === "list") return listHits(card, answer.values).length >= card.need;
  return false;
}

export const normalize = (text: string) =>
  text.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase().replace(/[^\p{L}\p{N} ]/gu, "").replace(/\s+/g, " ").trim();

const holds = (names: string[], text: string) => names.some((n) => normalize(n) === text);
/** The entry a typed name means, read the way the game was set up to. */
export function readGuess(idx: PackIndex, card: Extract<Challenge, { kind: "list" }>, text: string): number | "several" | null {
  if (idx.read) return idx.read(card, text);
  const t = normalize(text);
  const i = card.accepted.findIndex((names) => holds(names, t));
  return i >= 0 ? i : null;
}

/** Which accepted entries the typed names hit (each entry counts once, whatever alias was used). */
export function listHits(card: Extract<Challenge, { kind: "list" }>, typed: string[]): number[] {
  const hits = new Set<number>();
  for (const raw of typed) {
    const t = normalize(raw);
    if (!t) continue;
    const i = card.accepted.findIndex((aliases, k) => !hits.has(k) && holds(aliases, t));
    if (i >= 0) hits.add(i);
  }
  return [...hits];
}

function settleChallenge(s: BoardState, idx: PackIndex, now: number) {
  const phase = s.phase as Extract<Phase, { k: "challenge" }>;
  const card = idx.cards.get(phase.card)!;
  const seatNo = s.turn;
  const seat = s.seats[seatNo];
  const right = judge(card, phase.answers[seatNo] ?? { kind: "timeout" });
  const c = s.config;
  if (phase.reason === "jail") {
    emit(s, { seat: seatNo, k: "challenge", card: card.id, right, money: 0, comeback: true });
    const id = s.nextEventId - 1;
    if (right) {
      seat.jail = 0;
      emit(s, { seat: seatNo, k: "jail", how: "freed" });
      return waitFor(s, revealPause(id, "roll"), now);
    }
    seat.jail -= 1;
    emit(s, { seat: seatNo, k: "jail", how: seat.jail > 0 ? "stays" : "served" });
    return waitFor(s, revealPause(id), now);
  }
  if (phase.rival !== null) {
    const rival = s.seats[phase.rival];
    const rivalRight = judge(card, phase.answers[phase.rival] ?? { kind: "timeout" });
    let mine = 0;
    let theirs = 0;
    const stake = c.duelStake * mult(s);
    // Both right: the bank pays each. One right: the winner takes what the loser has, up to the stake.
    if (right && rivalRight) [mine, theirs] = [stake, stake];
    else if (right) { const paid = debit(rival, stake); [mine, theirs] = [paid, -paid]; }
    else if (rivalRight) { const paid = debit(seat, stake); [mine, theirs] = [-paid, paid]; }
    seat.money += Math.max(0, mine);
    rival.money += Math.max(0, theirs);
    emit(s, { seat: seatNo, k: "challenge", card: card.id, right, money: mine, rival: { seat: phase.rival, right: rivalRight, money: theirs } });
    return waitFor(s, revealPause(s.nextEventId - 1), now);
  }
  const stake = (right ? c.challengeWin : c.challengeLoss) * (phase.double ? 2 : 1) * mult(s);
  const money = right ? stake : -debit(seat, stake);
  if (right) seat.money += money;
  const points = right && c.challengePoints ? c.challengePoints * (phase.double ? 2 : 1) * pointsMult(s) : 0;
  if (points) {
    seat.extra += points;
    recount(s, idx, seatNo, setsOf(s, idx, seatNo));
  }
  const others = phase.all
    ? active(s).filter((i) => i !== seatNo).map((i) => {
      const ok = judge(card, phase.answers[i] ?? { kind: "timeout" });
      const win = c.othersWin * mult(s);
      if (ok) s.seats[i].money += win;
      return { seat: i, right: ok, money: ok ? win : 0 };
    })
    : undefined;
  emit(s, { seat: seatNo, k: "challenge", card: card.id, right, money, ...(points ? { points } : {}), ...(others ? { others } : {}), ...(phase.double ? { double: true } : {}) });
  return waitFor(s, revealPause(s.nextEventId - 1), now);
}

/** Missed turns, not missed decisions: the clock opening a turn for an absent player counts once (its question, its
 *  signing then time out within the same turn); any move of the player's own resets the count. */
function noteIdle(s: BoardState, seatNo: number, auto: boolean, now: number, opening: boolean): boolean {
  const seat = s.seats[seatNo];
  if (!auto) seat.idle = 0;
  else if (opening) seat.idle += 1;
  else return false;
  if (seat.idle < IDLE_LIMIT) return false;
  seat.left = true;
  emit(s, { seat: seatNo, k: "left" });
  if (active(s).length <= 1) {
    finishByTable(s, "alone");
    return true;
  }
  endTurn(s, now);
  return true;
}

/** Who may act now (the head-to-head card lets the rival answer too). */
export function canAct(s: BoardState, seatNo: number): boolean {
  if (s.seats[seatNo]?.left) return false;
  if (s.phase.k === "challenge" && (s.phase.all || s.phase.rival === seatNo)) return s.phase.answers[seatNo] === null;
  if (s.phase.k === "challenge") return seatNo === s.turn && s.phase.answers[seatNo] === null;
  return seatNo === s.turn && s.phase.k !== "show" && s.phase.k !== "over";
}

/** Seats a challenge card waits for: the roller, the head-to-head rival, or everyone still playing. */
function answerers(s: BoardState): number[] {
  const p = s.phase;
  if (p.k !== "challenge") return [];
  const seats = p.all ? active(s) : [s.turn, ...(p.rival !== null ? [p.rival] : [])];
  return seats.filter((i) => !s.seats[i].left);
}

export class BoardError extends Error {}

/** Applies one player's command; throws BoardError when it is not theirs to make now. */
/** Moves a footballer to the seat (from the stock, or from a rival via the release clause) and pays for him. */
function signPlayer(s: BoardState, idx: PackIndex, seatNo: number, offer: Offer) {
  const seat = s.seats[seatNo];
  const player = idx.players.get(offer.playerId)!;
  const mine = setsOf(s, idx, seatNo);
  const theirs = offer.from !== undefined ? setsOf(s, idx, offer.from) : [];
  seat.money -= offer.price;
  seat.owned = [...seat.owned, player.id];
  emit(s, { seat: seatNo, k: "buy", playerId: player.id, price: offer.price, ...(offer.from !== undefined ? { from: offer.from } : {}) });
  if (offer.from !== undefined) {
    // Won trophies stay won: the seller loses the points, never a trophy.
    const seller = s.seats[offer.from];
    seller.owned = seller.owned.filter((id) => id !== player.id);
    seller.money += Math.round(player.points * s.config.pricePerPoint);
    recount(s, idx, offer.from, theirs);
  } else s.stock[player.league] = s.stock[player.league].filter((id) => id !== player.id);
  recount(s, idx, seatNo, mine);
}

export function act(state: BoardState, idx: PackIndex, seatNo: number, action: Action, now: number, auto = false): BoardState {
  const s = apply(state, idx, seatNo, action, now, auto);
  // Whatever follows a move waits for its cards on screen (a roll already counts its own): a pause lasts at least that
  // long, and a clock that starts with them (a pick opening a question) starts after them.
  const fresh = s.events.filter((e) => e.id >= state.nextEventId);
  if (action.k !== "roll" && s.phase.k !== "over" && !fresh.some((e) => e.k === "roll")) {
    const ms = presentMs(s.config, fresh);
    if (s.phase.k === "show") s.deadline = Math.max(s.deadline, now + ms);
    else delay(s, ms);
  }
  return s;
}

/** A seat's final answer to the open question (on the already cloned state). */
function answer(s: BoardState, idx: PackIndex, seatNo: number, given: Answer, now: number): BoardState {
  const phase = s.phase;
  if (phase.k === "scout") {
    const right = judge(idx.cards.get(phase.card)!, given);
    emit(s, { seat: seatNo, k: "scout", card: phase.card, right, ...(phase.trial ? { trial: true } : {}) });
    const id = s.nextEventId - 1;
    const league = BOARD[phase.square].league!;
    if (phase.trial) {
      const youth = offersFor(s, idx, league).at(-1);
      if (right && youth) signPlayer(s, idx, seatNo, { playerId: youth.playerId, price: 0 });
      waitFor(s, revealPause(id), now);
      return s;
    }
    if (!right && s.config.scouting === "gate") {
      emit(s, { seat: seatNo, k: "pass", why: "scoutMissed" });
      waitFor(s, revealPause(id), now);
      return s;
    }
    const offers = offersFor(s, idx, league, right ? 0.3 : 0);
    waitFor(s, { k: "buy", square: phase.square, offers, note: right ? "scouted" : "list" }, now);
    return s;
  }
  if (phase.k === "challenge") {
    phase.answers[seatNo] = given;
    if (!answerers(s).some((i) => s.phase.k === "challenge" && s.phase.answers[i] === null)) settleChallenge(s, idx, now);
    return s;
  }
  throw new BoardError("wrong_phase");
}

/** An answer of the open card's kind (an option it has, a whole year, names for a list); a timeout always fits. */
function fitsCard(card: Challenge, given: Answer): boolean {
  if (given.kind === "timeout") return true;
  if (given.kind === "list") return card.kind === "list";
  if (card.kind === "choice" || card.kind === "false") return given.kind === "index" && Number.isInteger(given.value) && given.value >= 0 && given.value < card.options.length;
  return card.kind === "year" && given.kind === "year" && Number.isInteger(given.value);
}

function apply(state: BoardState, idx: PackIndex, seatNo: number, action: Action, now: number, auto: boolean): BoardState {
  if (action.window !== undefined && action.window !== state.window) throw new BoardError("stale_action");
  if (!canAct(state, seatNo)) throw new BoardError("not_your_move");
  // An answer while the cards are still on screen would see the question before the others: refused.
  if (!auto && (action.k === "answer" || action.k === "guess") && now < state.opensAt - EARLY_GRACE_MS) throw new BoardError("too_early");
  if (!auto && action.k === "answer" && (state.phase.k === "scout" || state.phase.k === "challenge") && !fitsCard(idx.cards.get(state.phase.card)!, action.answer)) throw new BoardError("bad_answer");
  const s: BoardState = structuredClone(state);
  s.version += 1;
  const phase = s.phase;
  // An answer to someone else's card is a move of the player's own too: the missed-turn count starts again.
  if (!auto && seatNo !== s.turn) s.seats[seatNo].idle = 0;
  if (seatNo === s.turn && noteIdle(s, seatNo, auto, now, (phase.k === "roll" && !phase.extra) || phase.k === "jail")) return s;

  if (action.k === "roll" && phase.k === "roll") {
    roll(s, idx, now);
    return s;
  }
  if (action.k === "jail" && phase.k === "jail") {
    const seat = s.seats[seatNo];
    if (action.choice === "pay") {
      if (seat.money < s.config.bail) throw new BoardError("no_money");
      seat.money -= s.config.bail;
      seat.jail = 0;
      emit(s, { seat: seatNo, k: "jail", how: "paid" });
      roll(s, idx, now);
      return s;
    }
    if (action.choice === "challenge") {
      waitAnswer(s, idx, { k: "challenge", card: draw(s, "deck"), reason: "jail", rival: null, all: false, answers: s.seats.map(() => null) }, now);
      return s;
    }
    seat.jail -= 1;
    emit(s, { seat: seatNo, k: "jail", how: seat.jail > 0 ? "stays" : "served" });
    waitFor(s, { k: "show", then: "next" }, now);
    return s;
  }
  if (action.k === "guess" && (phase.k === "scout" || phase.k === "challenge")) {
    const card = idx.cards.get(phase.card)!;
    if (card.kind !== "list" || !phase.lists) throw new BoardError("wrong_phase");
    const text = normalize(action.text).slice(0, 60);
    if (!text) throw new BoardError("empty_guess");
    const mine = phase.lists[seatNo];
    if (mine.tried.includes(text)) throw new BoardError("already_tried");
    const hit = readGuess(idx, card, action.text);
    // It fits several entries: the seat is asked for more of the name and loses nothing.
    if (hit === "several") throw new BoardError("ambiguous_guess");
    if (hit !== null && mine.hits.includes(hit)) throw new BoardError("already_tried");
    // A name accepted as something else than an exact one is kept as the entry's own name: `judge` reads exact names only.
    mine.tried = [...mine.tried, hit === null || holds(card.accepted[hit], text) ? text : normalize(card.accepted[hit][0])];
    if (hit !== null) mine.hits = [...mine.hits, hit];
    mine.right = [...mine.right, hit !== null];
    // Enough found, or no wrong guesses left: the seat's answer is final (judged like any other).
    if (mine.hits.length < card.need && mine.tried.length - mine.hits.length < card.need + LIST_SPARE_GUESSES) return s;
    return answer(s, idx, seatNo, { kind: "list", values: mine.tried }, now);
  }
  if (action.k === "answer" && (phase.k === "scout" || phase.k === "challenge")) {
    // A list card is answered guess by guess (its accepted names never leave the server); only the clock ends it.
    if (action.answer.kind === "list" && phase.lists) throw new BoardError("use_guess");
    return answer(s, idx, seatNo, action.answer, now);
  }
  if (action.k === "stake" && phase.k === "stake") {
    if (action.double && !canDouble(s, seatNo)) throw new BoardError("no_money");
    openCard(s, idx, now, phase.card, null, action.double);
    return s;
  }
  if (action.k === "pick" && phase.k === "pick") {
    if (!rivalsOf(s, seatNo).includes(action.seat)) throw new BoardError("not_a_rival");
    emit(s, { seat: seatNo, k: "pick", why: phase.why, target: action.seat });
    if (phase.why === "duel") {
      startChallenge(s, idx, now, action.seat);
      return s;
    }
    const target = s.seats[action.seat];
    target.pos = JAIL;
    target.jail = s.config.jailTurns;
    waitFor(s, { k: "show", then: "next" }, now);
    return s;
  }
  if (action.k === "buy" && phase.k === "buy") {
    const seat = s.seats[seatNo];
    if (action.playerId === null) {
      emit(s, { seat: seatNo, k: "pass", why: "choice" });
      endTurn(s, now, false, idx);
      return s;
    }
    const offer = phase.offers.find((o) => o.playerId === action.playerId);
    if (!offer) throw new BoardError("not_on_offer");
    if (seat.money < offer.price) throw new BoardError("no_money");
    signPlayer(s, idx, seatNo, offer);
    waitFor(s, { k: "show", then: "next" }, now);
    return s;
  }
  throw new BoardError("wrong_phase");
}

/** Runs whatever is due at `now`: the clock's default for a waiting seat, or the end of a "show" pause. */
export function tick(state: BoardState, idx: PackIndex, now: number): BoardState {
  let s = state;
  for (let guard = 0; guard < 8 && s.phase.k !== "over" && now >= s.deadline; guard++) {
    const phase = s.phase;
    if (phase.k === "show") {
      const before = s.nextEventId;
      s = structuredClone(s);
      s.version += 1;
      endTurn(s, now, phase.then === "roll", idx);
      // A turn change can announce the final: the next clock starts after its card.
      if (s.phase.k !== "over") delay(s, presentMs(s.config, s.events.filter((e) => e.id >= before)));
      continue;
    }
    if (phase.k === "challenge") {
      const waiting = answerers(s).filter((i) => phase.answers[i] === null);
      // Nobody left to wait for (a duel rival left after the roller answered): the card is settled now, never stuck.
      if (waiting.length === 0) {
        s = structuredClone(s);
        s.version += 1;
        settleChallenge(s, idx, now);
        continue;
      }
      for (const seat of waiting) {
        if (s.phase.k !== "challenge") break;
        s = act(s, idx, seat, { k: "answer", answer: { kind: "timeout" } }, now, true);
      }
      continue;
    }
    const auto: Action =
      phase.k === "roll" ? { k: "roll" }
      : phase.k === "jail" ? { k: "jail", choice: "wait" }
      : phase.k === "buy" ? { k: "buy", playerId: null }
      : phase.k === "pick" ? { k: "pick", seat: rankSeats(s).find((i) => rivalsOf(s, s.turn).includes(i))! }
      : phase.k === "stake" ? { k: "stake", double: false }
      : { k: "answer", answer: { kind: "timeout" } };
    s = act(s, idx, s.turn, auto, now, true);
  }
  return s;
}

/** A seat leaves for good: skipped from now on; its turn (if it was) passes. */
export function leave(state: BoardState, seatNo: number, now: number): BoardState {
  const s: BoardState = structuredClone(state);
  if (s.seats[seatNo].left || s.phase.k === "over") return s;
  s.version += 1;
  s.seats[seatNo].left = true;
  emit(s, { seat: seatNo, k: "left" });
  if (active(s).length <= 1) {
    finishByTable(s, "alone");
    return s;
  }
  // A duel whose rival left stays a duel (its stakes): the rival's answer counts as missed, the card settles as a duel.
  if (s.phase.k === "challenge" && s.phase.rival === seatNo && s.phase.answers[seatNo] === null) s.phase.answers[seatNo] = { kind: "timeout" };
  // A release clause on the leaver's footballer is off: nobody pays a seat that has gone.
  if (s.phase.k === "buy" && s.turn !== seatNo) s.phase = { ...s.phase, offers: s.phase.offers.filter((o) => o.from !== seatNo) };
  if (s.turn === seatNo) endTurn(s, now);
  return s;
}

/** Ring position of a square on a 6 × 6 grid (row, column), Start in the top-left corner, clockwise. */
export function cellOf(square: number): { row: number; col: number } {
  if (square <= 5) return { row: 0, col: square };
  if (square <= 9) return { row: square - 5, col: 5 };
  if (square <= 15) return { row: 5, col: 15 - square };
  return { row: 20 - square, col: 0 };
}
