/**
 * Whether a Kick Off pool snapshot (kickoff-pool-snapshot.sql's CSV) can deal matches with the backend it is kept
 * for: deals many matches from the file itself with that backend's own schemas and sampling, a fresh player's draw
 * (nothing seen yet), and fails if any deal fails.
 *   before-release: the backend before this release (number questions tagged numeric, dealt to any category;
 *     four-option questions without a source).
 *   at-rollback: this release's backend (each category's own stat questions).
 * Also counts live rows the one-live-copy trigger would refuse together (same wording), which kickoff-pool-restore.sql
 * cannot put back while that trigger is installed.
 *
 *   npx tsx scripts/release/kickoff-pool-verify.ts <before-release|at-rollback> <snapshot.csv> [deals]
 */
import { createHash, randomInt } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { zoneMatchPackSchema, zoneMcqPoolItemSchema, zoneNumericItemSchema, zoneStatPoolItemSchema } from '../../src/modules/room/games/zone-match/zone-match.engine.js';
import { ZONE_MCQS_WANTED, ZONE_PICKED_WANTED, ZONE_STATS_PER_CATEGORY, ZONE_STATS_WANTED } from '../../src/modules/room/games/zone-match/zone-match.room.js';
import { MATCH_CATEGORIES, MATCH_PER_CATEGORY } from '../../src/modules/room/games/zone-match/zone-match.categories.js';

/** This release's numbers (zone-match.room.ts, zone-match.categories.ts). */
const CATEGORIES = MATCH_CATEGORIES;
const PER_CATEGORY = MATCH_PER_CATEGORY;
const SPARES = 4;
const PICKED_WANTED = ZONE_PICKED_WANTED;
const STATS_WANTED = ZONE_STATS_WANTED;
const STATS_PER_CATEGORY = ZONE_STATS_PER_CATEGORY;
/** The backend before this release, as deployed (frozen: it does not change with this code). */
const OLD = { categories: 12, perCategory: 10, mcqsWanted: { easy: 150, medium: 150, hard: 150 }, numericsWanted: { easy: 10, medium: 12, hard: 8 }, numericsMin: 10 };
const MCQS_WANTED = ZONE_MCQS_WANTED;
/** Before this release a four-option question had no `source` (its schema was strict). */
const oldMcqSchema = zoneMcqPoolItemSchema.omit({ source: true });

export interface PoolRow { item_id: string; difficulty: string; payload: unknown; tags: string[]; enabled: boolean }
type Wanted = Record<string, number>;
type Pick = (wanted: Wanted, tag: string, categories?: string[]) => PoolRow[];

/** RFC 4180 CSV as psql's \copy … CSV HEADER writes it. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; } else if (ch === '"') quoted = false; else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (ch !== '\r') field += ch;
  }
  if (quoted) throw new Error('The CSV ends inside a quoted field');
  if (field !== '' || row.length > 0) { row.push(field); rows.push(row); }
  return rows;
}

/** A Postgres text[] literal of plain tags ({mcq} or {stat,"aud:all"}). */
function parseTags(literal: string): string[] {
  if (!/^\{.*\}$/.test(literal)) throw new Error(`Not a tags array: ${literal.slice(0, 40)}`);
  const inner = literal.slice(1, -1);
  return inner === '' ? [] : inner.split(',').map((t) => t.replace(/^"(.*)"$/, '$1'));
}

export function readSnapshot(text: string): PoolRow[] {
  const [header, ...body] = parseCsv(text);
  const want = ['item_id', 'difficulty', 'fingerprint', 'payload', 'tags', 'enabled'];
  if (!header || header.join(',') !== want.join(',')) throw new Error(`Unexpected columns: ${header?.join(',')}`);
  return body.map((cells, n) => {
    if (cells.length !== want.length) throw new Error(`Row ${n + 2} has ${cells.length} fields`);
    const [item_id, difficulty, , payload, tags, enabled] = cells as [string, string, string, string, string, string];
    if (enabled !== 't' && enabled !== 'f') throw new Error(`Row ${n + 2}: enabled is ${enabled}`);
    return { item_id, difficulty, payload: JSON.parse(payload) as unknown, tags: parseTags(tags), enabled: enabled === 't' };
  });
}

