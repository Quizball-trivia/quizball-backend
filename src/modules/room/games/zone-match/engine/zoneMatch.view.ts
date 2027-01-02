// COPY of the web's src/features/zone-match/zoneMatch.view.ts (one rules implementation; keep byte-identical apart from import paths).
/**
 * What one seat may see of a match. The engine's state is written from "player" and "opponent"; the server runs the
 * real match with seat 0 as "player" and seat 1 as "opponent", and each seat gets the state turned round so that it is
 * always "player" (the screens are drawn that way), with everything it must not know yet taken out:
 *  - the right answer and the option the other side tapped until the question's reveal (a locked answer learns only
 *    whether it was right; the other side's shows at once as right or wrong and how long it took, never which it was);
 *  - the number question's value and the other side's guess until its result;
 *  - the other side's blind card until the cards are revealed, and a bluff's truth while it is still a bluff;
 *  - the other side's loadout beyond what they have shown, when loadouts are hidden;
 *  - the other side's draft bans until the bans are shown (only how many), and their record where it is too thin to show;
 *  - who kicks off, until the coin toss;
 *  - the match log (written from one side's point of view).
 */

import { BLUFF_CARDS, type CardId } from './zoneMatch.cards.js';
import { DRAFT_MIN_ANSWERED, draftBans, type MatchState } from './zoneMatch.machine.js';
import type { ZoneSide as DuelSide } from './zoneMatch.rules.js';

/** Fields whose value is a side. */
const SIDE_FIELDS = new Set(['side', 'attacker', 'scorer', 'kickoff', 'winner', 'opener', 'shooter', 'dealFirst']);
const swap = (side: DuelSide): DuelSide => (side === 'player' ? 'opponent' : 'player');

/** The state with the sides turned round: every per-side record swapped, every side-valued field flipped. */
export function flipState<T>(value: T): T {
  return flip(value, null) as T;
}

function flip(value: unknown, key: string | null): unknown {
  if (Array.isArray(value)) return value.map((item) => flip(item, null));
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    // A per-side record has only side keys — one may be missing (JSON drops an undefined pick), it still swaps.
    const keys = Object.keys(record);
    const perSide = keys.length > 0 && keys.every((k) => k === 'player' || k === 'opponent');
    for (const [k, v] of Object.entries(record)) {
      const target = perSide && (k === 'player' || k === 'opponent') ? swap(k) : k;
      out[target] = flip(v, k);
    }
    return out;
  }
  if (key && SIDE_FIELDS.has(key) && (value === 'player' || value === 'opponent')) return swap(value);
  return value;
}

/** The stages that may show who kicks off: the coin toss and everything after it. */
const KICKOFF_SHOWN: ReadonlySet<MatchState['stage']> = new Set(['lineup', 'play', 'shootout', 'fulltime']);

/** A hidden right answer: no option index. */
export const HIDDEN_ANSWER = -1;
/** One of the other side's bans while bans are still going in: that they have banned (and how many), never what. */
export const HIDDEN_BAN = '#hidden';

/** An answer to the open question without the option: whether it was right, and how long it took. */
export interface AnswerResult {
  right: boolean;
  ms: number;
}

/** `side`'s answer to the question on screen (null: not in yet; a Second Ball miss is not a final answer). */
export function answerResult(s: Pick<MatchState, 'mcq'>, side: DuelSide): AnswerResult | null {
  const answer = s.mcq?.answers[side] ?? null;
  const at = s.mcq?.answeredAt[side] ?? null;
  return !s.mcq || answer === null || at === null ? null : { right: answer === s.mcq.question.correctIndex, ms: Math.max(0, at - s.mcq.startedAt) };
}

export interface SeatView {
  state: MatchState;
  /** The other side has answered the open question / locked a guess (which option or number stays hidden). */
  opponentAnswered: boolean;
  /** Their answer as it may be told while the question is open (owner 2027-01-01: right or wrong the moment they tap). */
  opponentResult: AnswerResult | null;
  opponentGuessed: boolean;
}

