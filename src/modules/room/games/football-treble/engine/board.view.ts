// COPY of the web's src/features/football-board/board.view.ts (one rules implementation; keep byte-identical apart from import paths).
import {
  l10n, type Answer, type BoardConfig, type BoardEvent, type BoardPack, type BoardState, type Challenge, type Footballer, type ListProgress,
  type PackIndex, type Phase, type Seat,
} from "./board.rules.js";

/**
 * What one seat may see of a game: the one view both the server (it sends this) and the local game (it draws this)
 * build, so a screen never has more than a player in an online room would. Never the RNG, the decks' order, an open
 * question's answer or accepted names, another seat's answer before the reveal, or anything about computer seats.
 */

/** A question as a screen shows it: `solution` only once it is settled (choice: the index; year; list: one name each). */
export type PublicCard =
  | { id: string; kind: "choice" | "false"; prompt: string; options: string[]; solution?: number }
  | { id: string; kind: "year"; prompt: string; solution?: number }
  | { id: string; kind: "list"; prompt: string; need: number; solution?: string[] };

export type PublicPhase =
  | Exclude<Phase, { k: "challenge" } | { k: "scout" } | { k: "stake" }>
  | (Omit<Extract<Phase, { k: "challenge" }>, "answers" | "lists"> & { answered: boolean[]; mine: Answer | null; list: Pick<ListProgress, "tried" | "right"> | null })
  | (Omit<Extract<Phase, { k: "scout" }>, "lists"> & { list: Pick<ListProgress, "tried" | "right"> | null })
  | { k: "stake"; kind: Challenge["kind"] };

export interface BoardView {
  config: BoardConfig;
  seats: Array<Omit<Seat, "name">>;
  turn: number;
  round: number;
  phase: PublicPhase;
  deadline: number;
  opensAt: number;
  window: number;
  dice: number | null;
  finale: boolean;
  first: number;
  lastRound: boolean;
  drawn: number;
  events: BoardEvent[];
  nextEventId: number;
  version: number;
  /** Footballers still on sale per league, as a sorted set (the deal order would tell what comes next). */
  stock: Record<string, string[]>;
  cards: Record<string, PublicCard>;
  leagues: Array<{ id: string; name: string; short: string }>;
  players: Footballer[];
}

export function publicCard(card: Challenge, locale: string, settled: boolean): PublicCard {
  const prompt = l10n(card.prompt, locale);
  if (card.kind === "year") return { id: card.id, kind: "year", prompt, ...(settled ? { solution: card.answer } : {}) };
  if (card.kind === "list") return { id: card.id, kind: "list", prompt, need: card.need, ...(settled ? { solution: card.accepted.map((a) => a[0]) } : {}) };
  return { id: card.id, kind: card.kind, prompt, options: card.options.map((o) => l10n(o, locale)), ...(settled ? { solution: card.answer } : {}) };
}

const ownList = (lists: ListProgress[] | undefined, seat: number) => (lists?.[seat] ? { tried: lists[seat].tried, right: lists[seat].right } : null);

function publicPhase(phase: Phase, seat: number, idx: PackIndex): PublicPhase {
  if (phase.k === "challenge") {
    const { answers, lists, ...rest } = phase;
    const mine = answers[seat];
    return { ...rest, answered: answers.map((a) => a !== null), mine: mine && mine.kind !== "timeout" ? mine : null, list: ownList(lists, seat) };
  }
  if (phase.k === "scout") {
    const { lists, ...rest } = phase;
    return { ...rest, list: ownList(lists, seat) };
  }
  // The roller decides blind on purpose: only the card's kind.
  if (phase.k === "stake") return { k: "stake", kind: idx.cards.get(phase.card)!.kind };
  return phase;
}