const shuffled = <T>(xs: readonly T[]): T[] => {
  const out = [...xs];
  for (let i = out.length - 1; i > 0; i--) {
    const j = randomInt(0, i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
};
/** The category id as SQL reads it (payload->'category'->>'id'): text of whatever is there, null when absent. */
const categoryOf = (row: PoolRow) => {
  const c = (row.payload as { category?: { id?: unknown } } | null)?.category?.id;
  return c === undefined || c === null ? null : typeof c === 'string' ? c : JSON.stringify(c);
};

/** roomRepo.pickPool for players who have seen nothing: per difficulty (and per category when given), n at random. */
function picker(rows: PoolRow[]): Pick {
  const live = rows.filter((r) => r.enabled);
  return (wanted, tag, categories) => {
    const groups = new Map<string, PoolRow[]>();
    for (const r of live) {
      if (!(r.difficulty in wanted) || !r.tags.includes(tag)) continue;
      const c = categoryOf(r);
      if (categories && (c === null || !categories.includes(c))) continue;
      const key = `${r.difficulty}|${categories ? c : ''}`;
      groups.set(key, [...(groups.get(key) ?? []), r]);
    }
    return [...groups].flatMap(([key, group]) => shuffled(group).slice(0, wanted[key.split('|')[0]!]));
  };
}

type Mcq = { id: string; categoryId: string; prompt: Record<string, string>; options: Array<Record<string, string>>; correctIndex: number };
type Category = { id: string; name: Record<string, string>; imageUrl: string | null; icon: string | null };

/** The dealer's collector: each row checked on its own, grouped by its category. */
function collect(rows: PoolRow[], schema: typeof oldMcqSchema | typeof zoneMcqPoolItemSchema) {
  const byCategory = new Map<string, { category: Category; mcqs: Mcq[] }>();
  for (const row of rows) {
    const parsed = schema.safeParse({ ...((row.payload as Record<string, unknown>) ?? {}), id: row.item_id });
    if (!parsed.success) continue;
    const { category, ...q } = parsed.data as { category: Category } & Mcq;
    const bucket = byCategory.get(category.id) ?? { category, mcqs: [] };
    if (bucket.mcqs.some((m) => m.id === q.id)) continue;
    bucket.mcqs.push({ id: q.id, categoryId: category.id, prompt: q.prompt, options: q.options, correctIndex: q.correctIndex });
    byCategory.set(category.id, bucket);
  }
  return byCategory;
}

const packOk = (categories: Category[], mcqs: Mcq[], numerics: unknown[]) => zoneMatchPackSchema.safeParse({
  seed: 1, categories, mcqs, fallback: shuffled(mcqs.map((q) => q.id)).slice(0, 24), numerics,
  rules: { counters: false, downsides: false, attackerWinsTies: false, energy: false, hiddenLoadouts: false, bicycle: 'comeback' },
}).success;

/** The backend before this release: twelve categories from one global sample, then any ten valid numeric questions. */
function dealBefore(pick: Pick): boolean {
  const byCategory = collect(pick(OLD.mcqsWanted, 'mcq'), oldMcqSchema);
  const dealt = shuffled([...byCategory.values()].filter((b) => b.mcqs.length >= OLD.perCategory)).slice(0, OLD.categories);
  if (dealt.length < OLD.categories) return false;
  const numerics = pick(OLD.numericsWanted, 'numeric').flatMap((row) => {
    const parsed = zoneNumericItemSchema.safeParse({ ...((row.payload as Record<string, unknown>) ?? {}), id: row.item_id });
    return parsed.success ? [{ ...parsed.data, step: parsed.data.step ?? 10 ** -parsed.data.precision }] : [];
  });
  if (numerics.length < OLD.numericsMin) return false;
  return packOk(dealt.map((b) => b.category), dealt.flatMap((b) => shuffled(b.mcqs).slice(0, OLD.perCategory)), numerics);
}

const isObject = (v: unknown) => v !== null && typeof v === 'object' && !Array.isArray(v);
/** What Postgres' ->> gives for a JSON value: its text (a number or true too), null for null or absent. */
const pgText = (v: unknown): string | null => (v === undefined || v === null ? null : typeof v === 'string' ? v : JSON.stringify(v));

/** The catalog's dealable categories (zone-match.categories.ts load): its own loose row counts, not the schemas. */
function dealableIds(rows: PoolRow[]): string[] {
  const mcqs = new Map<string, number>();
  const stats = new Map<string, number>();
  for (const r of rows) {
    if (!r.enabled) continue;
    const p = r.payload as Record<string, unknown> | null;
    const c = categoryOf(r);
    if (!p || c === null) continue;
    const prompt = p.prompt as Record<string, unknown> | undefined;
    const en = isObject(prompt) ? pgText(prompt!.en) : null;
    if (r.tags.includes('mcq')) {
      const options = p.options;
      const fine = Array.isArray(options) && options.length === 4 && options.every(isObject) && isObject(prompt)
        && isObject((p.category as Record<string, unknown>).name)
        && /^[0-3]$/.test(pgText(p.correctIndex) ?? '') && Boolean(en);
      if (fine) mcqs.set(c, (mcqs.get(c) ?? 0) + 1);
    }
    if (r.tags.includes('stat') && typeof p.value === 'number' && en) stats.set(c, (stats.get(c) ?? 0) + 1);
  }
  return [...mcqs].filter(([id, n]) => n >= PER_CATEGORY && (stats.get(id) ?? 0) >= STATS_PER_CATEGORY).map(([id]) => id);
}

/** This release's backend, its random deal (the draft falls back to it): each category with its own stat questions. */
function dealNow(pick: Pick, dealable: string[]): boolean {
  const candidates = shuffled(dealable).slice(0, CATEGORIES + SPARES);
  const byCategory = collect(candidates.length >= CATEGORIES ? pick(PICKED_WANTED, 'mcq', candidates) : pick(MCQS_WANTED, 'mcq'), zoneMcqPoolItemSchema);
  const full = [...byCategory.values()].filter((b) => b.mcqs.length >= PER_CATEGORY);
  if (full.length < CATEGORIES) return false;
  const stats = new Map<string, unknown[]>();
  for (const row of pick(STATS_WANTED, 'stat', full.map((b) => b.category.id))) {
    const parsed = zoneStatPoolItemSchema.safeParse({ ...((row.payload as Record<string, unknown>) ?? {}), id: row.item_id });
    if (!parsed.success) continue;
    const { category, kind: _kind, source: _source, ...q } = parsed.data;
    stats.set(category.id, [...(stats.get(category.id) ?? []), { ...q, categoryId: category.id, step: q.step ?? 10 ** -q.precision }]);
  }
  const dealt = shuffled(full.filter((b) => (stats.get(b.category.id)?.length ?? 0) >= STATS_PER_CATEGORY)).slice(0, CATEGORIES);
  if (dealt.length < CATEGORIES) return false;
  return packOk(dealt.map((b) => b.category), dealt.flatMap((b) => shuffled(b.mcqs).slice(0, PER_CATEGORY)),
    dealt.flatMap((b) => stats.get(b.category.id)!.slice(0, STATS_PER_CATEGORY)));
}

/** zone_prompt_key's normalising, near enough to warn: lower case, spaces collapsed, punctuation dropped. */
const wordingKey = (en: unknown) => (typeof en === 'string' ? en.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim() : '');

export function verify(purpose: 'before-release' | 'at-rollback', rows: PoolRow[], deals: number) {
  const pick = picker(rows);
  const dealable = dealableIds(rows);
  let dealt = 0;
  for (let n = 0; n < deals; n++) if (purpose === 'before-release' ? dealBefore(pick) : dealNow(pick, dealable)) dealt += 1;
  const groups = new Map<string, number>();
  for (const r of rows) {
    if (!r.enabled) continue;
    const key = wordingKey((r.payload as { prompt?: { en?: unknown } } | null)?.prompt?.en);
    if (key) groups.set(key, (groups.get(key) ?? 0) + 1);
  }
  const sameWording = [...groups.values()].filter((n) => n > 1).length;
  // Live rows that backend reads but would throw away: the catalog can still count them (it checks less than the
  // schemas), so a deal may meet a category it cannot fill. A copy to go back to has none.
  const schemas: Record<string, { safeParse: (v: unknown) => { success: boolean } }> = purpose === 'before-release'
    ? { mcq: oldMcqSchema, numeric: zoneNumericItemSchema } : { mcq: zoneMcqPoolItemSchema, stat: zoneStatPoolItemSchema };
  const broken = rows.filter((r) => r.enabled && r.tags.some((t) => t in schemas)
    && !r.tags.filter((t) => t in schemas).every((t) => schemas[t]!.safeParse({ ...((r.payload as Record<string, unknown>) ?? {}), id: r.item_id }).success)).length;
  return { dealt, deals, sameWording, broken };
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const [purpose, file, many] = process.argv.slice(2);
  if ((purpose !== 'before-release' && purpose !== 'at-rollback') || !file) {
    console.error('Usage: kickoff-pool-verify.ts <before-release|at-rollback> <snapshot.csv> [deals]');
    process.exit(2);
  }
  const deals = Number(many ?? 200);
  const rows = readSnapshot(readFileSync(file, 'utf8'));
  // Restoring with -v leave_held_off=<checksum>: deal from what will really be live. The rows a show or a Weekend League
  // holds now (the backend's own test, on DATABASE_URL) must be exactly the agreed set; they are dealt as switched off.
  const agreed = process.env.KICKOFF_LEAVE_HELD_OFF ?? 'no';
  if (agreed !== 'no') {
    const { sql } = await import('../../src/db/index.js');
    const { heldElsewhere } = await import('../../src/modules/room/content-checks.js');
    const held = [...(await heldElsewhere(sql, rows.filter((r) => r.enabled).map((r) => ({ item_id: r.item_id, prompt: (r.payload as { prompt?: unknown } | null)?.prompt ?? null }))))].sort();
    await sql.end();
    const sum = createHash('md5').update(held.join(',')).digest('hex');
    if (held.length === 0 || sum !== agreed) {
      console.error(`The held rows are not the agreed set: now ${held.length} (${held.join(', ') || 'none'}), checksum ${sum}; agree again`);
      process.exit(1);
    }
    for (const r of rows) if (held.includes(r.item_id)) r.enabled = false;
    console.error(`${held.length} held rows dealt as switched off (checksum ${sum}).`);
  }
  const { dealt, sameWording, broken } = verify(purpose, rows, deals);
  console.error(`Kick Off snapshot (${purpose}): ${dealt} of ${deals} deals made with that backend; ${broken} live rows it cannot read; ${sameWording} wordings live on more than one row.`);
  if (sameWording > 0) console.error('Restoring it needs the one-live-copy trigger off first (docs/KICKOFF-CONTENT-RELEASE.md, restore).');
  process.exit(dealt === deals && broken === 0 ? 0 : 1);
}
