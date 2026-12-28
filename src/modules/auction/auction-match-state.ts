import type {
  AuctionFootballer,
  AuctionPlayer,
  AuctionPlayerRanking,
  AuctionTeam,
  FormationName,
  PositionGroup,
} from './auction.types.js';

export type AuctionMatchPhase =
  | 'created'
  | 'clue_reveal'
  | 'bidding'
  | 'reveal'
  | 'solo_pick'
  | 'finished';

export interface AuctionBidState {
  seatId: string;
  amount: number;
  placedAt: string;
}

export interface AuctionRoundState {
  roundId: string;
  roundIndex: number;
  positionGroup: PositionGroup;
  footballer: AuctionFootballer;
  clueRevealIndex: number;
  bids: AuctionBidState[];
  highestBidderSeatId: string | null;
  highestBid: number;
  startingPrice: number;
  winnerSeatId: string | null;
  winningBid: number;
  revealed: boolean;
  turnOrder: string[];
  currentTurnSeatId: string | null;
  foldedSeatIds: string[];
  turnEndsAt: string | null;
  /** Deadline of the post-clue study window; null outside it. */
  biddingStartsAt: string | null;
  startedAt: string;
  updatedAt: string;
}

export interface AuctionSoloPickOptionState {
  type: 'revealed' | 'mystery';
  footballer: AuctionFootballer;
  clues?: readonly string[];
}

export interface AuctionSoloPickState {
  playerSeatId: string;
  positionGroup: PositionGroup;
  optionA: AuctionSoloPickOptionState;
  optionB: AuctionSoloPickOptionState;
  selectedOption: 'A' | 'B' | null;
  startedAt: string;
  /** Bumped when the timeout timer is re-armed (pause/resume): an
   *  already-executing stale timer copy then fails validation instead of
   *  auto-selecting moments after the resume. */
  timerNonce?: number;
}

/**
 * How the match was created. Only 'queue' matches award Auction Points —
 * 'lobby' (friendly) matches are for fun and pay nothing, so a private lobby
 * can't be farmed for leaderboard position. Absent on states persisted before
 * this field existed, which is why readers must treat undefined as 'queue'
 * (see `auctionMatchOrigin`).
 */
/** 'practice' = guest "Play now" table against anonymous bots: no AP, no leaderboard, no lobby. */
export type AuctionMatchOrigin = 'queue' | 'lobby' | 'practice';

export interface AuctionMatchState {
  matchId: string;
  version: number;
  locale?: 'en' | 'ka' | 'es' | 'tr' | 'ru' | 'pt' | 'de' | 'fr' | 'el' | 'it' | 'id' | 'ar';
  origin?: AuctionMatchOrigin;
  sourceLobbyId?: string;
  phase: AuctionMatchPhase;
  formation: FormationName;
  seats: AuctionPlayer[];
  currentRound: AuctionRoundState | null;
  completedRounds: AuctionRoundState[];
  soloPick: AuctionSoloPickState | null;
  usedClueCardIds: string[];
  rankings: AuctionPlayerRanking[] | null;
  createdAt: string;
  updatedAt: string;
}

export type PublicAuctionFootballer = Pick<
  AuctionFootballer,
  'positionGroup' | 'startingPrice'
> & Partial<Pick<
  AuctionFootballer,
  | 'id' | 'clueCardId' | 'name' | 'trueValue' | 'clues' | 'cluesByLocale' | 'imageUrl'
  | 'currentClub' | 'nationality' | 'league' | 'snapshots' | 'startingPriceOrigin'
>>;

export type PublicAuctionTeam = Omit<AuctionTeam, 'slots'> & {
  slots: Record<PositionGroup, PublicAuctionFootballer[]>;
};

export type PublicAuctionPlayer = Omit<AuctionPlayer, 'team' | 'botProfile' | 'isBot'> & {
  team: PublicAuctionTeam;
  canAddFriend?: true;
};

export type PublicAuctionRoundState = Omit<AuctionRoundState, 'footballer'> & {
  footballer: PublicAuctionFootballer;
  revealedClues: readonly string[];
};

export type PublicAuctionSoloPickOptionState = Omit<AuctionSoloPickOptionState, 'footballer'> & {
  footballer: PublicAuctionFootballer;
};

export type PublicAuctionSoloPickState = Omit<
  AuctionSoloPickState,
  'optionA' | 'optionB' | 'timerNonce'
> & {
  optionA: PublicAuctionSoloPickOptionState;
  optionB: PublicAuctionSoloPickOptionState;
};

/** Ranking entry as clients see it: no isBot flag, and the embedded seat is
 *  the PUBLIC one (the raw ranking carries the internal seat incl. botProfile). */
export type PublicAuctionPlayerRanking = Omit<AuctionPlayerRanking, 'isBot' | 'player'> & {
  /** Absent on rankings computed by pre-player-embedding code (legacy states). */
  player?: PublicAuctionPlayer;
};

export type PublicAuctionMatchState = Omit<
  AuctionMatchState,
  'sourceLobbyId' | 'seats' | 'currentRound' | 'completedRounds' | 'soloPick' | 'rankings'
