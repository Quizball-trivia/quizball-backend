import { BadRequestError } from '../../core/errors.js';
import { careerDecision } from '../open-answers/career-facts.js';
import { FootballGridJudgeUnavailableError } from './football-grid-judge.service.js';
import { coveredMiss, READ_MS, supportedClues, ruledOutClue } from './football-grid-coverage.js';
import { contradiction, type PlayerEvidence } from './football-grid-contradictions.js';
import { mayHoldPassport, PAGE_TASK, pageQuestion, pagesCanProve, type PageClue } from './football-grid-pages.js';
import { careerSheets, ownTeammate, provableVerdicts, SHEET_TASK, sheetQuestion, sheetVerdict } from './football-grid-sheets.js';
import { config } from '../../core/config.js';
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { giveBackCheck, takeCheck, takeCheckOn } from '../open-answers/open-answers.budget.js';
import { onSeat } from '../open-answers/open-answers.seat.js';
import { checksEnabled, readEvidence, recall, search, type CheckUsage, type OpenQuestion, type Reading } from '../open-answers/open-answers.check.js';
import type { FootballGridCriterionView, FootballGridResolvedAnswer, FootballGridState } from './football-grid.types.js';

/**
 * Tic Tac Toe live check. A typed name we recognise as exactly one footballer, refused only because the square's list
 * (the pinned judge version) does not hold him, is put to the shared answer check before the move is judged:
 * - both: his stored career sheet (a copy of his Wikipedia page) is read first, and what it settles needs no web search;
 * - ranked: a cited page or a bound match sheet is required;
 * - other games: the model's own "yes" counts, and a search settles an "unsure".
 * The decision is stored once per move (football_grid_live_checks); the claim trigger accepts the footballer only with
 * an accepted row of the command being completed. Nothing here writes judge data.
 */

export interface LiveCheckEvent {
  matchId: string;
  actorUserId: string;
  cellIndex: number;
  /** For the mover only: a rival never sees it before the verdict, even where wrong answers are shown after it. */
  typed: string;
  turnNumber: number;
  stateVersion: number;
  startedAt: string;
  until: string;
}

let started: ((event: LiveCheckEvent) => void) | null = null;
let ended: ((event: { matchId: string; stateVersion: number }) => void) | null = null;
/**
 * Told when a check starts, so both players see "checking the answer" and their clocks stop, and when a checked move
 * was cancelled instead of played: then no new state follows to end it.
 */
export function onFootballGridLiveCheck(
  onStart: ((event: LiveCheckEvent) => void) | null,
  onEnd: ((event: { matchId: string; stateVersion: number }) => void) | null = null,
): void {
  started = onStart;
  ended = onEnd;
}

/** The check is under way before its row exists: whom the text names is being read. */
export function liveCheckReading(state: FootballGridState, move: { actorUserId: string; cellIndex: number; typed: string }, until: number): void {
  started?.({ ...move, matchId: state.matchId, turnNumber: state.turnNumber, stateVersion: state.stateVersion,
    startedAt: new Date().toISOString(), until: new Date(until).toISOString() });
}

export function liveCheckEnded(matchId: string, stateVersion: number): void {
  ended?.({ matchId, stateVersion });
}

export const liveCheckOn = (): boolean => config.FOOTBALL_GRID_LIVE_CHECK_ENABLED && checksEnabled();

/** Abuse guard, far above what anyone plays (81 in the busiest half day): past it a move is judged by our lists alone. */
export const LIVE_CHECKS_PER_DAY = 300;

/** Kept free for a web search and the lookup of its allowance when a career sheet or the model's memory is asked first. */
const SEARCH_MS = 5_750;
/** On an HQ subscription a search takes about 8 seconds, 10 at worst (set FOOTBALL_GRID_LIVE_CHECK_WAIT_MS to 15000); what comes before it keeps 4 seconds of the wait. */
const SEAT_SEARCH_MS = 10_000;
/** So long his stored page is read before the web search starts beside it. */
const SHEET_ALONE_MS = 4_000;
const OTHER_MS = 250;
type SheetVerdict = { verdict: 'yes' | 'no'; source: string };

/** The footballer a refused typed answer named, when it is worth a check: exactly one known footballer, not used yet. */
export function liveCheckCandidate(resolution: FootballGridResolvedAnswer, usedPlayerIds: readonly string[], canonicalOf?: ReadonlyMap<string, string>): string | null {
  const { diagnostics } = resolution;
  if (resolution.outcome !== 'wrong' || diagnostics.reason !== 'recognized_not_in_cell') return null;
  if (diagnostics.candidateCount !== 1 || diagnostics.candidatesTruncated) return null;
  const playerId = diagnostics.candidatePlayerIds[0];
  if (!playerId) return null;
  const canonical = canonicalOf?.get(playerId) ?? playerId;
  return usedPlayerIds.some((id) => (canonicalOf?.get(id) ?? id) === canonical) ? null : canonical;
}

