/**
 * How a nickname is built, as a template: its name parts in order, the separator between them and where digits go.
 *
 *   F first name · S surname · D short/pet form · I one initial · W any other word · # digits
 *
 *   "lucas10" → F#   "Lucas Silva" → F S   "lsilva" → IS   "juan_perez" → F_S   "Memo1907" → D#   "kingtomi" → WF
 *
 * measure-name-templates.ts parses real players' nicknames with this (in memory, aggregates only) and the generator
 * builds bots from the measured templates, so a country's bots are put together the way its players put theirs.
 */

import { toAscii } from './locale-name-generator.js';
import type { LocalePool } from './locales/types.js';

export type PartClass = 'F' | 'S' | 'D' | 'I' | 'W';

export interface ParsedName {
  /** e.g. "F_S#"; null when the nickname has no usable shape (symbols only, 4+ parts, digits in the middle). */
  template: string | null;
  /** Folded lower-case parts with their class, in order (digits excluded). */
  parts: { cls: PartClass; key: string }[];
  digits: string | null;
}

export interface NameDictionary {
  first: Set<string>;
  surname: Set<string>;
  short: Set<string>;
}

export const fold = (s: string) => toAscii(s).toLowerCase();

export function dictionaryFor(pool: LocalePool, extraFirst: Iterable<string> = []): NameDictionary {
  const set = (xs: Iterable<string>) => new Set([...xs].map(fold).filter((x) => x.length >= 2));
  return {
    first: set([...pool.firstNamesM, ...pool.firstNamesF, ...extraFirst]),
    surname: set(pool.surnames),
    short: set(pool.diminutives),
  };
}

function classify(key: string, index: number, count: number, dict: NameDictionary): PartClass {
  if (key.length === 1) return 'I';
  const isFirst = dict.first.has(key);
  const isSurname = dict.surname.has(key);
  // "Martin", "Thomas", "Ali": a name that is both reads as a first name up front and a surname after one.
  if (isFirst && isSurname) return index === 0 && count > 1 ? 'F' : index > 0 ? 'S' : 'F';
  if (isFirst) return 'F';
  if (isSurname) return 'S';
  if (dict.short.has(key)) return 'D';
  return 'W';
}

/** "juanperez" → juan + perez, "jperez" → j + perez, when the halves are dictionary names. */
function splitJoined(key: string, dict: NameDictionary): string[] | null {
  if (key.length >= 4 && dict.surname.has(key.slice(1)) && !dict.first.has(key) && !dict.surname.has(key)) {
    return [key[0]!, key.slice(1)];
  }
  for (let i = 2; i <= key.length - 2; i++) {
    const a = key.slice(0, i);
    const b = key.slice(i);
    if ((dict.first.has(a) || dict.short.has(a)) && (dict.surname.has(b) || dict.first.has(b))) return [a, b];
  }
  return null;
}

const SEPARATORS = /[ _.\-]+/;

export function parseNickname(nickname: string, dict: NameDictionary): ParsedName {
  const trimmed = nickname.trim();
  const m = trimmed.match(/^(.*?)([ _.\-]?)(\d+)$/);
  const base = m ? m[1]! : trimmed;
  const digitSep = m ? m[2]! : '';
  const digits = m ? m[3]! : null;
  if (!base || /\d/.test(base)) return { template: null, parts: [], digits };

  const sepMatch = base.match(SEPARATORS);
  const sep = sepMatch ? sepMatch[0]![0]! : '';
  let raw = base.split(SEPARATORS).filter(Boolean);
  if (raw.length === 1 && /[a-zà-ÿ][A-ZÀ-Þ]/.test(raw[0]!)) raw = raw[0]!.split(/(?<=[a-zà-ÿ])(?=[A-ZÀ-Þ])/);
  const keys = raw.map(fold);
  if (keys.length === 0 || keys.some((k) => !/^[a-z]+$/.test(k))) return { template: null, parts: [], digits };

  let expanded = keys;
  if (keys.length === 1) expanded = splitJoined(keys[0]!, dict) ?? keys;
  if (expanded.length > 3) return { template: null, parts: [], digits };
  const parts = expanded.map((key, i) => ({ key, cls: classify(key, i, expanded.length, dict) }));
  const glue = keys.length > 1 ? sep : '';
  const template = parts.map((p) => p.cls).join(glue) + (digits ? `${digitSep}#` : '');
  return { template, parts, digits };
}

/**
 * One part of a nickname explained as a transformed real name. `root` is a dictionary name; the generator replays the
 * same kind of transformation with measured suffixes/prefixes, so nothing in a bot's name is a made-up word.
 */
