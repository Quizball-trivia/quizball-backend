import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';

// ── SQL Lexer & Top-Level Statement Parser ──────────────────────────────────

export interface SqlToken {
  kind: 'word' | 'string' | 'number' | 'punct';
  value: string;
}

/**
 * Strips SQL `--` line comments and nested PostgreSQL block comments while keeping single-quoted and dollar-quoted
 * string literals intact. Replaced with spaces (preserving newlines) so tokens never fuse.
 */
export function stripSqlComments(sql: string): string {
  let out = '';
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i]!;
    const next = sql[i + 1];
    if (ch === "'") {
      out += ch;
      i += 1;
      while (i < n) {
        const c = sql[i]!;
        out += c;
        i += 1;
        if (c === "'") {
          if (sql[i] === "'") { out += "'"; i += 1; } else break;
        }
      }
      continue;
    }
    if (ch === '$') {
      const m = /^\$[A-Za-z0-9_]*\$/.exec(sql.slice(i));
      if (m) {
        const tag = m[0];
        const end = sql.indexOf(tag, i + tag.length);
        if (end === -1) { out += sql.slice(i); break; }
        out += sql.slice(i, end + tag.length);
        i = end + tag.length;
        continue;
      }
    }
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < n && sql[i] !== '\n') i += 1;
      out += ' ';
      continue;
    }
    if (ch === '/' && next === '*') {
      let depth = 1;
      i += 2;
      out += ' ';
      while (i < n && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') { depth += 1; i += 2; }
        else if (sql[i] === '*' && sql[i + 1] === '/') { depth -= 1; i += 2; }
        else { if (sql[i] === '\n') out += '\n'; i += 1; }
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Tokenizes PostgreSQL SQL. Comments are discarded; single-quoted ('...') and dollar-quoted ($tag$...$tag$)
 * strings are emitted as single 'string' tokens so executable SQL inside strings is NEVER treated as SQL code.
 */
export function tokenizeSql(sql: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i]!;
    const next = sql[i + 1];
    if (/\s/.test(ch)) { i += 1; continue; }
    // Line comment
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < n && sql[i] !== '\n') i += 1;
      continue;
    }
    // Nested block comment
    if (ch === '/' && next === '*') {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') { depth += 1; i += 2; }
        else if (sql[i] === '*' && sql[i + 1] === '/') { depth -= 1; i += 2; }
        else i += 1;
      }
      continue;
    }
    // Single-quoted string (including E'...' prefix)
    if (ch === "'" || ((ch === 'E' || ch === 'e') && next === "'")) {
      const escaped = ch !== "'";
      i += escaped ? 2 : 1;
      let val = '';
      while (i < n) {
        const c = sql[i]!;
        if (escaped && c === '\\' && i + 1 < n) { val += sql[i + 1]!; i += 2; continue; }
        if (c === "'") {
          if (sql[i + 1] === "'") { val += "'"; i += 2; continue; }
          i += 1;
          break;
        }
        val += c;
        i += 1;
      }
      tokens.push({ kind: 'string', value: val });
      continue;
    }
    // Dollar-quoted string ($tag$...$tag$)
    if (ch === '$') {
      const m = /^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/.exec(sql.slice(i));
      if (m) {
        const tag = m[0];
        const start = i + tag.length;
        const end = sql.indexOf(tag, start);
        if (end === -1) {
          tokens.push({ kind: 'string', value: sql.slice(start) });
          break;
        }
        tokens.push({ kind: 'string', value: sql.slice(start, end) });
        i = end + tag.length;
        continue;
      }
    }
    // Double-quoted identifier
    if (ch === '"') {
      i += 1;
      let val = '';
      while (i < n) {
        const c = sql[i]!;
        if (c === '"') {
          if (sql[i + 1] === '"') { val += '"'; i += 2; continue; }
          i += 1;
          break;
        }
        val += c;
        i += 1;
      }
      tokens.push({ kind: 'word', value: val });
      continue;
    }
    // Number
    if (/[0-9]/.test(ch)) {
      let end = i + 1;
      while (end < n && /[0-9.]/.test(sql[end]!)) end += 1;
      tokens.push({ kind: 'number', value: sql.slice(i, end) });
      i = end;
      continue;
    }
    // Identifier / keyword
    if (/[A-Za-z_]/.test(ch)) {
      let end = i + 1;
      while (end < n && /[A-Za-z0-9_$]/.test(sql[end]!)) end += 1;
      tokens.push({ kind: 'word', value: sql.slice(i, end) });
      i = end;
      continue;
    }
    // Two-char punctuation (::)
    if (ch === ':' && next === ':') {
      tokens.push({ kind: 'punct', value: '::' });
      i += 2;
      continue;
    }
    tokens.push({ kind: 'punct', value: ch });
    i += 1;
  }
  return tokens;
}

