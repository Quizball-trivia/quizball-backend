// The tool behind scripts/tenable-<locale>-aliases.ts: one language's spellings of Football Tenable's clubs and national teams, on
// STAGING (or an isolated local database). Nothing is written without --write. A language is one thin script with its prompt.
//   translate [--effort=xhigh] [--batch=120]   → scripts/.snapshots/tenable-aliases-<locale>.json
//   write [--write]                            → one immutable set (prints its version)
//   pin --version=<set> [--write]              → pins every played (kind, release) whose lists all stay playable with the
//                                                spellings; then RESTART
// Only spellings that differ from the entity's own names beyond accents and case are kept.

import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import postgres, { type Sql } from 'postgres';
import { judgeTenableRelease } from './tenable-release-judge.js';
import { tenableListSchema, type TenableList } from '../src/modules/tenable/tenable.content.js';
import { type EntityKind, type TenableEntity } from '../src/modules/tenable/tenable.identify.js';
import { aliasPinsOf } from '../src/modules/tenable/tenable.aliases.js';
import { normalizeName } from '../src/modules/footballers/footballers.text.js';
import { POOLER_SAFE, requireStagingTarget } from './staging-target.js';

export interface TenableAliasRules {
  locale: 'de' | 'fr' | 'es' | 'it' | 'id' | 'ar';
  /** The language's name in an error message. */
  language: string;
  /** What the model is told, up to the JSON of items. */
  prompt: string;
}