// The same membership rules the game explains to players (web criterionExplanation.ts); keep the two in step. The derby
// wildcard is left out on purpose: its clue does not say which derbies count, so it is never checked.
const FAMILY_RULES: Record<Exclude<FootballGridCriterionView['family'], 'wildcard'>, string> = {
  club: 'he played for this club\'s senior team at any point of his career (youth-team spells alone do not count)',
  country: 'he has this nationality or represented this country\'s national team (playing for a club in the country is not enough)',
  league: 'he made a senior appearance in this league in any season (winning it is not required)',
  manager: 'he played under this manager at some point of his career, or was in the senior squad this manager picked or trained, at a club or as a national coach: a friendly for the manager\'s own team, a training session or a place on the bench counts',
  teammate: 'he is a different footballer who played for the same club in the same season as the named player, or was on the same side as him in that club\'s senior team in a friendly, a training session or a matchday squad (opponents, youth, veterans\' and charity matches do not count; national-team teammates alone do not count)',
  trophy_award: 'he appeared in this competition for the winning team in a title-winning season (simply playing in the competition is not enough)',
};

const WILDCARD_RULES: Record<string, string> = {
  'position-gk': 'his playing position is goalkeeper',
  'position-def': 'he plays or played as a defender, such as a centre-back or full-back',
  'position-mid': 'he plays or played in midfield, including defensive, central and attacking midfielders',
  'position-fwd': 'he plays or played in attack, including strikers and attacking wingers',
  'international-caps-100': 'he has at least 100 appearances for his senior national team (club and youth matches do not count)',
  'major-leagues-3': 'he played in at least three of the Premier League, La Liga, Serie A, Bundesliga and Ligue 1',
  'titles-multiple-countries': 'he played in league-title-winning campaigns in at least two different countries (cup wins alone do not count)',
  'ballon-dor-winner': 'he won the Ballon d\'Or (being nominated is not enough)',
  'champions-league-2plus': 'he played in at least two Champions League-winning campaigns',
  'treble-winner': 'he won the domestic league, main domestic cup and Champions League in the same season',
};

/** When a clue counts, in the game's own words; null for a clue the check does not know the rule of. */
export function clueRule(criterion: FootballGridCriterionView): string | null {
  if (criterion.family !== 'wildcard') return FAMILY_RULES[criterion.family] ?? null;
  const slug = criterion.key.replace(/^wildcard:/, '');
  const born = slug.match(/^born-(\d{4})s$/);
  if (born) {
    const start = Number(born[1]);
    return `he was born between ${start} and ${start + 9} inclusive (his birth year, not when he played)`;
  }
  return WILDCARD_RULES[slug] ?? null;
}

/** The question the check is asked, about the square's two clues; null when a clue's rule is unknown. */
export function liveCheckQuestion(row: FootballGridCriterionView, column: FootballGridCriterionView, born: number | null = null): OpenQuestion | null {
  const rowRule = clueRule(row);
  const columnRule = clueRule(column);
  if (!rowRule || !columnRule) return null;
  return {
    question: `Name a footballer who fits both clues of this Tic Tac Toe square. Clue 1: "${row.labelEn}". Clue 2: "${column.labelEn}".`,
    rule: `Clue 1 counts when ${rowRule}. Clue 2 counts when ${columnRule}. The two clues may come from different seasons of his career. `
      + 'Judge only the footballer with exactly the name given: a different footballer with a similar name (a brother, a namesake) '
      + 'does not count, and when you cannot tell which footballer is meant, say "unsure".'
      + (born ? ` Several footballers have this name: judge only the one born in ${born}, and write his birth year after the name you give, as "Name (year)".` : ''),
    kind: 'a footballer',
  };
}

/**
 * Pure: the name in a reading. Asked about one of several namesakes (`born`), the model has to say which of them it
 * judged; null when it did not, or judged another.
 */
export function nameJudged(given: string, born: number | null): string | null {
  if (!born) return given;
  const [, name, year] = given.match(/^(.+?)\s*\((\d{4})\)$/) ?? [];
  return name && Number(year) === born ? name : null;
}

/**
 * A reading about someone else settles nothing. Whether the model read the footballer we resolved is decided by our own
 * name index, not by the model: the name it read must resolve to that one footballer (a brother, a namesake or a
 * longer name of someone else does not).
 */
async function forFootballer(isSame: (name: string) => Promise<boolean>, reading: Reading | null): Promise<Reading | null> {
  if (!reading || (reading.name && await isSame(reading.name))) return reading;
  return { ...reading, verdict: 'unsure', source: null };
}

export type LiveCheckPolicy = 'ranked' | 'unranked';

/** Pure: what a check's readings decide. Ranked needs a searched "yes" with a page; elsewhere a recalled "yes" will do. */
export function liveCheckOutcome(policy: LiveCheckPolicy, recalled: Reading | null, searched: Reading | null):
  'accepted' | 'refused' | 'unsure' {
  if (searched) {
    if (searched.verdict === 'yes' && searched.source) return 'accepted';
    if (searched.verdict === 'no' && searched.source) return 'refused';
  }
  if (policy === 'unranked' && recalled?.verdict === 'yes') return 'accepted';
  if (policy === 'unranked' && recalled?.verdict === 'no' && !searched) return 'refused';
  return 'unsure';
}

/** Ranked unless the match is known not to be: a match without an origin is treated as ranked. */
export function liveCheckPolicy(origin: string | null): LiveCheckPolicy {
  return origin === null || origin === 'random' ? 'ranked' : 'unranked';
}