/** Splits tokenized SQL into top-level statements separated by semicolons at parenthesis depth 0. */
function splitStatements(tokens: readonly SqlToken[]): SqlToken[][] {
  const stmts: SqlToken[][] = [];
  let cur: SqlToken[] = [];
  let depth = 0;
  for (const t of tokens) {
    if (t.kind === 'punct' && t.value === '(') depth += 1;
    else if (t.kind === 'punct' && t.value === ')') depth = Math.max(0, depth - 1);
    if (t.kind === 'punct' && t.value === ';' && depth === 0) {
      if (cur.length) stmts.push(cur);
      cur = [];
    } else {
      cur.push(t);
    }
  }
  if (cur.length) stmts.push(cur);
  return stmts;
}

export interface DailyGameRegistration {
  key: string | null;
  name: string | null;
  ahead: number | null;
  starts: string | null;
  valid: boolean;
  reason?: string;
}

const isWord = (t: SqlToken | undefined, w: string) => t?.kind === 'word' && t.value.toLowerCase() === w;
const isPunct = (t: SqlToken | undefined, p: string) => t?.kind === 'punct' && t.value === p;

function parseCallArgs(tokens: readonly SqlToken[]): SqlToken[][] | null {
  const args: SqlToken[][] = [];
  let cur: SqlToken[] = [];
  let depth = 0;
  for (const t of tokens) {
    if (isPunct(t, '(')) depth += 1;
    else if (isPunct(t, ')')) depth -= 1;
    if (depth < 0) return null;
    if (isPunct(t, ',') && depth === 0) {
      args.push(cur);
      cur = [];
    } else {
      cur.push(t);
    }
  }
  if (depth !== 0) return null;
  if (cur.length || args.length) args.push(cur);
  return args;
}

/** Strips optional trailing PostgreSQL type cast (`::date`, `::integer`, `::text`) from an argument token list. */
function stripTypeCast(arg: readonly SqlToken[]): readonly SqlToken[] {
  if (arg.length >= 3 && arg[1]!.kind === 'punct' && arg[1]!.value === '::' && arg.slice(2).every((t) => t.kind === 'word')) {
    return [arg[0]!];
  }
  return arg;
}

/**
 * Finds all real top-level `SELECT harness.add_daily_game(...)` statements across migration SQL files.
 * Statements inside comments, single-quoted strings, dollar-quoted strings, CREATE FUNCTION, or DO blocks are ignored.
 */
export function findDailyGameRegistrations(migrations: readonly string[]): DailyGameRegistration[] {
  const out: DailyGameRegistration[] = [];
  for (const raw of migrations) {
    for (const stmt of splitStatements(tokenizeSql(raw))) {
      // Must be a top-level SELECT harness.add_daily_game(...) statement (nothing wrapping it, no trailing clauses).
      if (!isWord(stmt[0], 'select')) continue;
      if (!isWord(stmt[1], 'harness') || !isPunct(stmt[2], '.') || !isWord(stmt[3], 'add_daily_game') || !isPunct(stmt[4], '(')) continue;
      if (!isPunct(stmt.at(-1), ')')) continue;
      const inner = stmt.slice(5, -1);
      const args = parseCallArgs(inner);
      if (!args || args.length < 1 || args.length > 4) {
        out.push({ key: null, name: null, ahead: null, starts: null, valid: false, reason: `expected 4 explicit arguments (key, name, ahead, starts), got ${args?.length ?? 'malformed'}` });
        continue;
      }
      const stripped = args.map(stripTypeCast);
      const aKey = stripped[0];
      const key = aKey!.length === 1 && aKey![0]!.kind === 'string' ? aKey![0]!.value : null;
      if (stripped.length !== 4) {
        out.push({
          key,
          name: stripped[1]?.length === 1 && stripped[1]![0]!.kind === 'string' ? stripped[1]![0]!.value : null,
          ahead: stripped[2]?.length === 1 && stripped[2]![0]!.kind === 'number' && /^\d+$/.test(stripped[2]![0]!.value) ? Number(stripped[2]![0]!.value) : null,
          starts: null,
          valid: false,
          reason: `expected 4 explicit arguments (key, name, ahead, starts), got ${stripped.length} (default arguments are not allowed)`,
        });
        continue;
      }
      const [, aName, aAhead, aStarts] = stripped;
      const name = aName!.length === 1 && aName![0]!.kind === 'string' ? aName![0]!.value : null;
      const ahead = aAhead!.length === 1 && aAhead![0]!.kind === 'number' && /^\d+$/.test(aAhead![0]!.value) ? Number(aAhead![0]!.value) : null;
      const starts = aStarts!.length === 1 && aStarts![0]!.kind === 'string' ? aStarts![0]!.value : null;
      const valid = key !== null && name !== null && ahead !== null && starts !== null;
      out.push({ key, name, ahead, starts, valid, ...(valid ? {} : { reason: 'arguments must be literal (key, name, ahead, starts)' }) });
    }
  }
  return out;
}

