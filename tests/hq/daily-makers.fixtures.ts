import type postgres from 'postgres';
import { LANGS, seeded, type Clue, type Text12 } from '../../src/modules/harness/harness.days.facts.js';

// Invented football for the daily makers: clubs, footballers and careers that exist nowhere.

export const text = (s: string): Text12 => Object.fromEntries(LANGS.map((l) => [l, `${s} ${l === 'en' ? '' : l}`.trim()])) as Text12;
const SYL = ['Zor', 'Quib', 'Vlem', 'Trax', 'Plon', 'Dref', 'Skiv', 'Murn', 'Bolt', 'Yeld', 'Crast', 'Fumb'];
export const word = (i: number): string => `${SYL[i % 12]}${SYL[Math.floor(i / 12) % 12]!.toLowerCase()}`;
export const uuid = (i: number): string => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;

export interface Club { ref: string; key: string; name: string }
export interface Player { id: string; name: string; fame: number; clubs: string[] }

/** `clubs` invented clubs and `players` footballers, best known first, each at two to four of the clubs. */
export function universe(clubs: number, players: number, seed = 7): { clubs: Club[]; players: Player[] } {
  const random = seeded(seed);
  const all = Array.from({ length: clubs }, (_, i) => ({ ref: `club:${word(i).toLowerCase()}-fc`, key: `${word(i).toLowerCase()}-fc`, name: `${word(i)} FC` }));
  return {
    clubs: all,
    players: Array.from({ length: players }, (_, i) => {
      const at = new Set<string>();
      const spells = 2 + Math.floor(random() * 3);
      while (at.size < spells) at.add(all[Math.floor(random() * clubs)]!.ref);
      return { id: uuid(i + 1), name: `${word(i + 5)} ${word(i * 7 + 3)}son`, fame: Math.max(1, Math.round(100 * (1 - i / players) ** 1.4)), clubs: [...at] };
    }),
  };
}

export const listsOf = (u: { clubs: Club[]; players: Player[] }, minFame = 12): Clue[] =>
  u.clubs.map((c) => ({ ref: c.ref, family: 'club', label: text(c.name), players: new Set(u.players.filter((p) => p.fame >= minFame && p.clubs.includes(c.ref)).map((p) => p.id)) }));

export const RELEASE = '2026-01-01-invented';
export const VERSION = uuid(900_001);

/** Fills an isolated local database with the invented football. The connection must skip foreign keys (`session_replication_role`). */
export async function storeUniverse(sql: postgres.Sql, u: { clubs: Club[]; players: Player[] }, more: Clue[] = []): Promise<void> {
  await sql`DELETE FROM football_grid_criterion_players`;
  await sql`DELETE FROM football_grid_criterion_bindings`;
  await sql`DELETE FROM football_grid_criteria`;
  await sql`DELETE FROM football_grid_criterion_definitions`;
  await sql`DELETE FROM football_grid_judge_players`;
  await sql`DELETE FROM football_grid_judge_versions`;
  await sql`DELETE FROM football_grid_content_releases`;
  await sql`DELETE FROM football_grid_ruled_out`;
  await sql`DELETE FROM football_grid_ruled_out_clues`;
  await sql`DELETE FROM wordgame_players`;
  await sql`DELETE FROM wordgame_releases`;
  await sql`INSERT INTO wordgame_releases (id, fingerprint, matcher_version, players) VALUES (${RELEASE}, 'invented-fingerprint', 1, ${u.players.length})`;
  await sql`INSERT INTO wordgame_players ${sql(u.players.map((p) => ({ release_id: RELEASE, pid: p.id, name: p.name, game_name: p.name.toLowerCase(), fame: p.fame, aliases: [] as string[] })))}`;
  await sql`INSERT INTO football_grid_judge_versions (id, label, status, source, checksums, counts, ready_at, activated_at) VALUES (${VERSION}, 'invented', 'active', '{}', '{}', '{}', now(), now())`;
  await sql`INSERT INTO football_grid_judge_players ${sql(u.players.map((p) => ({ judge_version_id: VERSION, football_player_id: p.id, name_en: p.name, name_ka: `${p.name} ka`, name_ru: `${p.name} ru`, name_el: `${p.name} el` })))}`;
  await sql`INSERT INTO football_grid_content_releases (id, version, status, alias_version, resolver_policy_version, manifest_checksum, approved_by, approved_at, published_at) VALUES (${uuid(900_002)}, 1, 'published', 1, 1, ${'invented'.repeat(5)}, 'test', now(), now())`;
  const all = [...listsOf(u, 0), ...more];
  for (const [i, c] of all.entries()) {
    const definition = uuid(800_000 + i);
    await sql`INSERT INTO football_grid_criterion_definitions (id, definition_key, family, subtype, entity_ref, semantic_version, predicate) VALUES (${definition}, ${`def:${c.ref}`}, ${c.family}, 'invented', ${c.ref}, 1, 'invented')`;
    const l = c.label!;
    await sql`INSERT INTO football_grid_criteria ${sql([{ id: uuid(700_000 + i), release_id: uuid(900_002), criterion_key: c.ref, family: c.family, subtype: 'invented', difficulty: 'easy', familiarity_score: 50, ...Object.fromEntries(LANGS.map((x) => [`label_${x}`, l[x]])) }] as never[])}`;
    await sql`INSERT INTO football_grid_criterion_bindings (judge_version_id, criterion_id, definition_id, status, reason) VALUES (${VERSION}, ${uuid(700_000 + i)}, ${definition}, 'bound', 'invented')`;
    if (c.players.size) await sql`INSERT INTO football_grid_criterion_players ${sql([...c.players].map((id) => ({ judge_version_id: VERSION, definition_id: definition, football_player_id: id, proof_ref: 'invented' })))}`;
  }
}