type StoredOutcome = 'pending' | 'accepted' | 'refused' | 'unsure' | 'timeout' | 'unavailable';

// Use the normal retryable command cancellation path. Replays must never
// turn an expired check into an incorrect attempt, even after a restart.
function settled(outcome: StoredOutcome): boolean {
  if (outcome === 'timeout' || outcome === 'unsure' || outcome === 'unavailable') {
    throw new FootballGridJudgeUnavailableError('live check ' + outcome);
  }
  return outcome === 'accepted';
}

/** The footballer a stored check of this command is about. */
export async function liveCheckedPlayer(commandInboxId: string): Promise<string | null> {
  const [row] = await sql<Array<{ id: string }>>`
    SELECT football_player_id::text AS id FROM football_grid_live_checks WHERE command_inbox_id = ${commandInboxId}`;
  return row?.id ?? null;
}

/**
 * The decision already stored for this command, or null when there is none. Called only by the worker holding the
 * command's lease: a check another worker left pending can no longer be decided by it (its write is fenced), so it
 * counts as run out at once.
 */
export async function storedLiveCheck(commandInboxId: string, processingFence: string): Promise<boolean | null> {
  const [row] = await sql<Array<{ outcome: StoredOutcome }>>`
    SELECT outcome FROM football_grid_live_checks WHERE command_inbox_id = ${commandInboxId}`;
  if (!row) return null;
  if (row.outcome !== 'pending') return settled(row.outcome);
  const [closed] = await sql<Array<{ outcome: StoredOutcome }>>`
    UPDATE football_grid_live_checks lc SET outcome = 'timeout', decided_at = now()
     WHERE lc.command_inbox_id = ${commandInboxId} AND lc.outcome = 'pending'
       AND EXISTS (
         SELECT 1 FROM football_grid_command_inbox i
          WHERE i.id = lc.command_inbox_id AND i.status = 'processing' AND i.processing_fence = ${processingFence}
       )
    RETURNING outcome`;
  return closed ? settled(closed.outcome) : null;
}

/** Footballers the live check accepted for a square of a match whose move was played (the square may have changed hands since). */
export async function liveAcceptedPlayers(matchId: string, cellIndex: number):
  Promise<Array<{ playerId: string; name: string; imageUrl: string | null }>> {
  return sql<Array<{ playerId: string; name: string; imageUrl: string | null }>>`
    SELECT DISTINCT ON (lc.football_player_id) lc.football_player_id AS "playerId", fp.name, fp.image_url AS "imageUrl"
      FROM football_grid_live_checks lc
      JOIN football_grid_command_inbox i ON i.id = lc.command_inbox_id AND i.status = 'completed'
      JOIN football_players fp ON fp.id = lc.football_player_id
     WHERE lc.match_id = ${matchId} AND lc.cell_index = ${cellIndex} AND lc.outcome = 'accepted'
     ORDER BY lc.football_player_id, lc.decided_at`;
}

/** The check running for a match right now, for a player who (re)joins while it runs. */
export async function activeLiveCheck(matchId: string): Promise<LiveCheckEvent | null> {
  const [row] = await sql<Array<{
    actor_user_id: string; cell_index: number; typed: string; turn_number: number; state_version: number;
    started_at: Date; cutoff_at: Date;
  }>>`
    SELECT lc.actor_user_id, lc.cell_index, lc.typed, lc.turn_number, lc.state_version, lc.started_at, lc.cutoff_at
      FROM football_grid_live_checks lc
      JOIN football_grid_matches gm ON gm.match_id = lc.match_id
     WHERE lc.match_id = ${matchId} AND lc.outcome = 'pending' AND lc.cutoff_at > now()
       AND gm.state_version = lc.state_version
     ORDER BY lc.started_at DESC LIMIT 1`;
  if (!row) return null;
  return {
    matchId, actorUserId: row.actor_user_id, cellIndex: row.cell_index, typed: row.typed, turnNumber: row.turn_number,
    stateVersion: row.state_version, startedAt: new Date(row.started_at).toISOString(), until: new Date(row.cutoff_at).toISOString(),
  };
}

type ReviewedCheck = {
  first: string; second: string; decision: 'accept' | 'reject' | 'clarify'; source: string;
};

const spellingHint: Record<string, string> = {
  en: 'Check the spelling and try the full name.',
  ka: 'შეამოწმე მართლწერა და სცადე სრული სახელის შეყვანა.',
  es: 'Revisa la ortografía y prueba con el nombre completo.',
  tr: 'Yazımı kontrol et ve tam adı dene.',
  ru: 'Проверьте написание и введите полное имя.',
  pt: 'Confira a grafia e tente o nome completo.',
  de: 'Prüfe die Schreibweise und gib den vollen Namen ein.',
  fr: 'Vérifie l’orthographe et essaie le nom complet.',
  el: 'Έλεγξε την ορθογραφία και δοκίμασε το πλήρες όνομα.',
  it: 'Controlla l’ortografia e prova con il nome completo.',
  id: 'Periksa ejaan dan coba nama lengkap.',
  ar: 'تحقق من الإملاء وجرب الاسم الكامل.',
};