/**
 * Counts real top-level `SELECT harness.add_daily_game(...)` registrations by `key`, rejects 0 or duplicates
 * (even when duplicates have different `name`, `ahead`, or `starts`), and validates every argument against the declaration.
 */
export function checkDailyGameRegistration(
  migrations: readonly string[],
  expected: { key: string; name: string; ahead: number; starts: string },
): string | null {
  const all = findDailyGameRegistrations(migrations);
  const forKey = all.filter((r) => r.key === expected.key);
  const hint = `SELECT harness.add_daily_game('${expected.key}', '${expected.name}', ${expected.ahead}, '${expected.starts}');`;
  if (forKey.length === 0) {
    return `its tables are missing (found 0 top-level registrations for '${expected.key}'). Write one migration with: ${hint}`;
  }
  if (forKey.length > 1) {
    return `its tables are registered more than once (found ${forKey.length} top-level registrations for '${expected.key}'). Keep exactly one.`;
  }
  const reg = forKey[0]!;
  if (!reg.valid) return `its migration registration for '${expected.key}' has invalid arguments (${reg.reason}).`;
  const mismatches: string[] = [];
  if (reg.name !== expected.name) mismatches.push(`name is '${reg.name}', expected '${expected.name}'`);
  if (reg.ahead !== expected.ahead) mismatches.push(`ahead is ${reg.ahead}, expected ${expected.ahead}`);
  if (reg.starts !== expected.starts) mismatches.push(`starts is '${reg.starts}', expected '${expected.starts}'`);
  if (mismatches.length) {
    return `its migration registration for '${expected.key}' does not match new-games.ts (${mismatches.join('; ')}).`;
  }
  return null;
}

/** Parses top-level `CREATE TABLE [IF NOT EXISTS] [schema.]table` names (including inside top-level `DO $$...$$` blocks, never inside SELECT strings). */
function topLevelCreatedTables(raw: string): Array<{ schema: string | null; table: string }> {
  const out: Array<{ schema: string | null; table: string }> = [];
  const scanStatements = (stmts: readonly SqlToken[][], allowDo: boolean) => {
    for (const stmt of stmts) {
      if (allowDo && isWord(stmt[0], 'do')) {
        const body = stmt.find((t) => t.kind === 'string');
        if (body) scanStatements(splitStatements(tokenizeSql(body.value)), false);
        continue;
      }
      // Inside a DO block, `CREATE TABLE` may follow `BEGIN` / `THEN` / `ELSE`.
      for (let i = 0; i < stmt.length; i += 1) {
        if (allowDo && i > 0) break;
        if (!isWord(stmt[i], 'create')) continue;
        let idx = i + 1;
        if (isWord(stmt[idx], 'temp') || isWord(stmt[idx], 'temporary') || isWord(stmt[idx], 'unlogged')) idx += 1;
        if (!isWord(stmt[idx], 'table')) continue;
        idx += 1;
        if (isWord(stmt[idx], 'if') && isWord(stmt[idx + 1], 'not') && isWord(stmt[idx + 2], 'exists')) idx += 3;
        const first = stmt[idx];
        if (first?.kind !== 'word') continue;
        if (isPunct(stmt[idx + 1], '.') && stmt[idx + 2]?.kind === 'word') {
          out.push({ schema: first.value.toLowerCase(), table: stmt[idx + 2]!.value.toLowerCase() });
        } else {
          out.push({ schema: null, table: first.value.toLowerCase() });
        }
      }
    }
  };
  scanStatements(splitStatements(tokenizeSql(raw)), true);
  return out;
}

