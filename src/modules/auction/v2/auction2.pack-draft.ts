import { resolveAuctionContext, type AuctionEngineContext } from '../auction-context.js';
import { AuctionInvalidActionError } from '../auction-engine.js';
import type { AuctionPlayer } from '../auction.types.js';
import { AUCTION2_PACK_DRAFT } from './auction2.constants.js';
import { isComputerRun, isVacant } from './auction2.rules.js';
import type { Auction2MatchCategory, Auction2MatchState, Auction2PackDraft } from './auction2.types.js';

/**
 * How a table settles which pack it plays (owner 2026-12-30; ranked, and since 2027-01-02 a friendly table whose host
 * chose none): five packs are drawn, the managers take turns in a drawn order, each blocks one, and the one nobody
 * blocked is what the auction is held on. Two or three friends settle between three or four packs; at a table of more
 * than four, four managers are drawn to block. Pure transitions, like the engine: the draft runs inside the 'created'
 * phase, before the formations are picked.
 *
 * Until it is over `state.category` holds one of the five as a stand-in, so a match is playable whatever happens to its
 * draft (a server of the version before this one picking it up in a deploy, say). The table is never shown it.
 */

/** The table's clocks: shortened by the harness. */
export interface PackDraftClocks { turnMs: number; gapMs: number; revealMs: number; pickMs: number; readyLeadMs: number }

type Drafting = Auction2MatchState & { packDraft: Auction2PackDraft };

export const packDraftOpen = (state: Auction2MatchState): state is Drafting => (
  state.phase === 'created' && state.packDraft !== undefined && state.packDraft.bans.length < state.packDraft.order.length
);

/** Whose turn it is to block a pack; null once the draft is over (or where there is none). */
export function packDraftSeat(state: Auction2MatchState): AuctionPlayer | null {
  if (!packDraftOpen(state)) return null;
  const seatId = state.packDraft.order[state.packDraft.bans.length];
  return state.seats.find((seat) => seat.seatId === seatId) ?? null;
}

const packsLeft = (draft: Auction2PackDraft) => draft.packs.filter((pack) => !draft.bans.some((ban) => ban.slug === pack.slug));

function shuffled<T>(items: readonly T[], random: () => number): T[] {
  const out = [...items];
  for (let at = out.length - 1; at > 0; at -= 1) {
    const other = Math.min(at, Math.floor(random() * (at + 1)));
    [out[at], out[other]] = [out[other], out[at]];
  }
  return out;
}

/** The turn that starts at `startMs`, and when the first lot opens if everybody from here on uses his whole clock. */
function openTurn(state: Auction2MatchState, draft: Auction2PackDraft, startMs: number, clocks: PackDraftClocks): Auction2MatchState {
  const turnsAfter = draft.order.length - draft.bans.length - 1;
  const endMs = startMs + clocks.turnMs;
  return {
    ...state,
    packDraft: { ...draft, turnStartsAt: new Date(startMs).toISOString(), turnEndsAt: new Date(endMs).toISOString() },
    firstLotAt: new Date(endMs + turnsAfter * (clocks.gapMs + clocks.turnMs) + clocks.revealMs + clocks.pickMs).toISOString(),
  };
}

/** How many packs a table of this size settles between: one more than the managers who block. */
export const packDraftSize = (seatCount: number): number => Math.min(seatCount, AUCTION2_PACK_DRAFT.blockers) + 1;

/** Puts a draft of these packs in front of a match that has just been made: one more pack than managers who block. */
export function withPackDraft(
  state: Auction2MatchState,
  packs: Auction2PackDraft['packs'],
  startMs: number,
  clocks: PackDraftClocks,
  contextInput?: AuctionEngineContext
): Auction2MatchState {
  if (packs.length !== packDraftSize(state.seats.length)) throw new AuctionInvalidActionError('A pack draft needs one pack more than managers who block');
  const context = resolveAuctionContext(contextInput);
  const order = shuffled(state.seats.map((seat) => seat.seatId), context.random).slice(0, packs.length - 1);
  return openTurn(state, { packs: [...packs], order, bans: [], turnStartsAt: '', turnEndsAt: '' }, startMs, clocks);
}

/** The table's introduction ends then: so its first turn starts then. */
export const startPackDraftAt = (state: Auction2MatchState, startMs: number, clocks: PackDraftClocks): Auction2MatchState => (
  packDraftOpen(state) && state.packDraft.bans.length === 0 ? openTurn(state, state.packDraft, startMs, clocks) : state
);

/** Every manager still at the table has his formation locked in. */
const tableReady = (state: Auction2MatchState) => state.seats.every((seat) => seat.isBot || seat.forfeited || seat.formationReady);