/** What a check needs to know about the match and the footballer that the answer path does not carry. */
export async function liveCheckContext(matchId: string, footballPlayerId: string):
  Promise<{ policy: LiveCheckPolicy; playerName: string | null; reviews: ReviewedCheck[]; evidence?: PlayerEvidence }> {
  const [row] = await sql<Array<PlayerEvidence & { origin: string | null; name: string | null; reviews: ReviewedCheck[] }>>`
    SELECT gm.origin, fp.name, fp.transfermarkt_id AS "sourceId", fp.date_of_birth::text AS dob,
           fp.position_group AS position, fp.source_payload->>'position' AS "sourcePosition",
           fp.data_quality_status = 'usable' AS usable,
           (SELECT jsonb_agg(jsonb_build_object('first',r.first_key,'second',r.second_key,
                      'decision',r.decision,'source',r.source_url))
              FROM football_grid_reviewed_checks r
             WHERE r.source_id=fp.transfermarkt_id AND r.dob=fp.date_of_birth AND r.canonical=fp.name
               AND fp.data_quality_status='usable' AND (r.expires_at IS NULL OR r.expires_at>now())) AS reviews,
           CASE WHEN ${config.FOOTBALL_GRID_CONTRADICTIONS !== 'off'} THEN ARRAY(
             SELECT d.entity_ref FROM football_grid_criterion_definitions d
              WHERE d.family = 'wildcard'
                AND EXISTS (SELECT 1 FROM football_grid_criterion_players cp
                  WHERE cp.judge_version_id = gm.judge_version_id AND cp.definition_id = d.id
                    AND cp.football_player_id = fp.id)
           ) ELSE ARRAY[]::text[] END AS listed
      FROM football_grid_matches gm LEFT JOIN football_players fp ON fp.id = ${footballPlayerId}
     WHERE gm.match_id = ${matchId}`;
  return { policy: liveCheckPolicy(row?.origin ?? null), playerName: row?.name ?? null, reviews: row?.reviews ?? [], evidence: row };
}

/**
 * Checks one move and returns whether the footballer is accepted. The same footballer for the same two clues reuses a
 * decision the model itself took in the last 30 days (never a reused one, never one HQ refused, never one read from a
 * career record of ours, which may have changed since); past a player's allowance a move is judged without a check.
 */