/** Whether any migration contains a real top-level CREATE TABLE for `table` in public (or unqualified). */
export function hasExecutableTable(migrations: readonly string[], table: string): boolean {
  const target = table.toLowerCase();
  return migrations.some((raw) => topLevelCreatedTables(raw).some((t) => (!t.schema || t.schema === 'public') && t.table === target));
}

/** Extracts executable public *_days / *_runs tables and top-level add_daily_game registrations from migration SQL strings. */
export function executableMigrationTables(migrations: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of migrations) {
    for (const { schema, table } of topLevelCreatedTables(raw)) {
      if ((!schema || schema === 'public') && /^[a-z0-9_]+_(?:days|runs)$/.test(table)) out.push(table);
    }
    // Dynamic partition template in draft_runs_%1$s inside a function is not top-level, so also preserve explicit `public.<name>_runs_%1$s` format tables.
    for (const m of stripSqlComments(raw).matchAll(/\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:(\w+)\.)?([a-z0-9_]+_(?:days|runs)_%1\$s)\b/gi)) {
      if (!m[1] || m[1].toLowerCase() === 'public') out.push(m[2]!.replace('%1$s', '*'));
    }
    for (const reg of findDailyGameRegistrations([raw])) {
      if (reg.key && /^[a-z0-9-]+$/.test(reg.key)) {
        out.push(`${reg.key.replaceAll('-', '_')}_days`, `${reg.key.replaceAll('-', '_')}_runs`);
      }
    }
  }
  return out;
}

// ── TypeScript Comment Stripper for place(...) ──────────────────────────────

const defaultRead = (file: string): string | null => (existsSync(file) ? readFileSync(file, 'utf8') : null);

/** Strips TypeScript comments while keeping code and string literals intact. */
export function stripTsComments(source: string): string {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, source);
  let out = '';
  let lastEnd = 0;
  while (scanner.scan() !== ts.SyntaxKind.EndOfFileToken) {
    const token = scanner.getToken();
    const start = scanner.getTokenPos();
    const end = scanner.getTextPos();
    if (token === ts.SyntaxKind.SingleLineCommentTrivia || token === ts.SyntaxKind.MultiLineCommentTrivia) {
      out += source.slice(lastEnd, start) + ' ';
      lastEnd = end;
    }
  }
  return out + source.slice(lastEnd);
}

/** Whether `text` stands in non-comment code of `file`. */
export function hasCodeText(file: string, text: string, read: (f: string) => string | null = defaultRead): boolean {
  if (!text) return false;
  const source = read(file);
  return source !== null && stripTsComments(source).includes(text);
}

const KEYWORDS = new Set(['async', 'await', 'catch', 'const', 'else', 'export', 'for', 'function', 'if', 'import', 'let', 'new', 'return', 'switch', 'typeof', 'var', 'while']);
/** Whether the file declares or takes in something called `name`: a function, a method, a constant or a type. A call or a property is not enough. */
export function namesThere(file: string, name: string, read: (f: string) => string | null = defaultRead): boolean {
  const source = read(file);
  if (source === null || KEYWORDS.has(name)) return false;
  return [
    `\\b(?:function|const|let|class|interface|type)\\s+${name}\\b`,
    `^\\s*(?:(?:public|private|protected|static|async)\\s+)*${name}\\s*(?:<[^>]*>)?\\([^\\n]*\\{\\s*$`,
    `\\bimport\\s+(?:type\\s+)?\\{[^}]*\\b${name}\\b[^}]*\\}`,
  ].some((form) => new RegExp(form, 'm').test(stripTsComments(source)));
}

// ── Live Vitest Runner for Facts Tests ──────────────────────────────────────

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export interface FactsTestRef {
  file: string;
  title: string;
}