> & {
  seats: PublicAuctionPlayer[];
  currentRound: PublicAuctionRoundState | null;
  completedRounds: PublicAuctionRoundState[];
  soloPick: PublicAuctionSoloPickState | null;
  rankings: PublicAuctionPlayerRanking[] | null;
};

export function toPublicAuctionRankings(
  rankings: AuctionPlayerRanking[] | null,
  options: PublicProjectionOptions = {}
): PublicAuctionPlayerRanking[] | null {
  if (!rankings) return null;
  return rankings.map(({ isBot, player, ...rest }) => ({
    ...rest,
    ...(options.hideBotIds && isBot ? { userId: null } : {}),
    player: player ? toPublicAuctionPlayer(player, options) : undefined,
  }));
}

interface PublicProjectionOptions {
  /** Guest practice tables: bots are anonymous, so their roster user ids stay server-side too. */
  hideBotIds?: boolean;
}

/**
 * Origin of a match, defaulting to 'queue'. In-flight matches created before
 * the field shipped have no `origin` in their Redis blob; those all came from
 * the queue (the lobby path sets it explicitly from day one), so 'queue' is the
 * correct — and reward-preserving — reading for them.
 */
export function auctionMatchOrigin(state: AuctionMatchState): AuctionMatchOrigin {
  return state.origin ?? 'queue';
}

export function findAuctionSeatBySeatId(
  state: AuctionMatchState,
  seatId: string
): AuctionPlayer | null {
  return state.seats.find((seat) => seat.seatId === seatId) ?? null;
}

export function findAuctionSeatByUserId(
  state: AuctionMatchState,
  userId: string
): AuctionPlayer | null {
  return state.seats.find((seat) => seat.userId === userId) ?? null;
}

/**
 * Released roster accounts support friend requests. Never expose bot status via this affordance.
 * `rooms`: after a friend room too, where a guest has no account to add. Only for Auction 2.0: the older auction fills
 * empty room seats with computer players that have no account, so a missing button would tell which they are.
 */
export function auctionFriendAction(
  state: { phase: string; origin?: AuctionMatchOrigin },
  seat: Pick<AuctionPlayer, 'userId' | 'isGuest'>,
  rooms = false,
): { canAddFriend?: true } {
  const origin = state.origin ?? 'queue';
  const addable = origin === 'queue' || (rooms && origin === 'lobby' && !seat.isGuest);
  return state.phase === 'finished' && addable && seat.userId
    ? { canAddFriend: true }
    : {};
}

export function toPublicAuctionMatchState(state: AuctionMatchState): PublicAuctionMatchState {
  const { sourceLobbyId: _sourceLobbyId, ...publicState } = state;
  const projection: PublicProjectionOptions = { hideBotIds: state.origin === 'practice' };
  return {
    ...publicState,
    seats: state.seats.map((seat) => ({ ...toPublicAuctionPlayer(seat, projection), ...auctionFriendAction(state, seat) })),
    rankings: toPublicAuctionRankings(state.rankings, projection),
    currentRound: state.currentRound ? toPublicAuctionRound(state.currentRound) : null,
    completedRounds: state.completedRounds.map((round) => toPublicAuctionRound({
      ...round,
      revealed: true,
      clueRevealIndex: round.footballer.clues?.length ?? round.clueRevealIndex,
    })),
    soloPick: state.soloPick ? toPublicSoloPick(state.soloPick) : null,
  };
}

/**
 * The scout season's facets, paced to the server's reveal cadence: a facet's
 * real value only travels once its clue index is revealed. Facet order mirrors
 * SNAPSHOT_FACETS in auction-content.service — outfield: goals, assists,
 * value, age, league; GK: clean sheets, conceded, value, age, league. Before
 * this, the whole scout season shipped at round start and a devtools reader
 * saw all five facets ~15s early.
 */
function paceScoutFacets(
  scout: NonNullable<AuctionFootballer['snapshots']>[number],
  revealedCount: number,
  positionGroup: AuctionFootballer['positionGroup']
): NonNullable<AuctionFootballer['snapshots']>[number] {
  const isGoalkeeper = positionGroup === 'GK';
  return {
    season: scout.season,
    apps: revealedCount > 0 ? scout.apps : 0,
    goals: !isGoalkeeper && revealedCount > 0 ? scout.goals : 0,
    assists: !isGoalkeeper && revealedCount > 1 ? scout.assists : undefined,
    cleanSheets: isGoalkeeper && revealedCount > 0 ? scout.cleanSheets : undefined,
    conceded: isGoalkeeper && revealedCount > 1 ? scout.conceded : undefined,
    valueEur: revealedCount > 2 ? scout.valueEur : 0,
    age: revealedCount > 3 ? scout.age : null,
    league: revealedCount > 4 ? scout.league : '',
  };
}

/** Pre-reveal snapshot set: [paced scout season, value-season stub]. The stub
 *  keeps only the season label (the "value in 2025/26" hook) — its stats,
 *  league and value are zeroed so nothing about the player's later career
 *  leaks early. */