export type PartKind =
  | { kind: 'name'; cls: 'F' | 'S' | 'D'; root: string }
  | { kind: 'suffixed'; cls: 'F' | 'S' | 'D'; root: string; trunc: number; suffix: string }
  | { kind: 'prefixed'; cls: 'F' | 'S' | 'D'; root: string; prefix: string }
  | { kind: 'stretched'; cls: 'F' | 'S' | 'D'; root: string; extra: number }
  | { kind: 'joined'; first: string; second: string; firstCls: 'F' | 'D' | 'I'; secondCls: 'F' | 'S' }
  | { kind: 'initials'; length: number }
  | { kind: 'unknown' };

const VOWELS = /[aeiouy]/g;
const MAX_TRUNC = 2;
const MAX_AFFIX = 5;

function nameClass(key: string, dict: NameDictionary, preferSurname: boolean): 'F' | 'S' | 'D' | null {
  const f = dict.first.has(key);
  const s = dict.surname.has(key);
  if (f && s) return preferSurname ? 'S' : 'F';
  if (f) return 'F';
  if (s) return 'S';
  return dict.short.has(key) ? 'D' : null;
}

/** Longest dictionary name that the token starts with, allowing the root's last letters to be dropped (ped-in). */
function rootPrefix(token: string, dict: NameDictionary, roots: string[]): { root: string; used: number } | null {
  let best: { root: string; used: number } | null = null;
  for (const root of roots) {
    if (root.length < 3) continue;
    let used = 0;
    while (used < root.length && used < token.length && root[used] === token[used]) used++;
    if (used < 3 || root.length - used > MAX_TRUNC || used >= token.length) continue;
    if (!best || used > best.used || (used === best.used && root.length < best.root.length)) best = { root, used };
  }
  return best && nameClass(best.root, dict, false) ? best : null;
}

export function explainPart(token: string, dict: NameDictionary, roots: string[], position: number): PartKind {
  const exact = nameClass(token, dict, position > 0);
  if (exact) return { kind: 'name', cls: exact, root: token };
  const stretched = token.match(/^(.*?)(.)\2{2,}$/);
  if (stretched) {
    const root = stretched[1]! + stretched[2]!;
    const cls = nameClass(root, dict, position > 0);
    if (cls) return { kind: 'stretched', cls, root, extra: token.length - root.length };
  }
  const joined = splitJoined(token, dict);
  if (joined) {
    const [a, b] = joined as [string, string];
    const firstCls = a.length === 1 ? 'I' : dict.first.has(a) ? 'F' : 'D';
    return { kind: 'joined', first: a, second: b, firstCls, secondCls: dict.surname.has(b) ? 'S' : 'F' };
  }
  const head = rootPrefix(token, dict, roots);
  if (head && token.length - head.used <= MAX_AFFIX) {
    return {
      kind: 'suffixed', cls: nameClass(head.root, dict, position > 0)!, root: head.root,
      trunc: head.root.length - head.used, suffix: token.slice(head.used),
    };
  }
  for (let p = 1; p <= Math.min(MAX_AFFIX, token.length - 3); p++) {
    const rest = token.slice(p);
    const cls = nameClass(rest, dict, position > 0);
    if (cls) return { kind: 'prefixed', cls, root: rest, prefix: token.slice(0, p) };
  }
  if (token.length >= 2 && token.length <= 4 && (token.match(VOWELS)?.length ?? 0) <= 1) return { kind: 'initials', length: token.length };
  return { kind: 'unknown' };
}

export interface ExplainedName {
  parts: PartKind[];
  /** Separator between parts ('' when one part). */
  sep: string;
  digits: string | null;
  digitSep: string;
}

/** A nickname as transformed real names, or null when any part is not explainable (keyboard mash, slang, symbols). */
export function explainNickname(nickname: string, dict: NameDictionary, roots: string[]): ExplainedName | null {
  const trimmed = nickname.trim();
  const m = trimmed.match(/^(.*?)([ _.\-]?)(\d+)$/);
  const base = m ? m[1]! : trimmed;
  if (!base || /\d/.test(base)) return null;
  const sepMatch = base.match(SEPARATORS);
  let raw = base.split(SEPARATORS).filter(Boolean);
  let sep = sepMatch ? sepMatch[0]![0]! : '';
  if (raw.length === 1 && /[a-zà-ÿ][A-ZÀ-Þ]/.test(raw[0]!)) {
    raw = raw[0]!.split(/(?<=[a-zà-ÿ])(?=[A-ZÀ-Þ])/);
    sep = '';
  }
  if (raw.length === 0 || raw.length > 2) return null;
  const keys = raw.map(fold);
  if (keys.some((k) => !/^[a-z]+$/.test(k))) return null;
  const parts = keys.map((k, i) => explainPart(k, dict, roots, i));
  if (parts.some((p) => p.kind === 'unknown')) return null;
  return { parts, sep: keys.length > 1 ? sep : '', digits: m ? m[3]! : null, digitSep: m ? m[2]! : '' };
}
