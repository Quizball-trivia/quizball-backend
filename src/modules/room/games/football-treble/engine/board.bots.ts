// COPY of the web's src/features/football-board/board.bots.ts (one rules implementation; keep byte-identical apart from import paths).
import { act, canAct, canDouble, createGame, indexPack, normalize, rankSeats, readGuess, setsOf, tick, type Action, type BoardPack, type BoardState, type Challenge, type ListProgress, type Offer, type PackIndex, type Seat } from "./board.rules.js";

/**
 * A computer seat. `skill`: how often it is right on a card average people get right MEDIAN_ODDS of the time (more on
 * easier cards, less on harder ones). `seed`: a stable number per bot (its personality_seed) that fixes its habits;
 * without one it plays the plain way (always picks the leader, reads prices exactly, middling nerve and pace).
 */
export interface BotPersona { skill: number; seed?: number }

/** How often people get each card right, by card id (the server's question stats); a card without one goes by its kind. */
export type CardOdds = Readonly<Record<string, number>>;

/** An average person's hit rate on a medium bank question: the point a bot's `skill` is measured at. */
export const MEDIAN_ODDS = 0.54;
const KIND_ODDS: Record<Challenge["kind"], number> = { choice: MEDIAN_ODDS, false: 0.62, year: 0.35, list: 0.5 };

/** A stable draw in [0, 1) for one bot and one thing it asks itself (FNV-1a, then a murmur finish). */
export function botUnit(seed: number, ...keys: Array<string | number>): number {
  const text = `${seed}:${keys.join(":")}`;
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619); }
  h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b); h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35); h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/** Habits, each 0..1 except `pace` (a multiplier on thinking time). */
export interface BotTraits { aggression: number; caution: number; nerve: number; pace: number }
const PLAIN: BotTraits = { aggression: 1, caution: 0.5, nerve: 0.5, pace: 1 };

export function traitsOf(p: BotPersona): BotTraits {
  if (p.seed === undefined) return PLAIN;
  return { aggression: botUnit(p.seed, "aggression"), caution: botUnit(p.seed, "caution"), nerve: botUnit(p.seed, "nerve"), pace: 0.75 + 0.6 * botUnit(p.seed, "pace") };
}

/** The roster's base_skill (drawn 0.05–0.90) at which a bot plays like an average person. */
const ROSTER_MIDDLE = 0.43;
/** The strongest a computer seat plays at a table; tuned by simulation (board.bots.test.ts). */
export const BOT_SKILL_CAP = 0.66;

/** A roster bot's skill at one table: its base_skill on the cards' scale, a swing of form if it is inconsistent, capped. */
export function tableSkill(profile: { baseSkill: number; consistency: number }, random: () => number, cap = BOT_SKILL_CAP): number {
  const form = (random() * 2 - 1) * 0.06 * (1 - Math.min(1, Math.max(0, profile.consistency)));
  const skill = MEDIAN_ODDS + 0.5 * (profile.baseSkill - ROSTER_MIDDLE) + form;
  return Math.round(Math.min(cap, Math.max(0.3, skill)) * 100) / 100;
}

const logit = (p: number) => Math.log(p / (1 - p));
/** How likely a bot of `skill` is right on a card people get right `odds` of the time: its edge in log-odds, kept. */
export function rightChance(skill: number, odds: number): number {
  if (skill >= 1) return 1;
  if (skill <= 0) return 0;
  const o = Math.min(0.98, Math.max(0.02, odds));
  return 1 / (1 + Math.exp(-(logit(skill) - logit(MEDIAN_ODDS) + logit(o))));
}
const oddsOf = (card: Challenge, odds?: CardOdds) => odds?.[card.id] ?? KIND_ODDS[card.kind];

/** A wrong answer of the right shape for a card. */
function wrongAnswer(card: Challenge, random: () => number): Action {
  if (card.kind === "year") {
    // Off by 2 to 9 years, near misses likelier, either side: one fixed miss would give a bot away.
    const off = 2 + Math.floor(random() * random() * 8);
    return { k: "answer", answer: { kind: "year", value: card.answer + (random() < 0.5 ? -off : off) } };
  }
  if (card.kind === "list") return { k: "answer", answer: { kind: "list", values: card.accepted.slice(0, Math.max(0, card.need - 1)).map((a) => a[0]) } };
  const options = card.options.map((_, i) => i).filter((i) => i !== card.answer);
  return { k: "answer", answer: { kind: "index", value: options[Math.floor(random() * options.length)] } };
}
function rightAnswer(card: Challenge, random: () => number): Action {
  // A year a year out still counts, and people give one now and then.
  if (card.kind === "year") return { k: "answer", answer: { kind: "year", value: card.answer + (random() < 0.2 ? (random() < 0.5 ? -1 : 1) : 0) } };
  if (card.kind === "list") return { k: "answer", answer: { kind: "list", values: card.accepted.slice(0, card.need).map((a) => a[0]) } };
  return { k: "answer", answer: { kind: "index", value: card.answer } };
}