export async function runTenableAliases(rules: TenableAliasRules): Promise<void> {
  const MODEL = 'gpt-6-luna';
  const OUT = path.resolve(`scripts/.snapshots/tenable-aliases-${rules.locale}.json`);
  const KINDS = ['club', 'nation'] as const;
  const [mode] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  const opt = (name: string, def: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? def;
  const EFFORT = opt('effort', 'xhigh');
  const BATCH = Number(opt('batch', '120'));
  const write = process.argv.includes('--write');
  const dbUrl = readFileSync(opt('env-file', '.env'), 'utf8').match(/^DATABASE_URL\s*=\s*"?([^"\n]+)"?/m)?.[1] ?? '';
  requireStagingTarget(dbUrl, { allowLocal: true });
  const sql = postgres(dbUrl, { ...POOLER_SAFE, ssl: /127\.0\.0\.1|localhost/.test(dbUrl) ? false : 'require', max: 1, connect_timeout: 20, idle_timeout: 30, onnotice: () => undefined });

  type Snapshot = Record<string, { kind: (typeof KINDS)[number]; name: string; aliases: string[] }>;
  const readOut = (): Snapshot => (existsSync(OUT) ? JSON.parse(readFileSync(OUT, 'utf8')) as Snapshot : {});

  /** Every list in use (days and room pool), parsed. */
  async function allLists(db: Sql): Promise<TenableList[]> {
    const raw = await db<Array<{ list: unknown }>>`SELECT list FROM tenable_days UNION ALL SELECT payload FROM room_pool WHERE game = 'tenable'`;
    return [...new Map(raw.flatMap((r) => { const p = tenableListSchema.safeParse(r.list); return p.success ? [[p.data.id, p.data] as const] : []; })).values()];
  }

  async function entitiesOf(db: Sql, kind: EntityKind, release: string): Promise<TenableEntity[]> {
    return db<TenableEntity[]>`SELECT eid, name, known, fame, aliases, qualifier FROM tenable_entities WHERE release_id = ${release} AND kind = ${kind}`;
  }

  function ask(items: Array<{ i: number; kind: string; name: string; known: string; aliases: readonly string[] }>): Promise<Map<number, string[]>> {
    const dir = mkdtempSync(path.join(tmpdir(), `tenable-aliases-${rules.locale}-`));
    const out = path.join(dir, 'out.json'), schemaFile = path.join(dir, 'schema.json');
    writeFileSync(schemaFile, JSON.stringify({ type: 'object', additionalProperties: false, required: ['t'], properties: { t: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['i', 'spellings'], properties: { i: { type: 'integer' }, spellings: { type: 'array', items: { type: 'string' } } } } } } }));
    const prompt = `${rules.prompt}\n${JSON.stringify(items)}`;
    return new Promise((resolve, reject) => {
      const child = execFile(path.join(homedir(), '.local/bin/codex'), ['exec', '-m', MODEL, '-c', `model_reasoning_effort="${EFFORT}"`, '--skip-git-repo-check', '--ephemeral', '-C', dir, '--output-schema', schemaFile, '-o', out, prompt], { timeout: 20 * 60_000, maxBuffer: 64 << 20 }, (error, _o, stderr) => {
        if (error || !existsSync(out)) return reject(new Error(`codex: ${String(stderr).trim().split('\n').slice(-2).join(' ').slice(0, 300)}`));
        const parsed = JSON.parse(readFileSync(out, 'utf8')) as { t: Array<{ i: number; spellings: string[] }> };
        resolve(new Map(parsed.t.map((x) => [x.i, x.spellings])));
      });
      child.stdin?.end();
    });
  }

  /** Spellings that add something: not empty, not too long, not the entity's own name up to accents/case. */
  const novel = (e: Pick<TenableEntity, 'name' | 'known' | 'aliases'>, spellings: readonly string[]): string[] => {
    const own = new Set([e.name, e.known, ...e.aliases].map(normalizeName));
    return [...new Set(spellings.map((s) => s.trim()).filter((s) => s.length >= 2 && s.length <= 60 && !own.has(normalizeName(s))))].slice(0, 3);
  };

  async function translate(): Promise<void> {
    const lists = await allLists(sql);
    const releases = new Map<string, Set<string>>(KINDS.map((k) => [k, new Set(lists.filter((l) => l.kind === k).map((l) => l.release))]));
    const entities = new Map<string, TenableEntity & { kind: (typeof KINDS)[number] }>();
    for (const kind of KINDS) for (const release of releases.get(kind)!) for (const e of await entitiesOf(sql, kind, release)) if (!entities.has(e.eid)) entities.set(e.eid, { ...e, kind });
    const done = readOut();
    const todo = [...entities.values()].filter((e) => !done[e.eid]);
    console.log(`${entities.size} clubs and nations in played releases, ${entities.size - todo.length} done, ${todo.length} to ask`);
    let limited = 0;
    for (let i = 0; i < todo.length; i += BATCH) {
      const batch = todo.slice(i, i + BATCH);
      try {
        const got = await ask(batch.map((e, j) => ({ i: j, kind: e.kind, name: e.name, known: e.known, aliases: e.aliases })));
        const snap = readOut();
        batch.forEach((e, j) => { snap[e.eid] = { kind: e.kind, name: e.name, aliases: novel(e, got.get(j) ?? []) }; });
        mkdirSync(path.dirname(OUT), { recursive: true });
        writeFileSync(OUT, JSON.stringify(snap, null, 1));
        console.log(`batch ${i / BATCH + 1}: ${batch.length}`);
      } catch (e) {
        if (/\b429\b|Too Many Requests/.test((e as Error).message) && (limited += 1) <= 40) { await new Promise((r) => setTimeout(r, 90_000)); i -= BATCH; continue; }
        console.error(`batch failed: ${(e as Error).message}`);
      }
    }
    const snap = readOut();
    const withAny = Object.values(snap).filter((v) => v.aliases.length > 0);
    console.log(`done: ${Object.keys(snap).length} asked; ${withAny.filter((v) => v.kind === 'nation').length} nations and ${withAny.filter((v) => v.kind === 'club').length} clubs get spellings`);
  }

  async function writeSet(): Promise<void> {
    const rows = Object.entries(readOut()).filter(([, v]) => v.aliases.length > 0).map(([eid, v]) => ({ kind: v.kind, eid, aliases: v.aliases }))
      .sort((a, b) => (a.kind + a.eid).localeCompare(b.kind + b.eid));
    if (rows.length === 0) throw new Error(`No spellings in ${OUT}: run "translate" first`);
    const fingerprint = createHash('sha256').update(JSON.stringify(rows)).digest('hex');
    const version = `${rules.locale}-${new Date().toISOString().slice(0, 10)}-${fingerprint.slice(0, 8)}`;
    console.log(`set ${version}: ${rows.length} entities, ${rows.reduce((n, r) => n + r.aliases.length, 0)} spellings`);
    if (!write) { console.log('Dry run: nothing written (add --write).'); return; }
    await sql.begin(async (transaction) => {
      const tx = transaction as unknown as typeof sql;
      const [exists] = await tx`SELECT 1 FROM tenable_alias_sets WHERE version = ${version}`;
      if (exists) { console.log('Already written.'); return; }
      await tx`INSERT INTO tenable_alias_sets (version, locale, fingerprint, entities) VALUES (${version}, ${rules.locale}, ${fingerprint}, ${rows.length})`;
      // One statement per row: postgres.js sends text[] reliably this way (a few hundred rows).
      for (const r of rows) await tx`INSERT INTO tenable_aliases (version, kind, eid, aliases) VALUES (${version}, ${r.kind}, ${r.eid}, ${r.aliases})`;
    });
    console.log(`Written. Next: pin --version=${version}`);
  }

  async function pin(): Promise<void> {
    const version = opt('version', '');
    if (!version) throw new Error('--version=<set> is required');
    const [header] = await sql<Array<{ locale: string }>>`SELECT locale FROM tenable_alias_sets WHERE version = ${version}`;
    if (header && header.locale !== rules.locale) throw new Error(`Set ${version} is a ${header.locale} set, not a ${rules.language} one`);
    const set = await sql<Array<{ kind: string; eid: string; aliases: string[] }>>`SELECT kind, eid, aliases FROM tenable_aliases WHERE version = ${version}`;
    if (set.length === 0) throw new Error(`Set ${version} is empty or missing`);
    const lists = await allLists(sql);
    const ready: Array<{ kind: string; release: string; pins: string[] }> = [];
    for (const kind of KINDS) {
      for (const release of new Set(lists.filter((l) => l.kind === kind).map((l) => l.release))) {
        const [pinned] = await sql`SELECT 1 FROM tenable_alias_releases WHERE kind = ${kind} AND release_id = ${release} AND locale = ${rules.locale}`;
        if (pinned) { console.log(`${kind}/${release}: already pinned`); continue; }
        const own = await entitiesOf(sql, kind, release);
        // Judge the directory the server will build: the release's own names, every set already pinned to it, and this one.
        const pins = await aliasPinsOf(sql, kind, release);
        const pinnedSets = pins.length ? await sql<Array<{ kind: string; eid: string; aliases: string[] }>>`
          SELECT kind, eid, aliases FROM tenable_aliases WHERE version = ANY(${pins})` : [];
        const problems = judgeTenableRelease(kind, release, own, lists.filter((l) => l.kind === kind && l.release === release), pinnedSets, set).problems;
        if (problems.length) {
          console.log(`${kind}/${release}: NOT pinned\n  ${problems.slice(0, 20).join('\n  ')}`);
          continue;
        }
        ready.push({ kind, release, pins });
        console.log(`${kind}/${release}: every list still playable, every spelling unambiguous`);
      }
    }
    if (!write) { console.log(`Dry run: ${ready.length} pins would be written (add --write).`); return; }
    await sql.begin(async (transaction) => {
      const tx = transaction as unknown as typeof sql;
      await tx`SET LOCAL lock_timeout = '5s'`;
      // No other pin may land between the check above and these rows: block pin writes, then confirm nothing moved.
      await tx`LOCK TABLE tenable_alias_releases IN SHARE ROW EXCLUSIVE MODE`;
      for (const r of ready) {
        const now = await aliasPinsOf(tx as unknown as Sql, r.kind as EntityKind, r.release);
        if (now.join() !== r.pins.join()) throw new Error(`${r.kind}/${r.release}: pins changed during the check (${r.pins.join() || 'none'} → ${now.join()}); run pin again`);
        await tx`INSERT INTO tenable_alias_releases (kind, release_id, locale, version) VALUES (${r.kind}, ${r.release}, ${rules.locale}, ${version})`;
      }
    });
    console.log(`Pinned ${ready.length}. Restart the backend so every replica loads them.`);
  }

  const run = mode === 'translate' ? translate : mode === 'write' ? writeSet : mode === 'pin' ? pin : null;
  if (!run) { console.error(`usage: tenable-${rules.locale}-aliases.ts translate|write|pin [--write]`); process.exit(1); }
  await run().catch((e) => { console.error(e); process.exit(1); }).finally(() => sql.end());
}
