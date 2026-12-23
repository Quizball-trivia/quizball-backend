import type { Sql } from 'postgres';
import { createHash } from 'node:crypto';
import type { SkyShotPrompt, Verdict } from '../sky-shot/sky-shot.rules.js';

type Fact = { canonical: string; excluded: string[] };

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

type CareerRow = { excluded: boolean | null; exactAlias: boolean | null; canonical: string | null; proof: Record<string, string | null> | null; listed: string[] };
type Axis = { key: string; family: string; id: string };

// Each key represents a distinct country. Require distinct match sheets too.
const leagues = ['premier-league', 'la-liga', 'serie-a', 'bundesliga', 'ligue-1'];
export const aggregateRules = new Map([
  ['wildcard:major-leagues-3', { keys: leagues.map(k => 'league:' + k), minimum: 3 }],
  ['wildcard:titles-multiple-countries', { keys: leagues.map(k => 'trophy:' + k + '-title'), minimum: 2 }],
]);

export async function careerDecision(db: Sql, version: string, player: string, source: string,
  dob: string, typed: string, axes: [Axis, Axis], resolvedExactly = false, expand = false) {
  const normalize = (s: string) => s.trim().normalize('NFC').toLowerCase();
  const keys = axes.filter(c => c.family === 'club' || c.family === 'wildcard').map(c => 'grid:' + c.key);
  const aggregate = expand && axes.some(c => c.family === 'wildcard' && aggregateRules.has(c.key));
  const checkBirth = axes.some(c => c.family === 'wildcard' && /^wildcard:born-\d{3}0s$/.test(c.key));
  // One round trip. Keep reviewed exclusions available even without a current
  // snapshot. Bind the two axes once and probe membership by its full key.
  const [fact] = await db<CareerRow[]>`
    WITH bound AS MATERIALIZED (
      SELECT d.id, d.entity_ref FROM football_grid_criterion_bindings b
      JOIN football_grid_criterion_definitions d ON d.id=b.definition_id
      WHERE b.judge_version_id=${version} AND b.status='bound'
        AND ((b.criterion_id=${axes[0].id} AND d.entity_ref=${axes[0].key})
          OR (b.criterion_id=${axes[1].id} AND d.entity_ref=${axes[1].key}))
    )
    SELECT a.excluded, a."exactAlias", p.name AS canonical,
      CASE WHEN f.player_id IS NOT NULL THEN CASE WHEN ${aggregate} THEN f.proof ELSE jsonb_build_object(
        ${axes[0].key}::text, COALESCE(f.proof -> ${axes[0].key}::text, CASE WHEN ${expand} THEN f.proof -> ('staging:' || ${axes[0].key}::text) END),
        ${axes[1].key}::text, COALESCE(f.proof -> ${axes[1].key}::text, CASE WHEN ${expand} THEN f.proof -> ('staging:' || ${axes[1].key}::text) END)) END END AS proof,
      ARRAY(
        SELECT d.entity_ref FROM bound d WHERE EXISTS (
          SELECT 1 FROM football_grid_criterion_players cp
          WHERE cp.judge_version_id=f.judge_version_id AND cp.definition_id=d.id
            AND cp.football_player_id=f.player_id)
        UNION SELECT bd.entity_ref FROM football_grid_criterion_players bp
        JOIN football_grid_criterion_definitions bd ON bd.id=bp.definition_id
        WHERE ${checkBirth} AND bp.judge_version_id=f.judge_version_id AND bp.football_player_id=f.player_id
          AND bd.entity_ref LIKE 'wildcard:born-%'
      ) AS listed
    FROM football_players p
    LEFT JOIN LATERAL (
      SELECT bool_or(excluded && ARRAY[${keys[0] ?? null}, ${keys[1] ?? null}]::text[]) AS excluded,
        bool_or(alias=${normalize(typed)}) AS "exactAlias"
      FROM football_answer_facts
      WHERE ${!resolvedExactly || keys.length > 0} AND judge_version_id=${version} AND player_id=p.id
        AND (${resolvedExactly} OR alias=${normalize(typed)}) AND source_id=${source}
        AND dob=${dob} AND canonical=p.name AND expires_at>now()
    ) a ON true
    LEFT JOIN football_career_snapshot f ON f.judge_version_id=${version} AND f.player_id=p.id
      AND f.source_id=${source} AND f.dob=${dob} AND f.expires_at>now()
      AND 2=(SELECT count(*) FROM bound)
    WHERE p.id=${player} AND p.transfermarkt_id::text=${source}
      AND p.date_of_birth=${dob} AND p.data_quality_status='usable'`;
  const excluded = fact?.excluded === true;
  if (!fact?.canonical || !fact.proof ||
      (!resolvedExactly && !fact.exactAlias && normalize(typed) !== normalize(fact.canonical))) {
    return [null, excluded] as const;
  }
  const decade = Math.floor(Number(dob.slice(0, 4)) / 10) * 10;
  const born = 'wildcard:born-' + decade + 's';
  let game: string | undefined;
  let missing = false;
  let singleAppearance = false;
  let supplied = 0;
  for (const { key, family } of axes) {
    if (fact.listed.includes(key)) continue;
    if (family === 'teammate' && key === 'teammate:' + player) return [false, excluded] as const;
    if (family === 'wildcard' && /^wildcard:born-\d{3}0s$/.test(key) && fact.listed.includes(born) &&
        fact.listed.filter(k => k.startsWith('wildcard:born-')).length === 1) return [false, excluded] as const;
    supplied++;
    singleAppearance = family === 'club' || family === 'league';
    const rule = aggregate && family === 'wildcard' && aggregateRules.get(key);
    if (rule) {
      const games = new Set(rule.keys.map(k => fact.proof?.[k] ?? fact.proof?.['staging:' + k]).filter((x): x is string =>
        typeof x === 'string' && /^[1-9]\d*$/.test(x)));
      if (games.size >= rule.minimum) game = [...games][0];
      else missing = true;
      continue;
    }
    const id = fact.proof[key] ?? (expand && singleAppearance ? fact.proof['staging:' + key] : null);
    const prefix = family === 'trophy_award' ? 'trophy' : family;
    // Older club definitions use club- instead of club:. Keep the exact bound
    // key for proof lookup, never substitute a similarly named definition.
    const supported = family === 'club'
      ? /^club[:-][a-z0-9-]+$/.test(key)
      : ['league', 'manager', 'teammate', 'trophy'].includes(prefix) && key.startsWith(prefix + ':');
    if (supported && typeof id === 'string' && /^[1-9]\d*$/.test(id)) game = id;
    else missing = true;
  }
  return [game && !missing ? { game, direct: supplied === 1 && singleAppearance } : null, excluded] as const;
}
