/** Offline review of a sealed version. Exported memberships are candidates, never a completeness assertion. */
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import postgres from 'postgres';
import { z } from 'zod';

const certificate = z.object({
  version: z.string().uuid(),
  scope: z.enum(['list', 'career']),
  subject: z.string().uuid(),
  family: z.enum(['club', 'country', 'manager', 'league', 'teammate', 'trophy_award', 'wildcard']),
  members: z.array(z.string().uuid()).min(1),
  source: z.string().trim().min(3).max(500),
  reviewer: z.string().trim().min(1).max(120),
  expiresAt: z.string().datetime(),
  coverage: z.literal('all-years'),
}).strict();

export async function certify(sql: postgres.Sql, raw: unknown, apply = false) {
  const c = certificate.parse(raw);
  return sql.begin(async transaction => {
    const tx = transaction as unknown as postgres.Sql;
    const [v] = await tx`SELECT id FROM football_grid_judge_versions
      WHERE id = ${c.version} AND status IN ('ready','active') FOR SHARE`;
    if (!v) throw Error('Requires a ready or active version');
    // Compare independent evidence with the entire immutable set in both directions.
    const rows = await tx<{ id: string }[]>`
      SELECT CASE WHEN ${c.scope} = 'list' THEN cp.football_player_id ELSE cp.definition_id END AS id
      FROM football_grid_criterion_players cp JOIN football_grid_criterion_definitions d ON d.id=cp.definition_id
      WHERE cp.judge_version_id=${c.version} AND d.family=${c.family}
        AND ${c.scope === 'list' ? tx`cp.definition_id=${c.subject}` : tx`cp.football_player_id=${c.subject}`}`;
    const members = new Set(c.members);
    if (members.size !== c.members.length || rows.length !== members.size || rows.some(r => !members.has(r.id))) {
      throw Error('Membership mismatch. Reconcile the facts before certifying.');
    }
    if (Date.parse(c.expiresAt) <= Date.now() || Date.parse(c.expiresAt) > Date.now() + 31 * 86400000) {
      throw Error('Coverage must expire within 31 days');
    }
    if (apply) {
      await tx`DELETE FROM football_grid_coverage WHERE judge_version_id=${c.version} AND scope=${c.scope}
        AND subject_id=${c.subject} AND family=${c.family}`;
      await tx`INSERT INTO football_grid_coverage
        (judge_version_id,scope,subject_id,family,source_ref,reviewer,member_count,expires_at)
        VALUES (${c.version},${c.scope},${c.subject},${c.family},${c.source},${c.reviewer},${members.size},${c.expiresAt})`;
    }
    return members.size;
  });
}

// Browsing groups only. Unmapped countries and incomplete country lists never prove a negative.
const regions: Record<string, string[]> = {
  UEFA: ['belgium','croatia','georgia','serbia','t-rkiye','turkey','at','be','ch','de','dk','es','fr',
    'gb-eng','gb-sct','gb-wls','gr','hr','ie','it','nl','no','pl','pt','rs','se','tr','ua'],
  CONMEBOL: ['chile','colombia','uruguay','ar','br','co','uy'],
  CONCACAF: ['united-states','mx','us'],
  CAF: ['cote-d-ivoire','morocco','nigeria','ci','cm','dz','gh','ma','ml','ng','sn'],
  AFC: ['jp'],
};

export async function catalog(sql: postgres.Sql) {
  const rows = await sql<{ version: string; family: string; definition: string; key: string; label: string; player: string; name: string }[]>`
    SELECT cp.judge_version_id AS version,d.family,d.id AS definition,d.definition_key AS key,
           coalesce(labels.label,d.entity_ref) AS label, cp.football_player_id AS player,jp.name_en AS name
      FROM football_grid_judge_versions v JOIN football_grid_criterion_players cp ON cp.judge_version_id=v.id
      JOIN football_grid_criterion_definitions d ON d.id=cp.definition_id
      JOIN football_grid_judge_players jp ON jp.judge_version_id=v.id AND jp.football_player_id=cp.football_player_id
      LEFT JOIN (
        SELECT b.judge_version_id,b.definition_id,min(c.label_en) AS label
          FROM football_grid_criterion_bindings b JOIN football_grid_criteria c ON c.id=b.criterion_id
          JOIN football_grid_judge_versions active ON active.id=b.judge_version_id AND active.status='active'
         WHERE b.status='bound' GROUP BY b.judge_version_id,b.definition_id
      ) labels ON labels.judge_version_id=v.id AND labels.definition_id=d.id
     WHERE v.status='active' ORDER BY d.definition_key,jp.name_en,cp.football_player_id`;
  if (!rows.length) throw Error('No active memberships');
  const lists: Record<string, {key:string; label:string; family:string; players:string[]}> = {};
  const players: Record<string, {name:string; definitions:string[]}> = {};
  for (const r of rows) {
    (lists[r.definition] ??= { key:r.key, label:r.label, family:r.family, players:[] }).players.push(r.player);
    (players[r.player] ??= { name:r.name, definitions:[] }).definitions.push(r.definition);
  }
  const groups = Object.entries(regions).map(([region, keys]) => {
    const countries = Object.values(lists).filter(l => l.family === 'country' &&
      keys.includes(l.key.split('|')[2]?.replace(/^country[:-]/, '')));
    return { region, players: [...new Set(countries.flatMap(c => c.players))].sort((a, b) =>
      players[a].name.localeCompare(players[b].name)) };
  });
  return { version: rows[0].version, lists, players, groups };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [action, file, flag, ...rest] = process.argv.slice(2);
  if (!process.env.DATABASE_URL || !file || rest.length || !['export','check'].includes(action)
      || (flag !== undefined && (action !== 'check' || flag !== '--apply'))) {
    throw Error('Set DATABASE_URL and use export <file> or check <independent-evidence.json> [--apply]');
  }
  const sql = postgres(process.env.DATABASE_URL, { max: 1, prepare:false });
  try {
    if (action === 'export') writeFileSync(file, JSON.stringify(await catalog(sql)), { flag:'wx', mode:0o600 });
    else console.log({ members:await certify(sql, JSON.parse(readFileSync(file,'utf8')), flag === '--apply'), applied:!!flag });
  } finally { await sql.end(); }
}