export async function runFootballGridLiveCheck(input: {
  commandInboxId: string;
  processingFence: string;
  state: FootballGridState;
  policy: LiveCheckPolicy;
  actorUserId: string;
  cellIndex: number;
  footballPlayerId: string;
  judgeVersionId: string;
  playerName: string;
  evidence?: PlayerEvidence;
  resolvedExactly?: boolean;
  reviews?: ReviewedCheck[];
  locale?: string | null;
  typed: string;
  /** When the wait for this move ends, if it began before this check. */
  until?: number;
  /** His birth year, when others share his name. */
  born?: number | null;
  /**
   * The name did not settle who was meant (it used to be refused unasked): what the model knows comes first, and its
   * "no" stands. Only a possible yes is worth a web search.
   */
  unsettledName?: boolean;
  /** Whether a name the model read is, by our own name index, this very footballer. */
  sameFootballer: (name: string) => Promise<boolean>;
}): Promise<boolean> {
  const row = input.state.board.rows[Math.floor(input.cellIndex / 3)];
  const column = input.state.board.columns[input.cellIndex % 3];
  if (!row || !column) return false;
  const question = liveCheckQuestion(row, column, input.born);
  if (!question) return false;
  const { policy } = input;
  const waitMs = config.FOOTBALL_GRID_LIVE_CHECK_WAIT_MS;
  const searchMs = onSeat() ? Math.min(SEAT_SEARCH_MS, Math.max(waitMs - 4_000, SEARCH_MS)) : SEARCH_MS;
  /** The least worth giving the model for a sheet or its memory: on the subscription it takes about 2 seconds. */
  const askMs = onSeat() ? 2_500 : 1_500;
  // The wait starts now: lookups before the model share it, and none of them may run long.
  const until = input.until ?? Date.now() + waitMs;
  const left = (): number => until - Date.now();
  const within = <T, F = T>(work: PromiseLike<T>, fallback: F, limit = left()): Promise<T | F> => {
    let timer: NodeJS.Timeout | undefined;
    return Promise.race([Promise.resolve(work), new Promise<F>(resolve => {
      timer = setTimeout(() => resolve(fallback), Math.max(0, limit));
    })]).finally(() => clearTimeout(timer));
  };

  type Known = { review?: string; outcome: 'accepted' | 'refused'; verdict: string | null; searched: boolean; source_url: string | null };
  // Normal lists and the used-player guard have already run. A curated web
  // result is reusable only for this exact identity and these two clues.
  const exactName = input.typed.trim().normalize('NFC').toLowerCase() === input.playerName.normalize('NFC').toLowerCase();
  const review = (input.resolvedExactly || exactName) && input.reviews?.find(r =>
    (r.first === row.key && r.second === column.key) || (r.first === column.key && r.second === row.key));
  if (review && review.decision === 'clarify') {
    throw new BadRequestError(spellingHint[input.locale ?? 'en'] ?? spellingHint.en, { gridCode: 'GRID_CHECK_SPELLING' });
  }
  if (review && review.decision === 'reject') return false;
  // As with cached web verdicts, searched describes the evidence, not a new API call.
  const [cached] = review && review.decision === 'accept' && review.source.startsWith('https://')
    ? [{ outcome: 'accepted', verdict: 'yes', searched: true, source_url: review.source, review: 'confirmed' } as Known]
    : await within<readonly Known[]>(sql<Known[]>`
    SELECT outcome, verdict, searched, source_url, review
      FROM football_grid_live_checks
     WHERE judge_version_id = ${input.judgeVersionId}
       AND ((row_key = ${row.key} AND column_key = ${column.key})
         OR (row_key = ${column.key} AND column_key = ${row.key}))
       AND football_player_id = ${input.footballPlayerId} AND review <> 'refused'
       AND model IS DISTINCT FROM 'cache' AND model IS DISTINCT FROM 'career' AND decided_at > now() - interval '30 days'
       AND (outcome = 'refused' OR (outcome = 'accepted' AND (policy = 'ranked' OR ${policy} = 'unranked'
         OR (review = 'confirmed' AND searched AND source_url LIKE 'https://%'))))
     ORDER BY (review = 'confirmed') DESC, decided_at DESC LIMIT 1`, []);
  // Preserve prior decisions. A local refusal consumes no model budget or clock pause.
  // A previous unsourced rejection cannot settle a ranked exception.
  let known: Known | undefined = policy === 'ranked' && cached?.outcome === 'refused'
    && cached.review !== 'confirmed' && !(cached.searched && cached.source_url) ? undefined : cached;
  const deployed = config.NODE_ENV === 'staging' || config.NODE_ENV === 'prod';
  const exact = Boolean(input.resolvedExactly || exactName);
  let route = review ? 'reviewed' : known ? 'cache' : 'no_profile';
  let career = false;
  let verifyCareer = false;
  const e = input.evidence;
  const pilot = config.FOOTBALL_CAREER_PILOT;
  let careerAnswered = false;
  // A model refusal is not proof against a newly imported appearance.
  const recheck = deployed && known?.outcome === 'refused' && known.review !== 'confirmed';
  if ((!known || recheck) && deployed && pilot !== 'off' && e?.usable && e.sourceId && e.dob &&
      left() > Math.min(2_000, waitMs * 0.75) + 400) {
    const evidence = careerDecision(sql, input.judgeVersionId, input.footballPlayerId, e.sourceId,
      e.dob, input.typed, [row, column], input.resolvedExactly, true).catch(() => null);
    const result = await within(evidence, null, 400);
    careerAnswered = result !== null;
    if (!known) route = result ? 'insufficient_evidence' : 'evidence_unavailable';
    if (result) {
      const [decision, excluded] = result;
      const conflict = Boolean(decision && excluded);
      const refused = decision === false || excluded;
      if (decision !== null || excluded) {
        logger.info({ commandInboxId: input.commandInboxId, policy, pilot, conflict, refused }, 'Grid career evidence');
      }
      if (conflict && pilot === 'on') {
        route = 'conflicting_evidence';
        known = undefined;
        verifyCareer = true;
      }
      if (pilot === 'on' && !conflict) {
        if (refused && exact) {
          logger.info({ commandInboxId: input.commandInboxId, policy, reason: excluded ? 'reviewed_exclusion' : 'identity_or_birth' }, 'Grid local refusal');
          return false;
        }
        if (decision && policy === 'ranked' && !(exact && decision.direct)) {
          known = undefined;
          route = 'ranked_verification';
          verifyCareer = true;
        } else if (decision) {
          route = decision.direct ? 'appearance' : 'career';
          career = true;
          known = { outcome: 'accepted', verdict: 'yes', searched: false,
            source_url: 'https://www.transfermarkt.com/spielbericht/index/spielbericht/' + decision.game };
        }
      }
    }
  }
  const mode = config.FOOTBALL_GRID_CONTRADICTIONS;
  if (!known && !verifyCareer && e && mode !== 'off') {
    const unavailable = (err: unknown): null => {
      logger.warn({ err }, 'Football Grid coverage unavailable');
      return null;
    };
    const enforced = (reason: string): boolean => mode === 'enforce' || (mode === 'verified' && exact && e.usable &&
      (reason === 'career' || reason === 'list' || (reason === 'birth_decade' &&
        e.listed.filter(k => k.startsWith('wildcard:born-')).length === 1)));
    // Fresher match evidence outranks a published career: when it did not answer, a ruled-out clue settles nothing.
    const dated = config.FOOTBALL_GRID_RULED_OUT === 'on' && careerAnswered && e.usable && e.sourceId && e.dob;
    const clash = contradiction(e, row) ?? contradiction(e, column);
    // Side by side, so the second lookup takes no time from the check.
    const [reason, clue] = clash && enforced(clash) ? [clash, null] : await Promise.all([
      clash ?? within(coveredMiss(sql, input.judgeVersionId, input.footballPlayerId, row.id, column.id).catch(unavailable), null, 250),
      dated ? within(ruledOutClue(sql, input.judgeVersionId, input.footballPlayerId, e.sourceId!, e.dob!, row.key, column.key)
        .catch(unavailable), null, 250) : null,
    ]);
    if (reason) {
      logger.info({ commandInboxId: input.commandInboxId, mode, reason }, 'Football Grid clue contradiction');
      if (enforced(reason)) return false;
    }
    // The same footballer the model would be asked about, so no exact spelling is needed.
    if (clue) {
      logger.info({ commandInboxId: input.commandInboxId, policy, reason: 'ruled_out', clue }, 'Football Grid clue contradiction');
      return false;
    }
  }
  if (!known) {
    const spent = await within<ReadonlyArray<{ today: number }> | null>(sql<Array<{ today: number }>>`
      SELECT count(*)::int AS today FROM football_grid_live_checks
       WHERE actor_user_id = ${input.actorUserId} AND started_at > now() - interval '1 day'
         AND model IS DISTINCT FROM 'cache' AND (model IS DISTINCT FROM 'career' OR check_details->>'decidedBy' = 'sheet')`, null);
    if (!spent && deployed) throw new FootballGridJudgeUnavailableError('insufficient check time');
    if (!spent || (spent[0]?.today ?? 0) >= LIVE_CHECKS_PER_DAY) return false;
  }
  if (!known && left() < Math.min(2_000, waitMs * 0.75)) {
    throw new FootballGridJudgeUnavailableError('insufficient check time');
  }

  // Starting a check also stretches the command's lease past the check's cutoff, so no other worker takes it over.
  const inserted = await sql<Array<{ outcome: StoredOutcome; started_at: Date; cutoff_at: Date }>>`
    WITH lease AS (
      UPDATE football_grid_command_inbox
         SET processing_lease_until = GREATEST(processing_lease_until, now() + make_interval(secs => ${waitMs / 1000 + 15}))
       WHERE id = ${input.commandInboxId} AND status = 'processing' AND processing_fence = ${input.processingFence}
      RETURNING id
    )
    INSERT INTO football_grid_live_checks (
      command_inbox_id, match_id, turn_number, state_version, actor_user_id, cell_index, football_player_id,
      judge_version_id, row_key, column_key, typed, policy, cutoff_at,
      outcome, verdict, searched, source_url, model, decided_at, check_details
    )
    SELECT id, ${input.state.matchId}, ${input.state.turnNumber}, ${input.state.stateVersion}, ${input.actorUserId},
           ${input.cellIndex}, ${input.footballPlayerId}, ${input.judgeVersionId}, ${row.key}, ${column.key},
           ${input.typed.slice(0, 120)}, ${policy}, now() + make_interval(secs => ${Math.max(left(), 1_000) / 1000}),
           ${known?.outcome ?? 'pending'}, ${known?.verdict ?? null}, ${known?.searched ?? false},
           ${known?.source_url ?? null}, ${career ? 'career' : known ? 'cache' : null},
           CASE WHEN ${known ? 'decided' : 'pending'} = 'decided' THEN now() END, jsonb_build_object('route', ${route}::text)
      FROM lease
    ON CONFLICT (command_inbox_id) DO NOTHING
    RETURNING outcome, started_at, cutoff_at`;
  const fresh = inserted[0];
  if (!fresh) return (await storedLiveCheck(input.commandInboxId, input.processingFence)) === true;
  if (fresh.outcome !== 'pending') return fresh.outcome === 'accepted';

  started?.({
    matchId: input.state.matchId, actorUserId: input.actorUserId, cellIndex: input.cellIndex, typed: input.typed,
    turnNumber: input.state.turnNumber,
    stateVersion: input.state.stateVersion, startedAt: new Date(fresh.started_at).toISOString(), until: new Date(fresh.cutoff_at).toISOString(),
  });
  const pool = `football_grid_${policy}`;
  const isSame = input.sameFootballer;
  let recalled: Reading | null = null;
  let searched: Reading | null = null;
  const usage: Record<string, unknown> = {};
  const price = new Map([['claude-opus-5-6', 4], ['claude-sonnet-5-6', 2], ['claude-sonnet-5-5', 2]]).get(config.ANSWER_CHECK_MODEL);
  const meter = (step: 'search' | 'recall' | 'sheet') => {
    usage[step] = null; // A timeout with no provider usage has unknown cost.
    return (u: CheckUsage) => {
      const searches = u.server_tool_use?.web_search_requests ?? 0;
      const writes = u.cache_creation_input_tokens ?? 0;
      const reads = u.cache_read_input_tokens ?? 0;
      usage[step] = { input: u.input_tokens, output: u.output_tokens, searches, writes, reads,
        // USD per million input tokens = microdollars per token; output costs five times as much. No prompt caching requested.
        estimatedMicroUsd: price && !writes && !reads
          ? price * (u.input_tokens + 5 * u.output_tokens) + searches * 10_000 : null };
    };
  };
  // Our own records speak for a clue the sheet rules out: only the web can settle that, not the model's memory.
  let disputed = false;
  // A sheet that may exist was not read (no time, a slow or failed lookup or reading): it may still prove him, so a
  // remembered "no" settles nothing in ranked. A sheet known to be missing, or a spent allowance, is not unread.
  let unread = false;
  // Null: a sheet is missing or leaves the square open. A web search takes up to six seconds, and that time stays free.
  let lateNow = (): void => undefined;
  const pageIsLate = new Promise<'late'>((resolve) => { lateNow = () => resolve('late'); });
  const readSheets = async (): Promise<SheetVerdict | null> => {
    unread = true;
    if (left() < searchMs + askMs) return null;
    const sheets = await within(careerSheets(sql, input.footballPlayerId, row, column), undefined, READ_MS);
    if (sheets === null) unread = false;
    if (!sheets) return null;
    const source = sheets.player.url;
    if (ownTeammate(sheets, [row, column])) return { verdict: 'no', source };
    // Enough for the allowance lookup and a second for the model, or the allowance is not touched.
    if (left() < searchMs + askMs) return null;
    // Read beside the model, so it takes no time from it. Without its answer a refusal is not safe.
    const supported = supportedClues(sql, input.judgeVersionId, input.footballPlayerId, row.key, column.key).catch(() => null);
    const allowed = await within(takeCheck('football_grid_sheets', 'recall', 0.5, 500), undefined, 500);
    if (allowed === false) unread = false;
    if (!allowed) return null;
    // On the subscription it may take longer than the time it has alone: then the web search runs beside it.
    const alone = Math.min(left() - searchMs, SHEET_ALONE_MS);
    const timeout = onSeat() ? left() - 300 : alone;
    let isLate = false;
    const timer = onSeat() ? setTimeout(() => { isLate = true; lateNow(); }, Math.max(0, alone)) : undefined;
    const asked = (clue: FootballGridCriterionView): PageClue => ({ label: clue.labelEn, rule: clueRule(clue)!, family: clue.family, key: clue.key });
    const clues: [PageClue, PageClue] = [asked(row), asked(column)];
    const pages = pageQuestion(input.playerName, sheets, clues);
    const said = await readEvidence(pages ? PAGE_TASK : SHEET_TASK, pages ?? sheetQuestion(input.playerName, sheets, clues), timeout, meter('sheet')).finally(() => clearTimeout(timer));
    unread = !said;
    const read = said && provableVerdicts(said, [row, column], sheets,
      pages === null ? undefined : (i) => pagesCanProve(clues[i]!, i as 0 | 1, input.playerName, sheets));
    // Only a refusal needs it, and it may not eat into the time kept for the search.
    const held = read?.includes('no') ? (await within(supported, null, Math.min(READ_MS, left() - (isLate ? 100 : searchMs)))) ?? [row.key, column.key] : [];
    const open = (clue: FootballGridCriterionView) => held.includes(clue.key) || mayHoldPassport(clue, sheets);
    const verdict = sheetVerdict(read, [open(row), open(column)]);
    // Nor can memory settle a nationality the page cannot.
    disputed = verdict === 'unsure' && Boolean(read && (read.includes('no') || [row, column].some((clue, i) => read[i] !== 'yes' && mayHoldPassport(clue, sheets))));
    return verdict === 'unsure' ? null : { verdict, source };
  };
  let unavailable = false;
  // Other games, and a name that settled nobody, ask the model's memory beside the sheet, so an open sheet takes no time from it and a search keeps its
  // own. Null: too slow or failed, so the search is asked instead.
  const askMemory = async (): Promise<Reading | 'spent' | null> => {
    const limit = Math.max(Math.min(left() - searchMs, 5_000), askMs);
    const end = Date.now() + limit;
    const allowed = await within<boolean | null>(takeCheck(pool, 'recall', 0.25, limit), null, limit);
    if (!allowed) return allowed === false ? 'spent' : null;
    if (end - Date.now() < 1_000) return null;
    return forFootballer(isSame, await recall(question, input.playerName, end - Date.now(), meter('recall')));
  };
  const memory = policy === 'unranked' || (input.unsettledName && !verifyCareer) ? askMemory().catch((err: unknown) => {
    logger.warn({ err }, 'Football Grid memory check failed');
    return null;
  }) : null;
  /** His page, while it is read on beside the other steps; `said` once it is there (null: it leaves the square open). */
  const late: { page: Promise<SheetVerdict | null> | null; said?: SheetVerdict | null; web?: Promise<unknown> } = { page: null };
  const bySheet = (verdict: SheetVerdict): void => {
    searched = { ...verdict, name: input.playerName, rarity: 0 };
    // Stored like a match sheet's decision, which no version of this code ever reuses.
    usage.decidedBy = 'sheet';
  };
  /** The page and the web side by side: the first that settles the square counts. When both have and do not agree, nobody knows. */
  const firstSafe = async (web: Promise<Reading | null>, page: Promise<SheetVerdict | null>): Promise<void> => {
    let fromWeb: Reading | null | undefined;
    let fromPage: SheetVerdict | null | undefined;
    let webFirst = false;
    const settles = (r: Reading | null | undefined): boolean => Boolean(r) && liveCheckOutcome(policy, null, r!) !== 'unsure';
    const both = [web.then((r) => { fromWeb = r; webFirst = !fromPage && settles(r); }, (err: unknown) => { fromWeb = null; logger.warn({ err }, 'Football Grid web check failed'); }), page.then((v) => { fromPage = v; })];
    await within(Promise.race(both), undefined);
    // The other one is waited for while nothing is settled, else only a moment: it may be there as good as at once.
    await within(Promise.all(both), undefined, fromPage || settles(fromWeb) ? Math.min(OTHER_MS, left() - 500) : left());
    if (fromPage && settles(fromWeb) && fromWeb!.verdict !== fromPage.verdict) {
      logger.info({ commandInboxId: input.commandInboxId, page: fromPage.verdict, web: fromWeb!.verdict }, 'Football Grid page and web disagree');
      searched = { ...fromWeb!, verdict: 'unsure', source: null };
    } else if (fromPage && !webFirst) bySheet(fromPage);
    else searched = fromWeb ?? null;
  };
  // Every step asks only for the time that is left; one that starts too late is skipped.
  try {
    // A positive match sheet that needs verifying goes to the web: a career page may lag behind it.
    if (config.FOOTBALL_GRID_SHEETS === 'on' && !verifyCareer) {
      const reading = readSheets().catch((err: unknown) => {
        logger.warn({ err }, 'Football Grid career sheets unavailable');
        return null;
      });
      const verdict = await Promise.race([reading, pageIsLate]);
      if (verdict === 'late') {
        late.page = reading;
        void reading.then((said) => { late.said = said; });
      } else if (verdict) bySheet(verdict);
    }
    if (!searched && memory && !disputed && !(unread && policy === 'ranked')) {
      const answer = await memory;
      if (answer === 'spent') unavailable = true;
      else recalled = answer;
      // His page came meanwhile: what it proves goes before memory, and what it disputes memory cannot settle.
      if (late.said) bySheet(late.said);
      else if (late.page && disputed) recalled = null;
    }
    // Ranked needs a source for its yes, so what the model remembers only ever spares it the search with a "no".
    const needsSearch = !searched && recalled?.verdict !== 'no' && (policy === 'ranked' || (!unavailable && recalled?.verdict !== 'yes'));
    if (needsSearch && late.page && left() > 1_500) {
      // The allowance is asked beside the page too, and not spent when the page was quicker.
      const putBack = (day: string): Promise<void> => giveBackCheck(pool, 'search', day).catch((err: unknown) => { logger.warn({ err }, 'Football Grid search allowance not put back'); });
      const web = (async () => {
        const taken = takeCheckOn(pool, 'search', 0.25);
        const day = await within(taken, null);
        if (day === null) {
          // Used up, or the lookup came too late: then it may still take one.
          unavailable = true;
          void taken.then((late) => (late === null ? undefined : putBack(late)), () => undefined);
          return null;
        }
        if (late.said || left() <= 1_500) { await putBack(day); return null; }
        return forFootballer(isSame, await search(question, input.playerName, left(), meter('search')));
      })();
      late.web = web.catch(() => null);
      await firstSafe(web, late.page);
    } else if (needsSearch && left() > 1_500) {
      if (!(await within(takeCheck(pool, 'search', 0.25), false))) unavailable = true;
      else if (left() > 1_500) searched = await forFootballer(isSame, await search(question, input.playerName, left(), meter('search')));
    }
    // Nothing else settled it, and his page is still being read.
    if (late.page && !searched && recalled?.verdict !== 'no' && liveCheckOutcome(policy, recalled, null) === 'unsure') {
      const verdict = await within(late.page, null);
      if (verdict) bySheet(verdict);
    }
  } catch (error) {
    logger.warn({ err: error, matchId: input.state.matchId }, 'Football Grid live check failed');
  }
  const verdict = recalled?.verdict === 'no' && !searched ? 'refused' : liveCheckOutcome(policy, recalled, searched);
  // A model disagreement with a positive match sheet requires review.
  const decided = verifyCareer && verdict === 'refused' ? 'unsure' : verdict;
  const outcome: StoredOutcome = decided === 'unsure' && unavailable ? 'unavailable' : decided;
  const reading = searched ?? recalled;
  // Too late (database time) is a timeout whatever the model said; a worker that lost the command decides nothing.
  const noted = JSON.stringify(usage);
  const [stored] = await sql<Array<{ outcome: StoredOutcome }>>`
    UPDATE football_grid_live_checks lc
       SET outcome = CASE WHEN now() <= lc.cutoff_at THEN ${outcome} ELSE 'timeout' END,
           verdict = ${reading?.verdict ?? null}, searched = ${searched !== null},
           source_url = ${searched?.source?.slice(0, 500) ?? null}, model = ${usage.decidedBy ? 'career' : config.ANSWER_CHECK_MODEL}, decided_at = now(),
           check_details = check_details || ${noted}::text::jsonb
     WHERE lc.command_inbox_id = ${input.commandInboxId} AND lc.outcome = 'pending'
       AND EXISTS (
         SELECT 1 FROM football_grid_command_inbox i
          WHERE i.id = lc.command_inbox_id AND i.status = 'processing' AND i.processing_fence = ${input.processingFence}
       )
    RETURNING outcome`;
  // The slower of page and web ends after the verdict: what it used is noted then, and nobody waits for it.
  if (stored && late.page) {
    void Promise.all([late.page, late.web]).then(async () => {
      const all = JSON.stringify(usage);
      if (all !== noted) await sql`UPDATE football_grid_live_checks SET check_details = check_details || ${all}::text::jsonb WHERE command_inbox_id = ${input.commandInboxId} AND outcome <> 'pending'`;
    }).catch((err: unknown) => logger.warn({ err }, 'Football Grid late usage not noted'));
  }
  return stored ? settled(stored.outcome) : false;
}
