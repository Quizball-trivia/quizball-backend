import { existsSync, readFileSync } from 'node:fs';
import ts from 'typescript';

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
    // Single-quoted string literal ('...' with '' escapes)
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
    // Dollar-quoted string literal ($tag$...$tag$)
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
    // Single-line comment -- ... \n
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < n && sql[i] !== '\n') i += 1;
      out += ' ';
      continue;
    }
    // Multiline block comment /* ... */ (PostgreSQL supports nesting)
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

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Counts executable `SELECT harness.add_daily_game(key, name, ahead, starts);` statements across all migrations. */
export function countDailyGameRegistrations(migrations: readonly string[], key: string, ahead: number, starts: string): number {
  const re = new RegExp(
    `\\bSELECT\\s+harness\\.add_daily_game\\s*\\(\\s*'${escapeRegex(key)}'\\s*,\\s*'(?:[^']|'')+'\\s*,\\s*${ahead}\\s*,\\s*'${escapeRegex(starts)}'\\s*\\)\\s*;`,
    'gi',
  );
  let total = 0;
  for (const raw of migrations) total += [...stripSqlComments(raw).matchAll(re)].length;
  return total;
}

/** Whether any migration contains an executable CREATE TABLE for `table`. */
export function hasExecutableTable(migrations: readonly string[], table: string): boolean {
  const re = new RegExp(`\\bCREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(?:public\\.)?${escapeRegex(table)}\\b`, 'i');
  return migrations.some((raw) => re.test(stripSqlComments(raw)));
}

/** Extracts executable public *_days / *_runs tables and add_daily_game registrations from migration SQL strings. */
export function executableMigrationTables(migrations: readonly string[]): string[] {
  return migrations.flatMap((raw) => {
    const clean = stripSqlComments(raw);
    const created = [...clean.matchAll(/\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:(\w+)\.)?([a-z0-9_]+_(?:days|runs)(?:_%1\$s)?)\b/gi)]
      .filter((m) => !m[1] || m[1].toLowerCase() === 'public')
      .map((m) => m[2]!.replace('%1$s', '*'));
    const added = [...clean.matchAll(/\bSELECT\s+harness\.add_daily_game\s*\(\s*'([a-z0-9-]+)'/gi)]
      .flatMap((m) => ['days', 'runs'].map((t) => `${m[1]!.replaceAll('-', '_')}_${t}`));
    return [...created, ...added];
  });
}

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

const defaultRead = (file: string): string | null => (existsSync(file) ? readFileSync(file, 'utf8') : null);

const SKIPPED_IDENTIFIERS = new Set(['xit', 'xtest', 'xdescribe', 'xsuite']);
const SKIPPED_PROPS = new Set(['skip', 'todo', 'skipIf', 'runIf', 'only']);
const TEST_IDENTIFIERS = new Set(['it', 'test']);
const SUITE_IDENTIFIERS = new Set(['describe', 'suite']);

function calleeParts(expr: ts.Expression): { root: string | null; props: string[] } {
  const props: string[] = [];
  let cur: ts.Expression = expr;
  while (true) {
    if (ts.isPropertyAccessExpression(cur)) {
      props.unshift(cur.name.text);
      cur = cur.expression;
    } else if (ts.isCallExpression(cur)) {
      // e.g. describe.skipIf(!url)(...) or it.each([...])(...)
      cur = cur.expression;
    } else {
      break;
    }
  }
  return { root: ts.isIdentifier(cur) ? cur.text : null, props };
}

function isSkippedCall(expr: ts.Expression): boolean {
  const { root, props } = calleeParts(expr);
  if (!root) return false;
  if (SKIPPED_IDENTIFIERS.has(root)) return true;
  if ((TEST_IDENTIFIERS.has(root) || SUITE_IDENTIFIERS.has(root)) && props.some((p) => SKIPPED_PROPS.has(p))) return true;
  return false;
}

function isActiveTestCall(expr: ts.Expression): boolean {
  const { root, props } = calleeParts(expr);
  if (!root || !TEST_IDENTIFIERS.has(root)) return false;
  if (props.some((p) => SKIPPED_PROPS.has(p))) return false;
  return props.every((p) => p === 'concurrent' || p === 'sequential');
}

function staticTitle(node: ts.Expression | undefined): string | null {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return null;
}

function hasExpectCall(node: ts.Node): boolean {
  let found = false;
  const visit = (n: ts.Node) => {
    if (found) return;
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'expect') { found = true; return; }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return found;
}

/**
 * Parses `file` as TypeScript and returns true only when an active (non-skipped, non-conditional, non-todo)
 * `it(title, ...)` or `test(title, ...)` call exists whose exact title equals `title` and whose callback
 * executes at least one `expect(...)` assertion.
 * Comments, skipped tests/suites, unrelated test bodies, and partial substring matches all return false.
 */
export function hasActiveTest(file: string, title: string, read: (f: string) => string | null = defaultRead): boolean {
  if (!title) return false;
  const source = read(file);
  if (source === null) return false;
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  let found = false;
  const walk = (node: ts.Node, skipped: boolean) => {
    if (found) return;
    if (ts.isCallExpression(node)) {
      const nextSkipped = skipped || isSkippedCall(node.expression);
      if (!nextSkipped && isActiveTestCall(node.expression)) {
        const argTitle = staticTitle(node.arguments[0]);
        const callback = node.arguments.slice(1).find((a) => ts.isArrowFunction(a) || ts.isFunctionExpression(a));
        if (argTitle === title && callback && hasExpectCall(callback.body)) {
          found = true;
          return;
        }
      }
      // Do not inspect children of a skipped suite/test, and do not match nested helper strings inside test bodies.
      if (nextSkipped) return;
      if (isActiveTestCall(node.expression)) return;
      ts.forEachChild(node, (child) => walk(child, nextSkipped));
      return;
    }
    ts.forEachChild(node, (child) => walk(child, skipped));
  };
  walk(sf, false);
  return found;
}
