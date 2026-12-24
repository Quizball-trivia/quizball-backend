/**
 * Dry run of the localized roster: no database. Writes REPORT.md (counts, sample names per country, name shapes vs
 * real players, cities, clubs, languages, local hours), roster.csv and a manifest binding seed + inputs + roster digest.
 *
 *   npx tsx scripts/persistent-bot-roster/generate-locales.ts --seed <seed> --out-dir scripts/persistent-bot-roster/out-locales
 *
 * With the full measured exclusion set present (out-locales/exclusion.json, written by measure-locales.ts and never
 * committed), names are checked against it and locale-patterns.json's exclusion is narrowed to the names this roster
 * actually ran into. Without it, the recorded hits reproduce the same roster.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { isNicknameAllowed } from '../../src/modules/moderation/text-moderation.js';
import { isFamousName, toAscii } from './locale-name-generator.js';
import { exclusionDigest, hashName } from './exclusion.js';
import type { LocaleExclusion, LocalePatterns } from './locale-patterns.js';
import { DEFAULT_ANCHOR_DAY, generateLocaleRoster, localeRosterDigest, quotaOrder, type LocaleBot } from './locale-roster.js';
import { LOCALES, MAIN_TZ, QUOTAS } from './locales/index.js';
import { templateKey } from './measure-name-templates.js';
import { dictionaryFor, explainNickname } from './name-templates.js';
import type { RosterPatterns } from './patterns.js';

const SAMPLE_NAMES = 40;

function argVal(flag: string, fallback: string): string {
  const i = process.argv.indexOf(flag);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
}

const sha256 = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');

const share = (x: number) => `${Math.round(100 * x)}%`;

function realized(names: string[]) {
  const n = names.length;
  const count = (f: (s: string) => boolean) => names.filter(f).length;
  return {
    twoWord: count((s) => s.includes(' ')) / n,
    digit: count((s) => /\d/.test(s)) / n,
    allLower: count((s) => s === s.toLowerCase() && /\D/.test(s)) / n,
    allUpper: count((s) => s === s.toUpperCase() && /[A-Za-z]/.test(s)) / n,
    underscore: count((s) => s.includes('_')) / n,
    dot: count((s) => s.includes('.')) / n,
    accent: count((s) => toAscii(s) !== s) / n,
  };
}

const BUILT = ['name', 'name + surname', 'with an ending', 'stretched', 'initials'] as const;

/** Coarse kind of a template key, for the report: "Juan", "juanperez", "juanito", "juannn", "jp". */
function builtAs(key: string): (typeof BUILT)[number] {
  if (key.includes('I*')) return 'initials';
  if (key.includes('~')) return 'stretched';
  if (key.includes('+')) return 'with an ending';
  return (key.replace(/#$/, '').match(/[FSDI]/g) ?? []).length > 1 ? 'name + surname' : 'name';
}

function builtMix(weights: { key: string; weight: number }[]): string {
  const total = weights.reduce((n, w) => n + w.weight, 0) || 1;
  const by = new Map<string, number>();
  for (const w of weights) by.set(builtAs(w.key), (by.get(builtAs(w.key)) ?? 0) + w.weight);
  return BUILT.map((k) => share((by.get(k) ?? 0) / total)).join(' | ');
}

function top<T>(items: T[], key: (t: T) => string, k: number): string {
  const m = new Map<string, number>();
  for (const it of items) m.set(key(it), (m.get(key(it)) ?? 0) + 1);
  return [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, k)
    .map(([v, c]) => `${v} ${c}`).join(' · ');
}

/** Share of a country's bots whose window covers each hour of their own city's clock. */
function hourCoverage(bots: LocaleBot[]): number[] {
  const cover = new Array(24).fill(0);
  for (const b of bots) {
    for (let h = b.schedule.startHour; h < b.schedule.endHour; h++) cover[h % 24] += 1;
  }
  return cover.map((c) => c / bots.length);
}

const bar = (xs: number[]) => {
  const max = Math.max(...xs, 1e-9);
  return xs.map((x) => ' ▁▂▃▄▅▆▇█'[Math.round((x / max) * 8)]).join('');
};

function report(bots: LocaleBot[], locale: LocalePatterns, seed: number, digest: string, fullSetChecked: boolean): string {
  const lines: string[] = [];
  const flagged = bots.filter((b) => !isNicknameAllowed(b.nickname));
  const famous = bots.filter((b) => isFamousName(b.nickname));
  const keys = new Set(bots.map((b) => b.nickname.normalize('NFC').toLowerCase()));
  lines.push('# Localized bot roster — dry run', '');
  lines.push(`Seed ${seed} · ${bots.length} bots · roster sha256 \`${digest}\``);
  lines.push(`Measured: ${locale.measuredAgainst} at ${locale.generatedAt} · ${locale.exclusion.measuredCount} taken names excluded`, '');
  lines.push('## Checks', '');
  lines.push(`- Unique names (case-insensitive): ${keys.size === bots.length ? 'yes' : `NO (${bots.length - keys.size} duplicates)`}`);
  lines.push(`- None taken where measured (${locale.measuredAgainst}; users + nickname history): ${fullSetChecked
    ? `yes, every draw was checked against all ${locale.exclusion.measuredCount} measured names`
    : 'NOT CHECKED: the full measured set (out-locales/exclusion.json) is absent, so only the recorded run\'s hits applied'}`);
  lines.push(`- App nickname moderator: ${flagged.length === 0 ? 'all pass' : `${flagged.length} FLAGGED`}`);
  lines.push(`- Bare famous names / famous full names: ${famous.length === 0 ? 'none' : `${famous.length} FOUND`}`);
  const attempts = bots.map((b) => b.nameAttempts);
  lines.push(`- Name draws needed: median ${attempts.sort((a, b) => a - b)[Math.floor(attempts.length / 2)]}, max ${Math.max(...attempts)}`, '');

  lines.push('## New bots per country', '');
  lines.push('Proportional to real players\' match seats over 14 days (prod, bots and seeds excluded), at least 15 each.', '');
  lines.push('| Country | Bots | New / regular / veteran | Languages | Top cities |');
  lines.push('|---|---|---|---|---|');
  for (const [c, quota] of quotaOrder(QUOTAS).sort((a, b) => b[1] - a[1])) {
    const list = bots.filter((b) => b.country === c);
    const coh = ['new', 'regular', 'veteran'].map((k) => list.filter((b) => b.cohort === k).length).join(' / ');
    lines.push(`| ${c} | ${quota} | ${coh} | ${top(list, (b) => b.language, 3)} | ${top(list, (b) => b.homeCity, 4)} |`);
  }
  lines.push('');

  lines.push('## Per country', '');
  lines.push('Names are built the way the country\'s registered players build theirs: "Built as" reads both the real and the bot',
    'nicknames with the same parser. Real endings include one-letter ones (juann, lucasy), mostly typos, which bots do',
    'not copy; only endings at least three players put on three different names are used (-ito, -inho, -zin, -baba).', '');
  for (const [c] of quotaOrder(QUOTAS).sort((a, b) => b[1] - a[1])) {
    const list = bots.filter((b) => b.country === c);
    const m = locale.countries[c]!;
    const r = realized(list.map((b) => b.nickname));
    lines.push(`### ${c} — ${list.length} bots`, '');
    lines.push(`Names: ${list.slice(0, SAMPLE_NAMES).map((b) => `\`${b.nickname}\``).join(' · ')}`, '');
    lines.push(`| Name shape | two words | digits | lower case | UPPER | _ | . | accents |`);
    lines.push(`|---|---|---|---|---|---|---|---|`);
    lines.push(`| Real players (n=${m.name.sample}) | ${share(m.name.twoWord)} | ${share(m.name.digit)} | ${share(m.name.allLower)} | ${share(m.name.allUpper)} | ${share(m.name.underscore)} | ${share(m.name.dot)} | ${share(m.name.accent)} |`);
    lines.push(`| These bots | ${share(r.twoWord)} | ${share(r.digit)} | ${share(r.allLower)} | ${share(r.allUpper)} | ${share(r.underscore)} | ${share(r.dot)} | ${share(r.accent)} |`, '');
    const t = locale.nameTemplates.countries[c]!;
    const dict = dictionaryFor(LOCALES[c]!);
    const roots = [...new Set([...dict.first, ...dict.surname, ...dict.short])].sort();
    const botKeys = list.map((b) => explainNickname(b.nickname, dict, roots)).filter((e) => e !== null).map(templateKey);
    lines.push(`| Built as | ${BUILT.join(' | ')} |`);
    lines.push(`|---|${BUILT.map(() => '---').join('|')}|`);
    lines.push(`| Real players (${t.explained} of ${t.sample} read as names) | ${builtMix(t.templates.map((w) => ({ key: w.value, weight: w.weight })))} |`);
    lines.push(`| These bots | ${builtMix(botKeys.map((key) => ({ key, weight: 1 })))} |`, '');
    lines.push(`Clubs: ${top(list, (b) => b.favoriteClub ?? '(none)', 6)}`, '');
    lines.push(`Time zones: ${top(list, (b) => b.tz, 4)}`, '');
    // Players play in their own evening: the measured profile is applied on each bot's city clock, so the two rows
    // agree on local hours; they differ by up to the country's zone spread in absolute time.
    lines.push(`Local hours 0→23, real players' match starts (${MAIN_TZ[c]}) \`${bar(m.localHourShare)}\` · bots' play windows (own city) \`${bar(hourCoverage(list))}\``, '');
  }
  return `${lines.join('\n')}\n`;
}

