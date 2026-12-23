import { config } from '../../core/config.js';
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { takeCheck } from '../open-answers/open-answers.budget.js';
import { readFootballers, type NamedFootballer } from '../open-answers/open-answers.check.js';
import { ruledOutClue } from './football-grid-coverage.js';
import type { FootballGridCriterionView, FootballGridResolvedAnswer } from './football-grid.types.js';

/**
 * Whom a refused Tic Tac Toe answer meant, when our names alone cannot say: a misspelling no name of ours is near, a
 * near miss of somebody else's name, or a name several footballers share. Nothing here judges the square: a footballer
 * found here is either on the square's list already or goes to the same live check as any other unlisted one.
 */

/** Reading a name takes about a second; past this the answer is judged as before. */
const READ_MS = 3_500;
const LOOKUP_MS = 400;
/** Of the footballers sharing a name, how many have their careers looked at. */
const CAREERS = 6;
const READINGS_KEPT = 2_000;
/** Abuse guard, per player and server: texts nobody can read leave no live check behind to count. */
export const NAME_READINGS_PER_DAY = 100;

const readings = new Map<string, readonly NamedFootballer[]>();

let spentOn = '';
const spent = new Map<string, number>();

export function forgetNameReadings(): void {
  readings.clear();
  spent.clear();
}

function allowed(actorUserId: string): boolean {
  const today = new Date().toISOString().slice(0, 10);
  if (today !== spentOn) spent.clear();
  spentOn = today;
  const used = spent.get(actorUserId) ?? 0;
  if (used >= NAME_READINGS_PER_DAY) return false;
  spent.set(actorUserId, used + 1);
  return true;
}

/** A refused text whose footballer we could not tell. One recognised footballer is the live check's own case. */
export function nameUnsettled(resolution: FootballGridResolvedAnswer): boolean {
  if (resolution.outcome !== 'wrong' || resolution.normalizedInput.length < 3) return false;
  const { reason, candidateCount } = resolution.diagnostics;
  return reason === 'no_matching_alias' || reason === 'nearest_typo_not_in_cell'
    || (reason === 'recognized_not_in_cell' && candidateCount > 1);
}

export interface Namesake {
  id: string;
  born: number | null;
  sourceId: string | null;
  dob: string | null;
  /** How many of the square's two clues the pinned version lists him for. */
  support: number;
}

async function within<T>(work: Promise<T>, fallback: T, limit = LOOKUP_MS): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<T>((resolve) => { timer = setTimeout(() => resolve(fallback), limit); })]);
  } finally {
    clearTimeout(timer);
  }
}

/** The footballers sharing a name, the likeliest answer to the square first, without those a clue is ruled out for. */
async function namesakes(judgeVersionId: string, ids: readonly string[], row: FootballGridCriterionView, column: FootballGridCriterionView): Promise<Namesake[]> {
  if (ids.length === 0) return [];
  const rows = await sql<Namesake[]>`
    SELECT p.id::text AS id, extract(year FROM p.date_of_birth)::int AS born, p.transfermarkt_id AS "sourceId", p.date_of_birth::text AS dob,
           (SELECT count(DISTINCT d.entity_ref)::int FROM football_grid_criterion_definitions d
              JOIN football_grid_criterion_players cp ON cp.definition_id = d.id
             WHERE d.entity_ref IN (${row.key}, ${column.key}) AND cp.judge_version_id = ${judgeVersionId}
               AND cp.football_player_id = p.id) AS support
      FROM football_players p
      LEFT JOIN football_grid_judge_players jp ON jp.judge_version_id = ${judgeVersionId} AND jp.football_player_id = p.id
     WHERE p.id IN (SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::text::jsonb)::uuid)
     ORDER BY support DESC, jp.rank_score DESC NULLS LAST, p.id`;
  const likeliest = rows.slice(0, CAREERS);
  if (config.FOOTBALL_GRID_RULED_OUT !== 'on' || config.FOOTBALL_GRID_CONTRADICTIONS === 'off') return likeliest;
  const ruled = await Promise.all(likeliest.map(({ id, sourceId, dob }) => (sourceId && dob
    ? ruledOutClue(sql, judgeVersionId, id, sourceId, dob, row.key, column.key) : null)));
  return likeliest.filter((_, i) => !ruled[i]);
}

/** A birth year the model gives may be one off; an unknown one on either side says nothing. */
const sameYear = (a: number | null, b: number | null): boolean | null => (a && b ? Math.abs(a - b) <= 1 : null);

