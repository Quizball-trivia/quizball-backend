import type { Sql } from 'postgres';
import { createHash } from 'node:crypto';
import type { SkyShotPrompt, Verdict } from '../sky-shot/sky-shot.rules.js';

type Fact = { canonical: string; excluded: string[] };

// The exporter binds each explicitly reviewed exclusion to an exact clue or
// question revision. An incomplete career is never evidence of a negative.
export async function gridConflict(db: Sql, version: string, player: string, source: string, dob: string, typed: string, keys: string[], resolvedExactly = false) {
  const [fact] = await db<Pick<Fact, 'excluded'>[]>`
    SELECT excluded FROM football_answer_facts
    WHERE judge_version_id=${version} AND player_id=${player}
      AND (${resolvedExactly} OR alias=${typed.trim().normalize('NFC').toLowerCase()}) AND source_id=${source} AND dob=${dob} AND expires_at>now()
    LIMIT 1`;
  return keys.some(key => fact?.excluded.includes('grid:' + key));
}

export function questionKey(prompt: SkyShotPrompt) {
  return 'sky:' + prompt.id + ':' + createHash('sha256')
    .update(JSON.stringify([prompt.question.en, prompt.rule, prompt.open])).digest('hex');
}

export async function skyFact(db: Sql, prompt: SkyShotPrompt, typed: string): Promise<Verdict | null> {
  const alias = typed.trim().normalize('NFC').toLowerCase();
  if (prompt.kind !== 'footballer' || !alias.includes(' ')) return null;
  const rows = await db<Fact[]>`
    SELECT f.canonical, f.excluded FROM football_answer_facts f
    JOIN football_grid_judge_versions v ON v.id=f.judge_version_id AND v.status='active'
    JOIN football_players p ON p.id=f.player_id AND p.transfermarkt_id::text=f.source_id
      AND p.date_of_birth=f.dob AND p.name=f.canonical AND p.data_quality_status='usable'
    WHERE f.alias=${alias} AND f.expires_at>now() LIMIT 2`;
  if (rows.length !== 1) return null;
  const [fact] = rows;
  const answers = prompt.answers.filter(a => a.name.en === fact.canonical);
  if (answers.length > 1) return null;
  if (answers.length === 1) {
    const [a] = answers;
    return { fits: true, answer: prompt.answers.indexOf(a), name: a.name.en, tier: a.tier };
  }
  return fact.excluded.includes(questionKey(prompt)) ? { fits: false } : null;
}

type CareerRow = { exactAlias: boolean; canonical: string; proof: Record<string, string>; listed: string[] };
type Axis = { key: string; family: string; id: string };

export async function careerDecision(db: Sql, version: string, player: string, source: string,
  dob: string, typed: string, axes: [Axis, Axis], resolvedExactly = false) {
  const [fact] = await db<CareerRow[]>`
    SELECT p.name AS canonical, f.proof, EXISTS (
      SELECT 1 FROM football_answer_facts a
      WHERE a.judge_version_id=f.judge_version_id AND a.player_id=f.player_id
        AND a.alias=${typed.trim().normalize('NFC').toLowerCase()} AND a.expires_at>now()
        AND a.source_id=f.source_id AND a.dob=f.dob AND a.canonical=p.name
    ) AS "exactAlias", ARRAY(
      SELECT DISTINCT d.entity_ref FROM football_grid_criterion_players cp
      JOIN football_grid_criterion_definitions d ON d.id=cp.definition_id
      JOIN football_grid_criterion_bindings cb ON cb.definition_id=d.id AND cb.judge_version_id=f.judge_version_id
        AND cb.status='bound' AND cb.criterion_id IN (${axes[0].id},${axes[1].id})
      WHERE cp.judge_version_id=f.judge_version_id AND cp.football_player_id=f.player_id
        UNION SELECT bd.entity_ref FROM football_grid_criterion_players bp
        JOIN football_grid_criterion_definitions bd ON bd.id=bp.definition_id
        WHERE bp.judge_version_id=f.judge_version_id AND bp.football_player_id=f.player_id
          AND bd.entity_ref LIKE 'wildcard:born-%'
    ) AS listed
    FROM football_career_snapshot f JOIN football_players p ON p.id=f.player_id
    WHERE f.judge_version_id=${version} AND f.player_id=${player} AND f.source_id=${source}
      AND f.dob=${dob} AND f.expires_at>now()
      AND 2=(SELECT count(DISTINCT b.criterion_id) FROM football_grid_criterion_bindings b
        JOIN football_grid_criterion_definitions d ON d.id=b.definition_id
        WHERE b.judge_version_id=f.judge_version_id AND b.status='bound'
          AND ((b.criterion_id=${axes[0].id} AND d.entity_ref=${axes[0].key})
            OR (b.criterion_id=${axes[1].id} AND d.entity_ref=${axes[1].key})))`;
  const normalize = (s: string) => s.trim().normalize('NFC').toLowerCase();
  if (!fact || (!resolvedExactly && !fact.exactAlias && normalize(typed) !== normalize(fact.canonical))) return null;
  const decade = Math.floor(Number(dob.slice(0, 4)) / 10) * 10;
  const born = 'wildcard:born-' + decade + 's';
  let game: string | undefined;
  let missing = false;
  for (const { key, family } of axes) {
    if (fact.listed.includes(key)) continue;
    if (family === 'teammate' && key === 'teammate:' + player) return false;
    if (family === 'wildcard' && /^wildcard:born-\d{3}0s$/.test(key) && fact.listed.includes(born) &&
        fact.listed.filter(k => k.startsWith('wildcard:born-')).length === 1) return false;
    const id = fact.proof[key];
    const prefix = family === 'trophy_award' ? 'trophy' : family;
    if (['club', 'league', 'manager', 'teammate', 'trophy'].includes(prefix) &&
        key.startsWith(prefix + ':') && typeof id === 'string' && /^[1-9]\d*$/.test(id)) game = id;
    else missing = true;
  }
  return game && !missing ? { game } : null;
}
