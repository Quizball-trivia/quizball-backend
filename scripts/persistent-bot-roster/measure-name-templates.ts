/**
 * How real players of each country build their nicknames, measured on prod (read-only). Nicknames are parsed in
 * memory and only aggregates are written:
 *
 *   - templates: which name-based shapes occur and how often (lucas10 · Juan Perez · nachito · jperez · diegooo · jt)
 *   - root usage: how many players use each first name / surname / short form from the country's name lists
 *   - affixes: endings and beginnings players put on a name (Pedro→Pedr+ito), kept only when ≥3 players of the
 *     language group use them, so nothing personal survives
 *
 * Nicknames no template explains (slang, footballers' names, keyboard mash) are counted but never reproduced.
 *
 * The result is written into locale-patterns.json (key nameTemplates), so the roster manifest's sha covers it.
 *
 * measure-locales.ts runs this as part of the full measurement; run it alone to refresh only the name templates:
 *
 *   ROSTER_MEASURE_DATABASE_URL=<prod, read-only> npx tsx scripts/persistent-bot-roster/measure-name-templates.ts
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { LOCALE_COUNTRIES, LOCALES } from './locales/index.js';
import type { CountryNameTemplates, LocalePatterns, NameTemplatePatterns, Weighted } from './locale-patterns.js';
import { dictionaryFor, explainNickname, type ExplainedName, type PartKind } from './name-templates.js';
import { openReadOnlyDb, type ReadOnlyDb } from './readonly-db.js';

export const LANGUAGE_GROUP: Record<string, string> = {
  AR: 'es', ES: 'es', CO: 'es', MX: 'es', CL: 'es', PE: 'es', UY: 'es', VE: 'es', EC: 'es',
  BR: 'pt', PT: 'pt', GB: 'en', US: 'en', TR: 'tr', IN: 'in', DE: 'de', FR: 'fr', IT: 'it',
};
/** An ending, beginning or template shape is kept only when at least this many players use it. */
const MIN_PLAYERS = 3;
/**
 * …and an ending or beginning only when players put it on at least this many different names: -ito on Pedro, Juan
 * and Diego is how a language makes nicknames; "lme" on three Guilhermes is a parsing accident.
 */
const MIN_ROOTS = 3;

/** Template key of one explained nickname: part codes joined by the separator, then the digit separator and #. */
export function templateKey(e: ExplainedName): string {
  const code = (p: PartKind) => {
    switch (p.kind) {
      case 'name': return p.cls;
      case 'suffixed': return `${p.cls}+`;
      case 'prefixed': return `+${p.cls}`;
      case 'stretched': return `${p.cls}~`;
      case 'joined': return `${p.firstCls}${p.secondCls}`;
      case 'initials': return 'I*';
      default: return '?';
    }
  };
  return e.parts.map(code).join(e.sep === ' ' ? ' ' : e.sep) + (e.digits ? `${e.digitSep}#` : '');
}

const toWeighted = (m: Map<string, number>, min = 1): Weighted[] =>
  [...m].filter(([, w]) => w >= min).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([value, weight]) => ({ value, weight }));

function bump(m: Map<string, number>, k: string, by = 1) {
  m.set(k, (m.get(k) ?? 0) + by);
}

type AffixTally = { users: Map<string, number>; roots: Map<string, Set<string>> };
const tally = (): AffixTally => ({ users: new Map(), roots: new Map() });

function see(t: AffixTally, key: string, root: string, newUser = true) {
  if (newUser) bump(t.users, key);
  if (!t.roots.has(key)) t.roots.set(key, new Set());
  t.roots.get(key)!.add(root);
}

/** Affixes ≥3 players put on ≥3 different names. */
function productive(t: AffixTally): Weighted[] {
  return toWeighted(t.users, MIN_PLAYERS).filter((w) => (t.roots.get(w.value)?.size ?? 0) >= MIN_ROOTS);
}