/** Whom the text names, best known first. Null when it could not be read now (off, over budget, too slow). */
async function read(normalized: string, typed: string, actorUserId: string, onRead?: () => void): Promise<readonly NamedFootballer[] | null> {
  const known = readings.get(normalized);
  if (known) return known;
  if (!allowed(actorUserId) || !(await within(takeCheck('football_grid_names', 'recall', 0.25), false))) return null;
  onRead?.();
  // The live check that may follow shares the wait, so reading never takes more than half of it.
  const named = await readFootballers(typed, Math.min(READ_MS, config.FOOTBALL_GRID_LIVE_CHECK_WAIT_MS / 2));
  if (!named) return null;
  if (readings.size >= READINGS_KEPT) readings.delete(readings.keys().next().value!);
  readings.set(normalized, named);
  return named;
}

export type NameFinding =
  /** On the square's list (or already used there): the answer is settled. */
  | { kind: 'listed'; resolution: FootballGridResolvedAnswer }
  /** Not on the list: for the live check, as the one born in `born` when others share his name. */
  | { kind: 'unlisted'; playerId: string; born: number | null };

export async function findNamedFootballer(input: {
  resolution: FootballGridResolvedAnswer;
  typed: string;
  actorUserId: string;
  judgeVersionId: string;
  row: FootballGridCriterionView;
  column: FootballGridCriterionView;
  /** Already claimed in this match, or the same man under another record. */
  isUsed: (playerId: string) => boolean;
  /** A name read on this square the way every typed answer is. */
  judge: (name: string) => Promise<FootballGridResolvedAnswer>;
  /** Called once, just before a model is asked. */
  onRead?: () => void;
}): Promise<NameFinding | null> {
  const { resolution, judgeVersionId, row, column } = input;
  const look = async (ids: readonly string[]): Promise<Namesake[]> =>
    within(namesakes(judgeVersionId, ids.filter((id) => !input.isUsed(id)), row, column).catch((err: unknown) => {
      logger.warn({ err }, 'Football Grid namesakes unavailable');
      return [];
    }), []);

  if (resolution.diagnostics.reason === 'recognized_not_in_cell') {
    // One clue on our list is reason enough to ask about him; with none the text may as well be a bigger name misspelt.
    const best = (await look(resolution.namesakeIds ?? resolution.diagnostics.candidatePlayerIds)).find((man) => man.support > 0 && man.born);
    if (best) return { kind: 'unlisted', playerId: best.id, born: best.born };
  }

  const named = await read(resolution.normalizedInput, input.typed, input.actorUserId, input.onRead);
  if (!named?.length) return null;
  const judged = await Promise.all(named.map(async (man) => ({ man, on: await input.judge(man.name) })));

  const listed = judged.filter(({ on }) => on.playerId && (on.outcome === 'correct' || on.outcome === 'already_used'));
  if (listed.length > 0) {
    const born = new Map((await within(sql<Array<{ id: string; born: number | null }>>`
      SELECT id::text AS id, extract(year FROM date_of_birth)::int AS born FROM football_players
       WHERE id IN (SELECT jsonb_array_elements_text(${JSON.stringify(listed.map(({ on }) => on.playerId))}::text::jsonb)::uuid)`
      .then((rows) => [...rows]), [])).map((man) => [man.id, man.born]));
    // As for a name typed correctly, any listed footballer of the very name read is right, whichever namesake was meant;
    // one whose name is only near it has to be shown to be the same man.
    const same = listed.filter(({ man, on }) => ['exact', 'orthographic', 'word_order'].includes(on.diagnostics.method)
      || sameYear(man.born, born.get(on.playerId!) ?? null) === true);
    const hit = same.find(({ on }) => on.outcome === 'correct') ?? same[0];
    if (hit) {
      return { kind: 'listed', resolution: { ...hit.on, aliasId: null, normalizedInput: resolution.normalizedInput,
        diagnostics: { ...hit.on.diagnostics, method: 'safe_typo' } } };
    }
  }

  for (const { man, on } of judged) {
    if (on.diagnostics.reason !== 'recognized_not_in_cell') continue;
    const alone = on.diagnostics.candidateCount === 1;
    const men = await look(on.namesakeIds ?? on.diagnostics.candidatePlayerIds);
    const match = alone ? men.find((candidate) => sameYear(man.born, candidate.born) !== false)
      : men.find((candidate) => candidate.born && candidate.born === man.born) ?? men.find((candidate) => sameYear(man.born, candidate.born));
    if (match) return { kind: 'unlisted', playerId: match.id, born: alone ? null : match.born };
  }
  return null;
}
