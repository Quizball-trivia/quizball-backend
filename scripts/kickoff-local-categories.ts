/**
 * Prepares new Kick Off categories from a private file: names in every language, icon, home country, what they are
 * about, how often each country is offered them, and their place in classic.kick_off.next, so the agents write for
 * them. They stay inactive for the other games.
 *
 *   npx tsx scripts/kickoff-local-categories.ts --target local|staging|production --file <private.json>     says what would change
 *   npx tsx scripts/kickoff-local-categories.ts … --write --journal <new file.json>                         does it
 *   npx tsx scripts/kickoff-local-categories.ts --target … --undo <journal.json> [--write]                  puts it back
 *
 * The picture is set only once its file is in storage: load again when it is. Without one the daily check does not open
 * the category; and no draft offers it before it has ZONE_PICKABLE_MIN questions and ZONE_PICKABLE_STATS_MIN number questions.
 */
import 'dotenv/config';
import { closeSync, fsyncSync, openSync, readFileSync, writeSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import postgres from 'postgres';
import { z } from 'zod';
import { MIX_LEVELS, OTHER_MARKET } from '../src/modules/markets/market-mix.logic.js';
import { resolvePistasSeedTarget as resolveSeedTarget, SEED_TARGETS, type PistasSeedTarget as SeedTarget } from '../src/modules/pistas/pistas.seed.js';
import { ZONE_PICKABLE_MIN, ZONE_PICKABLE_STATS_MIN } from '../src/modules/room/games/zone-match/zone-match.categories.js';
import { ROOM_LOCALES } from '../src/modules/room/room.types.js';

type Sql = postgres.Sql;
const NEXT = 'classic.kick_off.next';
const text = z.string().trim().min(1);
const level = z.enum(MIX_LEVELS);
const fileSchema = z.array(z.object({
  slug: z.string().regex(/^[a-z0-9-]{3,80}$/),
  market: z.string().regex(/^[a-z]{2,8}$/),
  icon: text,
  /** File name of the picture in the categories folder of storage. */
  art: z.string().regex(/^[a-z0-9-]+\.webp$/),
  name: z.object(Object.fromEntries(ROOM_LOCALES.map((l) => [l, text.max(60)]))).strict(),
  direction: text.max(1000),
  /** Per country, `home` and `elsewhere` for its own and all others. */
  mix: z.object({ home: level, elsewhere: level }).catchall(level),
}).strict()).min(1).max(20);
type Wanted = z.infer<typeof fileSchema>[number];

interface Fields { name: Record<string, string>; icon: string | null; image_url: string | null; market: string | null }
interface Change { id: string; slug: string; created: boolean; before: Fields | null; after: Fields; direction: string | null; mix: Array<{ market: string; before: string | null; after: string | null }>; next: boolean }
interface Journal { target: string; at: string; changes: Change[] }

function argsOf(argv: string[]) {
  const args = { write: false, target: undefined as SeedTarget | undefined, file: '', journal: '', undo: '' };
  for (let i = 0; i < argv.length; i++) {
    const [name, value] = [argv[i], argv[i + 1]];
    if (name === '--write') { args.write = true; continue; }
    if (!value || value.startsWith('--')) throw new Error(`${name} needs a value`);
    if (name === '--target' && SEED_TARGETS.includes(value as SeedTarget)) args.target = value as SeedTarget;
    else if (name === '--file') args.file = value;
    else if (name === '--journal') args.journal = value;
    else if (name === '--undo') args.undo = value;
    else throw new Error(`Unknown argument ${name} ${value}`);
    i++;
  }
  if (!args.file === !args.undo) throw new Error('either --file or --undo is needed');
  if (args.file && args.write && !args.journal) throw new Error('--journal <new file.json> is needed');
  return args;
}

function save(path: string, content: unknown): void {
  const file = openSync(path, 'wx', 0o600);
  writeSync(file, JSON.stringify(content, null, 1));
  fsyncSync(file);
  closeSync(file);
}

const fieldsOf = async (tx: Sql, slug: string) =>
  (await tx<Array<Fields & { id: string; is_active: boolean }>>`SELECT id::text AS id, name, icon, image_url, market, is_active FROM categories WHERE slug = ${slug} FOR UPDATE`)[0];
const levelOf = async (tx: Sql, id: string, market: string) =>
  (await tx<Array<{ level: string }>>`SELECT level FROM market_mix WHERE game = 'zone_match' AND scope = 'category' AND key = ${id} AND market = ${market}`)[0]?.level ?? null;
async function setLevel(tx: Sql, id: string, market: string, to: string | null): Promise<void> {
  await tx`DELETE FROM market_mix WHERE game = 'zone_match' AND scope = 'category' AND key = ${id} AND market = ${market}`;
  if (to) await tx`INSERT INTO market_mix (market, game, scope, key, level, set_by) VALUES (${market}, 'zone_match', 'category', ${id}, ${to}, 'local categories')`;
}
async function nextList(tx: Sql): Promise<string[]> {
  const [row] = await tx<Array<{ value: unknown }>>`SELECT value FROM harness.policies WHERE key = ${NEXT} FOR UPDATE`;
  return Array.isArray(row?.value) ? (row.value as string[]) : [];
}
const setNext = (tx: Sql, slugs: string[]) => tx`
  INSERT INTO harness.policies (key, value, note) VALUES (${NEXT}, ${tx.json(slugs)}, 'Categories being prepared for Kick Off')
  ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = now()`;

async function load(tx: Sql, wanted: Wanted[], pictures: Map<string, string>): Promise<Change[]> {
  const markets = [...(await tx<Array<{ code: string }>>`SELECT code FROM markets`).map((m) => m.code), OTHER_MARKET];
  const next = await nextList(tx);
  const changes: Change[] = [];
  for (const w of wanted) {
    const unknown = [w.market, ...Object.keys(w.mix)].filter((m) => m !== 'home' && m !== 'elsewhere' && !markets.includes(m));
    if (unknown.length) throw new Error(`${w.slug}: no country ${unknown.join(', ')}`);
    const old = await fieldsOf(tx, w.slug);
    if (old?.is_active) throw new Error(`${w.slug} is in use by other games already: nothing was changed`);
    const before = old ? { name: old.name, icon: old.icon, image_url: old.image_url, market: old.market } : null;
    const after: Fields = { name: w.name, icon: w.icon, image_url: pictures.get(w.art) ?? before?.image_url ?? null, market: w.market };
    const id = old?.id ?? (await tx<Array<{ id: string }>>`
      INSERT INTO categories (slug, name, icon, image_url, market, is_active) VALUES (${w.slug}, ${tx.json(after.name)}, ${after.icon}, ${after.image_url}, ${after.market}, false) RETURNING id::text AS id`)[0]!.id;
    if (old && !isDeepStrictEqual(before, after))
      await tx`UPDATE categories SET name = ${tx.json(after.name)}, icon = ${after.icon}, image_url = ${after.image_url}, market = ${after.market} WHERE id = ${id}::uuid`;
    // What somebody on the team wrote there stays.
    const [told] = await tx`INSERT INTO harness.steering (category_id, direction, updated_by) VALUES (${id}::uuid, ${w.direction}, 'local categories') ON CONFLICT DO NOTHING RETURNING category_id`;
    const mix: Change['mix'] = [];
    for (const market of markets) {
      const said = w.mix[market] ?? (market === w.market ? w.mix.home : w.mix.elsewhere);
      const [was, to] = [await levelOf(tx, id, market), said === 'normal' ? null : said];
      if (was === to) continue;
      await setLevel(tx, id, market, to);
      mix.push({ market, before: was, after: to });
    }
    changes.push({ id, slug: w.slug, created: !old, before, after, direction: told ? w.direction : null, mix, next: !next.includes(w.slug) });
  }
  const added = changes.filter((c) => c.next).map((c) => c.slug);
  if (added.length) await setNext(tx, [...next, ...added]);
  return changes;
}

/** Puts back what still is as this script left it, and says what somebody changed since. */
async function back(tx: Sql, changes: Change[]): Promise<string[]> {
  const kept: string[] = [];
  const next = await nextList(tx);
  const drop = new Set(changes.filter((c) => c.next).map((c) => c.slug));
  if (next.some((s) => drop.has(s))) await setNext(tx, next.filter((s) => !drop.has(s)));
  for (const c of changes) {
    for (const m of c.mix) {
      if (await levelOf(tx, c.id, m.market) === m.after) await setLevel(tx, c.id, m.market, m.before);
      else kept.push(`${c.slug}: how often ${m.market} sees it`);
    }
    if (c.direction) await tx`DELETE FROM harness.steering WHERE category_id = ${c.id}::uuid AND direction = ${c.direction} AND updated_by = 'local categories'`;
    const now = await fieldsOf(tx, c.slug);
    if (!now) continue;
    if (now.is_active || !isDeepStrictEqual({ name: now.name, icon: now.icon, image_url: now.image_url, market: now.market }, c.after)) { kept.push(`${c.slug}: the category`); continue; }
    if (c.before) {
      await tx`UPDATE categories SET name = ${tx.json(c.before.name)}, icon = ${c.before.icon}, image_url = ${c.before.image_url}, market = ${c.before.market} WHERE id = ${c.id}::uuid`;
      continue;
    }
    const [{ used }] = await tx<Array<{ used: boolean }>>`
      SELECT EXISTS (SELECT 1 FROM questions WHERE category_id = ${c.id}::uuid) OR EXISTS (SELECT 1 FROM harness.items WHERE category_id = ${c.id}::uuid)
          OR EXISTS (SELECT 1 FROM harness.briefs WHERE category_id = ${c.id}::uuid) AS used`;
    if (used) kept.push(`${c.slug}: the new category has questions or orders, so it stays (inactive)`);
    else await tx`DELETE FROM categories WHERE id = ${c.id}::uuid`;
  }
  return kept;
}

class DryRun extends Error {}

async function main(): Promise<void> {
  const args = argsOf(process.argv.slice(2));
  const target = resolveSeedTarget(process.env.DATABASE_URL, args.target);
  const sql = postgres(process.env.DATABASE_URL!, { max: 1, prepare: false, connect_timeout: 15, onnotice: () => undefined, ssl: target.kind === 'local' ? false : 'require' });
  const say = (line: string) => console.log(`[local categories] ${line}`);
  /** A dry run does the same work and rolls it back. */
  const run = async (work: (tx: Sql) => Promise<void>) => {
    await sql.begin(async (t) => {
      const tx = t as unknown as Sql;
      await tx`SET LOCAL statement_timeout = '15s'`;
      await tx`SET LOCAL lock_timeout = '5s'`;
      await work(tx);
      if (!args.write) throw new DryRun();
    }).catch((error: unknown) => { if (!(error instanceof DryRun)) throw error; });
  };
  say(`database: ${target.label}`);
  try {
    if (args.undo) {
      const journal = JSON.parse(readFileSync(args.undo, 'utf8')) as Journal;
      if (journal.target !== target.kind) throw new Error(`this journal is of ${journal.target}`);
      await run(async (tx) => { for (const line of await back(tx, journal.changes)) say(`left as it is — ${line}`); });
      say(args.write ? 'put back' : 'dry run: would be put back; add --write');
      return;
    }
    const wanted = fileSchema.parse(JSON.parse(readFileSync(args.file, 'utf8')));
    if (new Set(wanted.map((w) => w.slug)).size !== wanted.length) throw new Error('a category is in the file twice');
    // The live categories' pictures say where storage is.
    const [folder] = await sql<Array<{ url: string }>>`SELECT regexp_replace(image_url, '[^/]+$', '') AS url FROM categories WHERE is_active AND image_url LIKE 'https://%/categories/quizball-v1/%' LIMIT 1`;
    const pictures = new Map<string, string>();
    for (const { art } of folder ? wanted : []) if ((await fetch(folder!.url + art, { method: 'HEAD', signal: AbortSignal.timeout(10_000) })).ok) pictures.set(art, folder!.url + art);
    await run(async (tx) => {
      const changes = await load(tx, wanted, pictures);
      for (const c of changes) {
        say(`${c.slug}: ${c.created ? 'new' : 'there already, inactive'}; ${Object.keys(c.before?.name ?? {}).length} → ${Object.keys(c.after.name).length} languages; picture ${c.after.image_url ? 'yes' : 'NOT IN STORAGE YET'}; ${c.mix.length} countries set; ${c.next ? 'goes on' : 'already on'} the list the agents write for`);
      }
      // Before the commit: a journal of something that did not happen does no harm, the reverse would.
      if (args.write) save(args.journal, { target: target.kind, at: new Date().toISOString(), changes } satisfies Journal);
    });
    say(`players see one from ${ZONE_PICKABLE_MIN} questions and ${ZONE_PICKABLE_STATS_MIN} number questions on`);
    say(args.write ? `done; undo: --undo ${args.journal}` : 'dry run: nothing was changed; add --write --journal <new file.json>');
  } finally {
    await sql.end({ timeout: 5 });
  }
}

main().catch((error: unknown) => {
  console.error(`[local categories] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