/** `deadline`: the clock the screen counts down (the server may end it early for a seat that is away). */
export function buildView(b: BoardState, pack: BoardPack, idx: PackIndex, seat: number, locale: string, deadline = b.deadline): BoardView {
  const settled = new Set(b.events.flatMap((e) => (e.k === "challenge" || e.k === "scout" ? [e.card] : [])));
  // A solution travels only with its own reveal (the pause that shows it), never in later updates.
  const revealed = b.phase.k === "show" && b.phase.reveal !== undefined ? b.events.find((e) => e.id === (b.phase as { reveal: number }).reveal) : undefined;
  const revealCard = revealed && (revealed.k === "challenge" || revealed.k === "scout") ? revealed.card : null;
  const open = b.phase.k === "challenge" || b.phase.k === "scout" ? b.phase.card : null;
  const ids = [...new Set([...settled, ...(open ? [open] : [])])];
  return {
    config: b.config,
    seats: b.seats.map(({ name: _name, ...rest }) => rest),
    turn: b.turn,
    round: b.round,
    phase: publicPhase(b.phase, seat, idx),
    deadline,
    opensAt: b.opensAt,
    window: b.window,
    dice: b.dice,
    finale: b.finale,
    first: b.first,
    lastRound: b.lastRound,
    drawn: b.drawn,
    events: b.events,
    nextEventId: b.nextEventId,
    version: b.version,
    stock: Object.fromEntries(Object.entries(b.stock).map(([league, list]) => [league, [...list].sort()])),
    cards: Object.fromEntries(ids.map((id) => [id, publicCard(idx.cards.get(id)!, locale, id === revealCard)])),
    leagues: pack.leagues.map((l) => ({ id: l.id, name: l10n(l.name, locale), short: l.short })),
    players: pack.players,
  };
}

/** The card id a stake's hidden card stands under in a screen's state (its kind is all the screen knows). */
export const STAKE_CARD = "__stake";

/**
 * A view turned back into the shapes the screen's parts read (BoardState + PackIndex), with only what the view holds:
 * an unsettled card has no answer (-1) and no accepted names, other seats' answers are placeholders, no RNG, no decks.
 */
export function fromView(view: BoardView, names: string[], seat: number, locale: string): { state: BoardState; idx: PackIndex } {
  const text = (value: string) => ({ [locale]: value, en: value });
  const cards = new Map<string, Challenge>();
  for (const c of Object.values(view.cards)) {
    if (c.kind === "year") cards.set(c.id, { id: c.id, kind: "year", prompt: text(c.prompt), answer: c.solution ?? -1 });
    else if (c.kind === "list") cards.set(c.id, { id: c.id, kind: "list", prompt: text(c.prompt), need: c.need, accepted: (c.solution ?? []).map((n) => [n]) });
    else cards.set(c.id, { id: c.id, kind: c.kind, prompt: text(c.prompt), options: c.options.map(text), answer: c.solution ?? -1 });
  }
  let phase: Phase;
  const p = view.phase;
  const list = (own: Pick<ListProgress, "tried" | "right"> | null): ListProgress[] =>
    view.seats.map((_, i) => (i === seat && own ? { hits: [], tried: own.tried, right: own.right } : { hits: [], tried: [], right: [] }));
  if (p.k === "challenge") {
    const { answered, mine, list: own, ...rest } = p;
    const card = cards.get(p.card);
    phase = { ...rest, answers: answered.map((a, i) => (i === seat && mine ? mine : a ? { kind: "timeout" as const } : null)), ...(card?.kind === "list" ? { lists: list(own) } : {}) };
  } else if (p.k === "scout") {
    const { list: own, ...rest } = p;
    const card = cards.get(p.card);
    phase = { ...rest, ...(card?.kind === "list" ? { lists: list(own) } : {}) };
  } else if (p.k === "stake") {
    cards.set(STAKE_CARD, p.kind === "list" ? { id: STAKE_CARD, kind: "list", prompt: text(""), need: 1, accepted: [] }
      : p.kind === "year" ? { id: STAKE_CARD, kind: "year", prompt: text(""), answer: -1 }
      : { id: STAKE_CARD, kind: p.kind, prompt: text(""), options: [], answer: -1 });
    phase = { k: "stake", card: STAKE_CARD };
  } else phase = p;
  const state: BoardState = {
    config: view.config,
    seats: view.seats.map((s, i) => ({ ...s, name: names[i] ?? "" })),
    turn: view.turn, round: view.round, phase, deadline: view.deadline, rng: 0, stock: view.stock, deck: [], scoutDeck: [],
    drawn: view.drawn, dice: view.dice, finale: view.finale, first: view.first, lastRound: view.lastRound, events: view.events,
    nextEventId: view.nextEventId, version: view.version, window: view.window, opensAt: view.opensAt,
  };
  const idx: PackIndex = {
    players: new Map(view.players.map((p) => [p.id, p])),
    cards,
    leagues: new Map(view.leagues.map((l) => [l.id, { id: l.id, name: text(l.name), short: l.short }])),
  };
  return { state, idx };
}