export function measureNames(rows: { c: string; n: string }[]): Omit<NameTemplatePatterns, 'generatedAt'> {
  const countries: Record<string, CountryNameTemplates> = {};
  const groupTally = new Map<string, { suffixes: AffixTally; prefixes: AffixTally; countries: Map<string, Set<string>> }>();
  for (const c of LOCALE_COUNTRIES) {
    const dict = dictionaryFor(LOCALES[c]!);
    const roots = [...new Set([...dict.first, ...dict.surname, ...dict.short])].sort();
    const names = rows.filter((r) => r.c === c).map((r) => r.n);
    const templates = new Map<string, number>();
    const rootUse = { F: new Map<string, number>(), S: new Map<string, number>(), D: new Map<string, number>() };
    const initials = new Map<string, number>();
    const stretch = new Map<string, number>();
    const own = { suffixes: tally(), prefixes: tally() };
    const group = LANGUAGE_GROUP[c]!;
    if (!groupTally.has(group)) groupTally.set(group, { suffixes: tally(), prefixes: tally(), countries: new Map() });
    const g = groupTally.get(group)!;
    const usedIn = (key: string) => {
      if (!g.countries.has(key)) g.countries.set(key, new Set());
      g.countries.get(key)!.add(c);
    };
    let explained = 0;
    for (const n of names) {
      const e = explainNickname(n, dict, roots);
      if (!e) continue;
      explained += 1;
      // One nickname is one player: an affix it repeats counts once toward the three-player threshold, but every name
      // it decorates still counts toward the three-name one.
      const once = new Set<string>();
      const seeOnce = (t: AffixTally, key: string, root: string, scope: string) => {
        const newUser = !once.has(`${scope}:${key}`);
        once.add(`${scope}:${key}`);
        see(t, key, root, newUser);
      };
      bump(templates, templateKey(e));
      for (const p of e.parts) {
        if (p.kind === 'name' || p.kind === 'suffixed' || p.kind === 'prefixed' || p.kind === 'stretched') bump(rootUse[p.cls], p.root);
        if (p.kind === 'joined') {
          if (p.firstCls !== 'I') bump(rootUse[p.firstCls], p.first);
          bump(rootUse[p.secondCls], p.second);
        }
        if (p.kind === 'suffixed') {
          const key = `${p.suffix}|${p.trunc}`;
          seeOnce(own.suffixes, key, p.root, 'own-s');
          seeOnce(g.suffixes, key, p.root, 'group-s');
          usedIn(`s:${key}`);
        }
        if (p.kind === 'prefixed') {
          seeOnce(own.prefixes, p.prefix, p.root, 'own-p');
          seeOnce(g.prefixes, p.prefix, p.root, 'group-p');
          usedIn(`p:${p.prefix}`);
        }
        if (p.kind === 'initials') bump(initials, String(p.length));
        if (p.kind === 'stretched') bump(stretch, String(p.extra));
      }
    }
    countries[c] = {
      sample: names.length,
      explained,
      templates: toWeighted(templates),
      roots: { F: toWeighted(rootUse.F), S: toWeighted(rootUse.S), D: toWeighted(rootUse.D) },
      initialsLength: toWeighted(initials),
      stretchExtra: toWeighted(stretch),
      suffixes: productive(own.suffixes),
      prefixes: productive(own.prefixes),
    };
  }
  const groups: NameTemplatePatterns['groups'] = {};
  for (const [name, g] of groupTally) {
    const shared = (kind: 's' | 'p') => (w: Weighted) => (g.countries.get(`${kind}:${w.value}`)?.size ?? 0) >= 2;
    groups[name] = { suffixes: productive(g.suffixes).filter(shared('s')), prefixes: productive(g.prefixes).filter(shared('p')) };
  }
  // A shape fewer than three players use anywhere says more about them than about how a country names itself.
  const shapeUsers = new Map<string, number>();
  for (const c of Object.values(countries)) for (const t of c.templates) bump(shapeUsers, t.value, t.weight);
  for (const c of Object.values(countries)) c.templates = c.templates.filter((t) => (shapeUsers.get(t.value) ?? 0) >= MIN_PLAYERS);
  return { languageGroup: LANGUAGE_GROUP, countries, groups };
}

/** Registered real players' current nicknames in the measured countries, one row per person. */
export function registeredNicknames(db: ReadOnlyDb): Promise<{ c: string; n: string }[]> {
  const list = LOCALE_COUNTRIES.map((c) => `'${c}'`).join(',');
  return db.query<{ c: string; n: string }[]>(`
    SELECT upper(u.country) AS c, u.nickname AS n FROM users u
     WHERE NOT u.is_ai AND NOT u.is_seed AND NOT u.is_guest AND u.nickname IS NOT NULL AND upper(u.country) IN (${list})`);
}

async function main() {
  const at = process.argv.indexOf('--out');
  const file = path.resolve(at > 0 ? process.argv[at + 1]! : 'scripts/persistent-bot-roster/locale-patterns.json');
  const locale = JSON.parse(readFileSync(file, 'utf8')) as LocalePatterns;
  const db = openReadOnlyDb({ statementTimeoutMs: 30_000 });
  const rows = await registeredNicknames(db);
  const patterns: NameTemplatePatterns = { generatedAt: new Date().toISOString(), ...measureNames(rows) };
  writeFileSync(file, `${JSON.stringify({ ...locale, nameTemplates: patterns }, null, 2)}\n`);
  const summary = LOCALE_COUNTRIES.map((c) => `${c} ${patterns.countries[c]!.explained}/${patterns.countries[c]!.sample}`).join(' · ');
  process.stdout.write(`Wrote nameTemplates into ${file}\n${summary}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((error) => {
    process.stderr.write(`measure-name-templates failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
