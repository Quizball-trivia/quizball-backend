// COPY of the web's src/features/football-board/board.bots.ts (one rules implementation; keep byte-identical apart from import paths).
import { act, canAct, canDouble, createGame, indexPack, normalize, rankSeats, setsOf, tick, type Action, type BoardPack, type BoardState, type Challenge, type ListProgress, type Offer, type PackIndex } from "./board.rules.js";

/** A wrong answer of the right shape for a card. */
function wrongAnswer(card: Challenge, random: () => number): Action {
  if (card.kind === "year") return { k: "answer", answer: { kind: "year", value: card.answer + (random() < 0.5 ? -3 : 4) } };
  if (card.kind === "list") return { k: "answer", answer: { kind: "list", values: card.accepted.slice(0, Math.max(0, card.need - 1)).map((a) => a[0]) } };
  const options = card.options.map((_, i) => i).filter((i) => i !== card.answer);
  return { k: "answer", answer: { kind: "index", value: options[Math.floor(random() * options.length)] } };
}
function rightAnswer(card: Challenge): Action {
  if (card.kind === "year") return { k: "answer", answer: { kind: "year", value: card.answer } };
  if (card.kind === "list") return { k: "answer", answer: { kind: "list", values: card.accepted.slice(0, card.need).map((a) => a[0]) } };
  return { k: "answer", answer: { kind: "index", value: card.answer } };
}

/**
 * One typed guess on a list card, like a player: a name it has not found yet (right `skill` of the time), otherwise a
 * real footballer from another list card (wrong here, but it looks like a guess a person would make).
 */
function listGuess(card: Extract<Challenge, { kind: "list" }>, mine: ListProgress, idx: PackIndex, skill: number, random: () => number): Action {
  const tried = new Set(mine.tried);
  const missing = card.accepted.find((aliases, k) => !mine.hits.includes(k) && !tried.has(normalize(aliases[0])));
  if (missing && random() < skill) return { k: "guess", text: missing[0] };
  const others = [...idx.cards.values()].flatMap((c) => (c.kind === "list" && c.id !== card.id ? c.accepted.map((a) => a[0]) : []));
  const wrong = others.filter((n) => !tried.has(normalize(n)) && !card.accepted.some((a) => a.some((x) => normalize(x) === normalize(n))));
  if (wrong.length) return { k: "guess", text: wrong[Math.floor(random() * wrong.length)] };
  return { k: "guess", text: missing?.[0] ?? `${mine.tried.length}` };
}

export type BotStyle = "greedy" | "smart";

/** How much a smart bot wants an offer: its points, plus a set it completes, plus a rival's set it breaks. */
function offerValue(s: BoardState, idx: PackIndex, seat: number, o: Offer): number {
  const p = idx.players.get(o.playerId)!;
  let v = p.points;
  if (s.config.leagueSets && p.league !== "LEG") {
    const have = s.seats[seat].owned.filter((id) => idx.players.get(id)!.league === p.league).length;
    if (have + 1 === s.config.setSize) v += s.config.setBonus + s.config.setRent / 10;
    else if (have + 1 < s.config.setSize) v += 1;
    if (o.from !== undefined && setsOf(s, idx, o.from).includes(p.league)) v += s.config.setBonus;
  }
  return v - (o.from !== undefined ? p.points * s.config.clausePremium * 0.5 : 0);
}

/**
 * What a bot does for `seat` now (null = nothing to do). Bots are right `skill` of the time. "greedy" buys the dearest
 * footballer it can afford; "smart" values sets, keeps cash for rent and only doubles when it trusts itself.
 */
export function botMove(s: BoardState, idx: PackIndex, seat: number, skill: number, random: () => number, style: BotStyle = "greedy"): Action | null {
  const p = s.phase;
  const me = s.seats[seat];
  if (p.k === "roll" && s.turn === seat) return { k: "roll" };
  if (p.k === "jail" && s.turn === seat) return me.money >= s.config.bail + 150 ? { k: "jail", choice: "pay" } : { k: "jail", choice: random() < 0.6 ? "challenge" : "wait" };
  if (p.k === "stake" && s.turn === seat) return { k: "stake", double: canDouble(s, seat) && random() < skill - (style === "smart" ? 0.1 : 0.2) };
  if (p.k === "pick" && s.turn === seat) return { k: "pick", seat: rankSeats(s).find((i) => i !== seat && !s.seats[i].left)! };
  if ((p.k === "challenge" && canAct(s, seat)) || (p.k === "scout" && s.turn === seat)) {
    const card = idx.cards.get(p.card)!;
    if (card.kind === "list" && p.lists) return listGuess(card, p.lists[seat], idx, skill, random);
    return random() < skill ? rightAnswer(card) : wrongAnswer(card, random);
  }
  if (p.k === "buy" && s.turn === seat) {
    if (style === "smart") {
      const exposure = s.seats.reduce((sum, _, i) => sum + (i === seat ? 0 : setsOf(s, idx, i).length), 0) * s.config.setRent;
      const best = [...p.offers].filter((o) => me.money - o.price >= Math.min(exposure, 90)).sort((a, b) => offerValue(s, idx, seat, b) - offerValue(s, idx, seat, a))[0];
      return { k: "buy", playerId: best?.playerId ?? null };
    }
    const reserve = me.points >= s.config.targets[0] ? 60 : 0;
    const best = [...p.offers].sort((a, b) => b.price - a.price).find((o) => me.money - o.price >= reserve);
    return { k: "buy", playerId: best?.playerId ?? null };
  }
  return null;
}

/** Plays whole games with bots only (balance checks): rounds and turns until someone wins. */
export function simulate(pack: BoardPack, seats: number, seed: number, skill: number, config: Partial<BoardState["config"]> = {}) {
  const idx = indexPack(pack);
  let now = 0;
  let s = createGame(pack, Array.from({ length: seats }, (_, i) => `Bot ${i + 1}`), seed, now, config);
  let a = seed;
  const random = () => { a = (a * 1664525 + 1013904223) >>> 0; return a / 4294967296; };
  let turns = 0;
  let questions = 0;
  let answers = 0;
  for (let step = 0; step < 5000 && s.phase.k !== "over"; step++) {
    now += 1000;
    if (s.phase.k === "show") { now = s.deadline; s = tick(s, idx, now); continue; }
    // Like a player, a bot acts once the clock has started (after the cards on screen).
    now = Math.max(now, s.opensAt);
    if (s.phase.k === "roll") turns++;
    if (s.phase.k === "challenge" || s.phase.k === "scout") questions++;
    const actors = s.seats.map((_, i) => i).filter((i) => botMove(s, idx, i, skill, random) !== null);
    for (const i of actors) {
      const move = botMove(s, idx, i, skill, random);
      if (move?.k === "answer") answers++;
      if (move) { now = Math.max(now, s.opensAt); s = act(s, idx, i, move, now); }
    }
  }
  return { state: s, turns, questions, answers };
}