/** `seat`'s view of the match: turned round so the seat is "player", with what it can't know yet removed. */
export function seatView(full: MatchState, seat: DuelSide, hiddenLoadouts = false): SeatView {
  const s: MatchState = seat === 'player' ? structuredClone(full) : flipState(full);
  const opponentAnswered = !!s.mcq && s.mcq.answers.opponent !== null;
  const opponentResult = s.battleStep === 'mcq' ? answerResult(s, 'opponent') : null;
  const opponentGuessed = !!s.numeric && s.numeric.guesses.opponent.value !== null;

  // The question: the right answer and which option they tapped only from the reveal on. Once this seat's answer is
  // locked it learns whether that answer was right (instant feedback, `mine`), never which option is: when it was
  // wrong the right one still waits for the reveal. (A Second Ball miss is the seat's own firstMiss.)
  if (s.mcq && s.battleStep === 'mcq') {
    const own = s.mcq.answers.player;
    s.mcq = {
      ...s.mcq,
      question: { ...s.mcq.question, correctIndex: HIDDEN_ANSWER },
      mine: own === null ? undefined : own === s.mcq.question.correctIndex ? 'correct' : 'wrong',
      answers: { ...s.mcq.answers, opponent: null },
      answeredAt: { ...s.mcq.answeredAt, opponent: null },
      firstMiss: { ...s.mcq.firstMiss, opponent: null },
      // Their 50/50 would tell you two wrong options.
      hidden: { ...s.mcq.hidden, opponent: [] },
      hiddenAt: { ...s.mcq.hiddenAt, opponent: null },
    };
  }
  // The number question: its value and their guess only with the result.
  if (s.numeric && !s.numeric.result) {
    s.numeric = {
      ...s.numeric,
      question: { ...s.numeric.question, value: 0 },
      guesses: { ...s.numeric.guesses, opponent: { value: null, lockedAtMs: s.numeric.guesses.opponent.lockedAtMs } },
    };
  }
  // Their blind card: unknown while they choose (only whether they have chosen), a bluff shown as its fake.
  if (s.battleStep === 'cards') {
    s.choice = { ...s.choice, opponent: s.choice.opponent === undefined ? undefined : null };
    s.played = { ...s.played, opponent: [] };
  }
  const fake = s.dummyShownAs.opponent;
  const bluffing = s.battleStep === 'reveal' && !!s.choice.opponent && BLUFF_CARDS.includes(s.choice.opponent) && !s.cancelled.opponent;
  if (bluffing && fake) {
    const asFake = (id: CardId) => (BLUFF_CARDS.includes(id) ? fake : id);
    s.choice = { ...s.choice, opponent: fake };
    s.played = { ...s.played, opponent: s.played.opponent.map(asFake) };
    s.used = { ...s.used, opponent: s.used.opponent.map(asFake) };
  }
  // While cards are being picked or revealed, whether they have a fake on show would give a bluff away.
  if (s.battleStep === 'cards' || s.battleStep === 'reveal') s.dummyShownAs = { ...s.dummyShownAs, opponent: null };
  if (s.draft) {
    const draft = s.draft;
    if (draft.step === 'ban') s.draft = { ...draft, bans: { player: draftBans(draft, 'player'), opponent: draftBans(draft, 'opponent').map(() => HIDDEN_BAN) } };
    // Their record only where the card shows it (enough answers), never the counts behind a "—".
    const theirs = Object.fromEntries(Object.entries(draft.stats.opponent).filter(([, stat]) => stat[0] >= DRAFT_MIN_ANSWERED));
    s.draft = { ...s.draft, stats: { ...draft.stats, opponent: theirs } };
  }
  // Who kicks off is decided at the start but shown only from the coin toss on: nothing before it may be played
  // knowing it (a stage added before the toss stays hidden too).
  if (!KICKOFF_SHOWN.has(s.stage)) s.kickoff = 'player';
  if (hiddenLoadouts) s.deck = { ...s.deck, opponent: s.deck.opponent.filter((id) => s.used.opponent.includes(id)) };
  s.feed = [];
  return { state: s, opponentAnswered, opponentResult, opponentGuessed };
}
