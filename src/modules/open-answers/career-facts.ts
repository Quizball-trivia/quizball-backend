import type { Sql } from 'postgres';
import { createHash } from 'node:crypto';
import type { SkyShotPrompt, Verdict } from '../sky-shot/sky-shot.rules.js';

type Fact = { canonical: string; excluded: string[] };

// The exporter binds each explicitly reviewed exclusion to an exact clue or
// question revision. An incomplete career is never evidence of a negative.
export async function gridConflict(db: Sql, version: string, player: string, source: string, dob: string, typed: string, keys: string[]) {
  const [fact] = await db<Pick<Fact, 'excluded'>[]>`
    SELECT excluded FROM football_answer_facts
    WHERE judge_version_id=${version} AND player_id=${player}
      AND alias=${typed.trim().normalize('NFC').toLowerCase()} AND source_id=${source} AND dob=${dob} AND expires_at>now()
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