/** The manager whose turn it is blocks a pack. After the last block the one pack left is the match's. */
export function applyPackBan(
  state: Auction2MatchState,
  seatId: string,
  slug: string,
  clocks: PackDraftClocks,
  contextInput?: AuctionEngineContext
): Auction2MatchState {
  const context = resolveAuctionContext(contextInput);
  if (!packDraftOpen(state)) throw new AuctionInvalidActionError('The packs are already drawn');
  const draft = state.packDraft;
  if (draft.order[draft.bans.length] !== seatId) throw new AuctionInvalidActionError('It is not your turn to block a pack');
  if (!packsLeft(draft).some((pack) => pack.slug === slug)) throw new AuctionInvalidActionError('This pack is already blocked');
  const nowMs = context.now().getTime();
  const next: Auction2PackDraft = { ...draft, bans: [...draft.bans, { seatId, slug }] };
  const saved: Auction2MatchState = { ...state, packDraft: next, updatedAt: context.nowIso() };
  if (next.bans.length < next.order.length) return openTurn(saved, next, nowMs + clocks.gapMs, clocks);

  const [pack] = packsLeft(next);
  const category: Auction2MatchCategory = {
    id: pack.id, slug: pack.slug, title: pack.title,
    // For a page from before the draft: its reel spins through the five.
    drawnFrom: next.packs.map((entry) => entry.slug),
  };
  const shownMs = nowMs + clocks.revealMs;
  return {
    ...saved,
    category,
    // Managers are auctioned only when the pack has one for every seat.
    seats: saved.seats.map((seat) => ({ ...seat, needsManager: pack.managers })),
    firstLotAt: new Date(shownMs + (tableReady(saved) ? clocks.readyLeadMs : clocks.pickMs)).toISOString(),
  };
}

function hash01(text: string): number {
  let h = 2166136261;
  for (let index = 0; index < text.length; index += 1) { h ^= text.charCodeAt(index); h = Math.imul(h, 16777619); }
  h ^= h >>> 15; h = Math.imul(h, 0x2c1b3c6d); h ^= h >>> 12;
  return (h >>> 0) / 4294967296;
}

/** Packs most people are glad to play: a computer seat blocks them less often. */
const LOVED_PACKS = new Set(['champions-league', 'world-cup', 'classics', 'all-stars', 'legends', 'todays-stars']);
const LOVED_WEIGHT = 0.4;

/**
 * What is blocked when nobody chooses: a computer seat's own choice, or a manager whose clock ran out. The same answer
 * however often it is asked, so a timer that fires twice cannot block two packs.
 */
export function packBanFor(state: Auction2MatchState): { seatId: string; slug: string } | null {
  const seat = packDraftSeat(state);
  if (!seat || !packDraftOpen(state)) return null;
  const left = packsLeft(state.packDraft);
  const weights = left.map((pack) => (isComputerRun(seat) && LOVED_PACKS.has(pack.slug) ? LOVED_WEIGHT : 1));
  let at = hash01(`${state.matchId}|ban|${seat.seatId}`) * weights.reduce((sum, weight) => sum + weight, 0);
  const picked = left.find((_, index) => { at -= weights[index]; return at < 0; }) ?? left[left.length - 1];
  return { seatId: seat.seatId, slug: picked.slug };
}

/** When the turn is played if its manager does not play it himself: a computer seat after some thought, a person when his clock is out (or soon, while his connection is gone). */
export function packTurnDueMs(state: Auction2MatchState, graceMs: number): number {
  const seat = packDraftSeat(state);
  if (!seat || !packDraftOpen(state)) return 0;
  const { turnStartsAt, turnEndsAt } = state.packDraft;
  const startMs = Date.parse(turnStartsAt);
  const endMs = Date.parse(turnEndsAt);
  if (!isComputerRun(seat) && !isVacant(seat)) {
    const awayMs = seat.awaySince ? Math.max(startMs, Date.parse(seat.awaySince)) + AUCTION2_PACK_DRAFT.awayMs : Infinity;
    return Math.min(endMs + graceMs, awayMs);
  }
  // Mostly quick, now and then nearly the whole clock.
  const { botMinMs, botMaxMs } = AUCTION2_PACK_DRAFT;
  const thought = botMinMs + (botMaxMs - botMinMs) * hash01(`${state.matchId}|think|${seat.seatId}`) ** 1.6;
  return Math.min(startMs + thought * Math.min(1, (endMs - startMs) / AUCTION2_PACK_DRAFT.turnMs), endMs);
}
