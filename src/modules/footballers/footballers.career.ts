import type { Sql } from 'postgres';
import type { FootballerNames } from './footballers.names.js';
import type { Universe } from './footballers.universe.js';

export type Spelling = { eid: string; canonical: string; alias: string; expiry: number };
export async function careerSpellings(db: Sql): Promise<Spelling[]> {
  const rows = await db<Spelling[]>`
    SELECT f.player_id::text AS eid, f.canonical, f.alias, extract(epoch FROM f.expires_at)::float8 * 1000 AS expiry
    FROM football_answer_facts f JOIN football_grid_judge_versions v ON v.id=f.judge_version_id
    JOIN football_players p ON p.id=f.player_id AND p.transfermarkt_id::text=f.source_id
      AND p.date_of_birth=f.dob AND p.name=f.canonical AND p.data_quality_status='usable'
    WHERE v.status='active' AND f.expires_at>now() LIMIT 50001`;
  return rows.length > 50000 ? [] : rows;
}

export function exactSpelling(names: readonly Spelling[], canonical: (id: string) => string | undefined) {
  const byName = new Map<string, Spelling | null>();
  for (const name of names) {
    if (!name.alias.includes(' ') || canonical(name.eid) !== name.canonical) continue;
    byName.set(name.alias, byName.has(name.alias) ? null : name);
  }
  return (text: string) => {
    const exact = byName.get(text.trim().normalize('NFC').toLowerCase());
    return exact && exact.expiry > Date.now() ? exact.eid : null;
  };
}

// Supply exact identities to the short-list games' existing typo veto.
// Never turn a surname, suggestion or approximate match into an answer.
export function withCareerVeto(base: FootballerNames, universe: Pick<Universe, 'player'>, rows: Spelling[]): FootballerNames {
  const lookup = exactSpelling(rows, id => universe.player(id)?.name);
  return { ...base, holders(text) {
    const known = base.holders(text);
    if (known.length) return known;
    const id = lookup(text);
    return id ? [id] : known;
  } };
}