function minimizeHiddenSnapshots(
  snapshots: AuctionFootballer['snapshots'],
  revealedCount: number,
  positionGroup: AuctionFootballer['positionGroup']
): AuctionFootballer['snapshots'] {
  if (!snapshots || snapshots.length === 0) return snapshots;
  const scout = paceScoutFacets(snapshots[0], revealedCount, positionGroup);
  if (snapshots.length === 1) return [scout];
  const last = snapshots[snapshots.length - 1];
  return [
    scout,
    { season: last.season, league: '', age: null, apps: 0, goals: 0, valueEur: 0 },
  ];
}

function sliceCluesByLocale(
  cluesByLocale: NonNullable<AuctionFootballer['cluesByLocale']>,
  revealedCount: number
): NonNullable<AuctionFootballer['cluesByLocale']> {
  return Object.fromEntries(
    Object.entries(cluesByLocale).map(([locale, clues]) => [locale, (clues ?? []).slice(0, revealedCount)])
  );
}

export function toHiddenFootballer(
  footballer: AuctionFootballer,
  revealedClues: readonly string[] = []
): PublicAuctionFootballer {
  return {
    positionGroup: footballer.positionGroup,
    startingPrice: footballer.startingPrice,
    clues: [...revealedClues],
    // The map travels only once a clue is out: its mere presence would tell a
    // devtools reader that the card carries authored hints before any reveal.
    ...(footballer.cluesByLocale && revealedClues.length > 0
      ? { cluesByLocale: sliceCluesByLocale(footballer.cluesByLocale, revealedClues.length) }
      : {}),
    // Only what the pre-reveal UI actually renders travels: the SCOUT season
    // (earliest) plus a stub carrying the value season's label. Middle seasons,
    // the final season's stats/league, and every historical value beyond the
    // scout year stay server-side — a devtools reader can no longer fingerprint
    // the career and look up the hidden current value.
    snapshots: minimizeHiddenSnapshots(footballer.snapshots, revealedClues.length, footballer.positionGroup),
    // Current league is withheld pre-reveal: the snapshot's league facet is
    // the clue-season league, and leaking today's league narrows the guess.
  };
}

export function toRevealedFootballer(footballer: AuctionFootballer): PublicAuctionFootballer {
  return {
    id: footballer.id,
    clueCardId: footballer.clueCardId,
    name: footballer.name,
    positionGroup: footballer.positionGroup,
    trueValue: footballer.trueValue,
    startingPrice: footballer.startingPrice,
    clues: footballer.clues ? [...footballer.clues] : undefined,
    ...(footballer.cluesByLocale ? { cluesByLocale: footballer.cluesByLocale } : {}),
    imageUrl: footballer.imageUrl,
    currentClub: footballer.currentClub,
    nationality: footballer.nationality,
    league: footballer.league,
    snapshots: footballer.snapshots ? [...footballer.snapshots] : undefined,
    // Post-reveal only (see AuctionStartingPriceOrigin): labels the opening price.
    ...(footballer.startingPriceOrigin ? { startingPriceOrigin: { ...footballer.startingPriceOrigin } } : {}),
  };
}

function toPublicAuctionPlayer(player: AuctionPlayer, options: PublicProjectionOptions = {}): PublicAuctionPlayer {
  // botProfile AND isBot are server-only: leaking either would let a client
  // tell bots from humans, which the product rule forbids.
  const { botProfile: _botProfile, isBot, ...publicFields } = player;
  return {
    ...publicFields,
    ...(options.hideBotIds && isBot ? { userId: null } : {}),
    team: {
      ...player.team,
      slots: {
        GK: player.team.slots.GK.map(toRevealedFootballer),
        DEF: player.team.slots.DEF.map(toRevealedFootballer),
        MID: player.team.slots.MID.map(toRevealedFootballer),
        FWD: player.team.slots.FWD.map(toRevealedFootballer),
      },
    },
  };
}

function toPublicAuctionRound(round: AuctionRoundState): PublicAuctionRoundState {
  const allClues = round.footballer.clues ?? [];
  const revealedClues = allClues.slice(0, round.clueRevealIndex);
  const footballer = round.revealed
    ? toRevealedFootballer(round.footballer)
    : toHiddenFootballer(round.footballer, revealedClues);

  return {
    ...round,
    footballer,
    revealedClues,
  };
}

function toPublicSoloPick(option: AuctionSoloPickState): PublicAuctionSoloPickState {
  const { timerNonce: _timerNonce, ...publicPick } = option;
  return {
    ...publicPick,
    optionA: {
      ...option.optionA,
      footballer: toRevealedFootballer(option.optionA.footballer),
    },
    optionB: {
      ...option.optionB,
      footballer: option.optionB.type === 'mystery'
        // The mystery card must travel fully blind: its facet labels are the
        // same five clues every served card carries, so passing them as
        // revealedClues shipped the scout season's stats (incl. value) and let
        // a devtools reader identify the player before choosing.
        ? toHiddenFootballer(option.optionB.footballer)
        : toRevealedFootballer(option.optionB.footballer),
    },
  };
}