function csv(bots: LocaleBot[]): string {
  const head = 'index,country,nickname,language,cohort,joined_at,city,tz,club,start_hour,end_hour,daily_cap,skill_band';
  const q = (s: string | number | null) => `"${String(s ?? '').replace(/"/g, '""')}"`;
  return `${[head, ...bots.map((b) => [b.index, b.country, b.nickname, b.language, b.cohort, b.joinedAt, b.homeCity, b.tz,
    b.favoriteClub, b.schedule.startHour, b.schedule.endHour, b.dailyCap, b.skillBand].map(q).join(','))].join('\n')}\n`;
}

function main() {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const seed = Number(argVal('--seed', ''));
  if (!Number.isSafeInteger(seed) || seed <= 0) throw new Error('--seed <positive integer> is required');
  const outDir = path.resolve(process.cwd(), argVal('--out-dir', path.join(dir, 'out-locales')));
  const baseRaw = readFileSync(argVal('--patterns', path.join(dir, 'patterns.json')));
  const localePath = argVal('--locale-patterns', path.join(dir, 'locale-patterns.json'));
  const exclusionPath = argVal('--exclusion', path.join(dir, 'out-locales', 'exclusion.json'));
  const base = JSON.parse(baseRaw.toString()) as RosterPatterns;
  let localeRaw = readFileSync(localePath);
  let locale = JSON.parse(localeRaw.toString()) as LocalePatterns;

  let recorded: string | null = null;
  if (existsSync(exclusionPath)) {
    const full = JSON.parse(readFileSync(exclusionPath, 'utf8')) as RosterPatterns['exclusion'];
    if (exclusionDigest(full.hashes) !== full.sha256 || full.sha256 !== locale.exclusion.measuredSha256) {
      throw new Error(`${exclusionPath} is not the set locale-patterns.json was measured with. Refusing.`);
    }
    const all = new Set(full.hashes);
    const hexLength = full.hashes[0]?.length ?? 64;
    const hits = new Set<string>();
    const isTaken = (name: string) => {
      const h = hashName(full.salt, name).slice(0, hexLength);
      if (!all.has(h)) return false;
      hits.add(h);
      return true;
    };
    recorded = localeRosterDigest(generateLocaleRoster({ seed, base, locale, isTaken }));
    const hashes = [...hits].sort();
    const exclusion: LocaleExclusion = {
      count: hashes.length, algorithm: full.algorithm, salt: full.salt, sha256: exclusionDigest(hashes), hashes,
      measuredCount: full.count, measuredSha256: full.sha256,
    };
    writeFileSync(localePath, `${JSON.stringify({ ...locale, exclusion }, null, 2)}\n`);
    localeRaw = readFileSync(localePath);
    locale = JSON.parse(localeRaw.toString()) as LocalePatterns;
  }

  const bots = generateLocaleRoster({ seed, base, locale });
  const digest = localeRosterDigest(bots);
  if (recorded && recorded !== digest) throw new Error('The recorded exclusion hits do not reproduce the roster. Refusing.');
  const reportText = report(bots, locale, seed, digest, recorded !== null);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(path.join(outDir, 'REPORT.md'), reportText);
  writeFileSync(path.join(outDir, 'roster.csv'), csv(bots));
  writeFileSync(path.join(outDir, 'roster.manifest.json'), `${JSON.stringify({
    kind: 'locale-roster',
    seed,
    anchorDay: DEFAULT_ANCHOR_DAY,
    count: bots.length,
    quotas: QUOTAS,
    patternsSha256: sha256(baseRaw),
    localePatternsSha256: sha256(localeRaw),
    exclusionSha256: locale.exclusion.measuredSha256,
    rosterSha256: digest,
    reportSha256: sha256(reportText),
  }, null, 2)}\n`);
  process.stdout.write(`${bots.length} bots → ${outDir} (report sha256 ${sha256(reportText)})\n`);
}

main();