export interface FactsRunResult {
  ok: boolean;
  failures: Map<string, string>;
}

interface VitestJsonReport {
  success: boolean;
  testResults: Array<{
    name: string;
    status: string;
    assertionResults: Array<{
      title: string;
      fullName: string;
      status: 'passed' | 'failed' | 'skipped' | 'pending' | 'todo';
      failureMessages?: string[];
    }>;
  }>;
}

function parseVitestJson(raw: string): VitestJsonReport | null {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(raw.slice(start, end + 1)) as VitestJsonReport;
  } catch {
    return null;
  }
}

/**
 * Actually executes each referenced facts test in Vitest with `require-assertions.setup.ts` (`expect.hasAssertions()`).
 * Settles `it.skip`, `it(..., { skip: true })`, `describe.skip`, `if (false) it(...)`, empty tests, and bare `expect(1)`
 * with no matcher in one stroke — none of them can pass.
 */
export function runFactsTests(
  refs: readonly FactsTestRef[],
  extraEnv: Readonly<Record<string, string>> = {},
): FactsRunResult {
  const failures = new Map<string, string>();
  if (refs.length === 0) return { ok: true, failures };

  const existing: FactsTestRef[] = [];
  for (const ref of refs) {
    const key = `${ref.file}#${ref.title}`;
    if (!existsSync(ref.file)) failures.set(key, `test file ${ref.file} does not exist`);
    else existing.push(ref);
  }
  if (existing.length === 0) return { ok: false, failures };

  const files = [...new Set(existing.map((r) => r.file))];
  const pattern = `(?:${[...new Set(existing.map((r) => escapeRegex(r.title)))].join('|')})$`;
  const args = [
    'node_modules/vitest/vitest.mjs',
    'run',
    '--config',
    'tests/games/vitest.facts.config.ts',
    ...files,
    '-t',
    pattern,
    '--reporter=json',
    '--no-file-parallelism',
  ];

  let stdout = '';
  try {
    stdout = execFileSync(process.execPath, args, {
      encoding: 'utf8',
      env: { ...process.env, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 10 * 1024 * 1024,
    });
  } catch (err: unknown) {
    const e = err as { stdout?: string | Buffer; stderr?: string | Buffer; message?: string };
    stdout = typeof e.stdout === 'string' ? e.stdout : e.stdout ? e.stdout.toString('utf8') : '';
    const report = parseVitestJson(stdout);
    if (!report) {
      const detail = (typeof e.stderr === 'string' ? e.stderr : e.stderr?.toString('utf8') ?? e.message ?? 'vitest failed').trim().slice(0, 300);
      for (const ref of existing) failures.set(`${ref.file}#${ref.title}`, `facts test execution failed: ${detail}`);
      return { ok: false, failures };
    }
    evaluateReport(existing, report, failures);
    return { ok: failures.size === 0 && report.success, failures };
  }

  const report = parseVitestJson(stdout);
  if (!report) {
    for (const ref of existing) failures.set(`${ref.file}#${ref.title}`, 'vitest returned unreadable JSON report');
    return { ok: false, failures };
  }
  evaluateReport(existing, report, failures);
  return { ok: failures.size === 0 && report.success, failures };
}

function evaluateReport(refs: readonly FactsTestRef[], report: VitestJsonReport, failures: Map<string, string>): void {
  const byAbs = new Map(report.testResults.map((r) => [resolve(r.name), r]));
  for (const ref of refs) {
    const key = `${ref.file}#${ref.title}`;
    const suite = byAbs.get(resolve(ref.file));
    if (!suite) {
      failures.set(key, `test file ${ref.file} was not executed by Vitest`);
      continue;
    }
    const matched = suite.assertionResults.filter((a) => a.title === ref.title);
    if (matched.length === 0) {
      failures.set(key, `no executed test with exact title “${ref.title}” in ${ref.file}`);
      continue;
    }
    const nonPassed = matched.filter((a) => a.status !== 'passed');
    if (nonPassed.length > 0) {
      const first = nonPassed[0]!;
      const detail = first.failureMessages?.[0]?.split('\n')[0] ?? `status=${first.status}`;
      failures.set(key, `test “${ref.title}” in ${ref.file} did not pass (${first.status}: ${detail})`);
    }
  }
}