/** A bot's move; for an answer or a guess also whether it is right and how often people get the card (its timing follows). */
export interface BotDecision { move: Action; right?: boolean; odds?: number }

/**
 * One typed guess on a list card, like a player: a name it has not found yet (`chance` of the time), otherwise a real
 * footballer from another list card (wrong here, but it looks like a guess a person would make).
 */
function listGuess(card: Extract<Challenge, { kind: "list" }>, mine: ListProgress, idx: PackIndex, chance: number, odds: number, random: () => number): BotDecision {
  const tried = new Set(mine.tried);
  const missing = card.accepted.find((aliases, k) => !mine.hits.includes(k) && !tried.has(normalize(aliases[0])) && readGuess(idx, card, aliases[0]) === k);
  if (missing && random() < chance) return { move: { k: "guess", text: missing[0] }, right: true, odds };
  const others = [...idx.cards.values()].flatMap((c) => (c.kind === "list" && c.id !== card.id ? c.accepted.map((a) => a[0]) : []));
  const wrong = others.filter((n) => !tried.has(normalize(n)) && readGuess(idx, card, n) === null);
  if (wrong.length) return { move: { k: "guess", text: wrong[Math.floor(random() * wrong.length)] }, right: false, odds };
  return { move: { k: "guess", text: missing?.[0] ?? `${mine.tried.length}` }, right: missing !== undefined, odds };
}

export type BotStyle = "greedy" | "smart";

/** How far off a bot reads a footballer's worth, either way: sharper bots misjudge less. */
const misjudgeSpan = (skill: number) => Math.min(0.4, Math.max(0.08, 0.55 - 0.5 * skill));

/**
 * How much a smart bot wants an offer: the points it believes the footballer is worth, plus a set it completes, plus a
 * rival's set it breaks. The misjudgement is per bot and footballer, so a bot keeps its opinion of a player all game.
 */
function offerValue(s: BoardState, idx: PackIndex, seat: number, o: Offer, persona: BotPersona): number {
  const p = idx.players.get(o.playerId)!;
  const off = persona.seed === undefined ? 0 : (2 * botUnit(persona.seed, "value", p.id) - 1) * misjudgeSpan(persona.skill);
  let v = p.points * (1 + off);
  if (s.config.leagueSets && p.league !== "LEG") {
    const have = s.seats[seat].owned.filter((id) => idx.players.get(id)!.league === p.league).length;
    if (have + 1 === s.config.setSize) v += s.config.setBonus + s.config.setRent / 10;
    else if (have + 1 < s.config.setSize) v += 1;
    if (o.from !== undefined && setsOf(s, idx, o.from).includes(p.league)) v += s.config.setBonus;
  }
  return v - (o.from !== undefined ? p.points * s.config.clausePremium * 0.5 : 0);
}

/** A careful bot pays its way out while it keeps a cushion; a bold or knowing one takes the card instead. */
function jailChoice(s: BoardState, me: Seat, skill: number, t: BotTraits, random: () => number): "pay" | "challenge" | "wait" {
  const sure = rightChance(skill, KIND_ODDS.choice);
  if (me.money >= s.config.bail + 60 + 180 * t.caution && random() >= (1 - t.caution) * sure * 0.6) return "pay";
  return random() < Math.min(0.95, 0.2 + sure * (1 - 0.4 * t.caution)) ? "challenge" : "wait";
}

/**
 * What a bot does for `seat` now (null = nothing to do). "greedy" buys the dearest footballer it can afford; "smart"
 * values sets and keeps cash for rent. `who`: a bare skill plays the plain way (the local game's bots).
 */
export function botDecide(s: BoardState, idx: PackIndex, seat: number, who: number | BotPersona, random: () => number, style: BotStyle = "greedy", odds?: CardOdds): BotDecision | null {
  const persona: BotPersona = typeof who === "number" ? { skill: who } : who;
  const skill = persona.skill;
  const t = traitsOf(persona);
  const p = s.phase;
  const me = s.seats[seat];
  if (p.k === "roll" && s.turn === seat) return { move: { k: "roll" } };
  if (p.k === "jail" && s.turn === seat) return { move: { k: "jail", choice: jailChoice(s, me, skill, t, random) } };
  if (p.k === "stake" && s.turn === seat) {
    // The roller sees only the card's kind: a bot doubles on how sure it is of that kind of card, never of this one.
    const sure = rightChance(skill, KIND_ODDS[idx.cards.get(p.card)!.kind]);
    const bar = (style === "smart" ? 0.66 : 0.6) - 0.16 * t.nerve;
    return { move: { k: "stake", double: canDouble(s, seat) && sure + (random() - 0.5) * 0.1 > bar } };
  }
  if (p.k === "pick" && s.turn === seat) {
    const rivals = rankSeats(s).filter((i) => i !== seat && !s.seats[i].left);
    const leader = rivals.length < 2 || random() < 0.3 + 0.7 * t.aggression;
    return { move: { k: "pick", seat: leader ? rivals[0] : rivals[1 + Math.floor(random() * (rivals.length - 1))] } };
  }
  if ((p.k === "challenge" && canAct(s, seat)) || (p.k === "scout" && s.turn === seat)) {
    const card = idx.cards.get(p.card)!;
    const cardOdds = oddsOf(card, odds);
    const chance = rightChance(skill, cardOdds);
    if (card.kind === "list" && p.lists) return listGuess(card, p.lists[seat], idx, chance, cardOdds, random);
    const right = random() < chance;
    return { move: right ? rightAnswer(card, random) : wrongAnswer(card, random), right, odds: cardOdds };
  }
  if (p.k === "buy" && s.turn === seat) {
    if (style === "smart") {
      const exposure = s.seats.reduce((sum, _, i) => sum + (i === seat || s.seats[i].left ? 0 : setsOf(s, idx, i).length), 0) * s.config.setRent;
      const reserve = Math.min(exposure, 60 + 60 * t.caution);
      const best = p.offers.filter((o) => me.money - o.price >= reserve)
        .map((o) => ({ o, v: offerValue(s, idx, seat, o, persona) })).sort((a, b) => b.v - a.v)[0]?.o;
      return { move: { k: "buy", playerId: best?.playerId ?? null } };
    }
    const reserve = me.points >= s.config.targets[0] ? 60 : 0;
    const best = [...p.offers].sort((a, b) => b.price - a.price).find((o) => me.money - o.price >= reserve);
    return { move: { k: "buy", playerId: best?.playerId ?? null } };
  }
  return null;
}

export function botMove(s: BoardState, idx: PackIndex, seat: number, who: number | BotPersona, random: () => number, style: BotStyle = "greedy", odds?: CardOdds): Action | null {
  return botDecide(s, idx, seat, who, random, style, odds)?.move ?? null;
}

const gauss = (random: () => number) => Math.sqrt(-2 * Math.log(Math.max(random(), 1e-12))) * Math.cos(2 * Math.PI * random());

/**
 * Thinking time (ms), like a person's: a quick roll; answers log-normal, a wrong one about 1.7× slower than a right
 * one and a hard card slower than an easy one; all at the bot's own pace.
 */
export function botThinkMs(d: BotDecision, who: number | BotPersona, random: () => number): number {
  const pace = traitsOf(typeof who === "number" ? { skill: who } : who).pace;
  const span = (lo: number, hi: number) => lo + random() * (hi - lo);
  let ms: number;
  switch (d.move.k) {
    case "roll": ms = span(1_100, 2_400); break;
    case "answer":
    case "guess": {
      const hard = 1 - Math.min(1, Math.max(0, d.odds ?? MEDIAN_ODDS));
      const median = (d.move.k === "guess" ? 3_000 : 2_400 + 3_200 * hard) * (d.right === false ? 1.7 : 1);
      ms = Math.min(14_000, Math.max(1_500, median * Math.exp(0.4 * gauss(random))));
      break;
    }
    case "buy": ms = span(2_000, 4_500); break;
    default: ms = span(1_500, 3_500);
  }
  return Math.round(ms * pace);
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
