import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { ALIAS_KINDS } from './tenable.aliases.js';
import { AppError } from '../../core/errors.js';
import { displayName, type Directory } from './tenable.identify.js';
import { isGreekText } from '../footballers/footballers.text.js';

/** Languages whose club and nation names live in tenable_display_names (Russian has its own directory). */
export const NAME_LOCALES = ['pt', 'de', 'fr', 'el', 'it', 'id', 'ar', 'es'] as const;
export type NameLocale = (typeof NAME_LOCALES)[number];
export const isNameLocale = (locale: string | undefined): locale is NameLocale => (NAME_LOCALES as readonly string[]).includes(locale ?? '');

export const DISPLAY_NAMES_REFRESH_MS = 5 * 60_000;
let loaded: Map<string, string> | null = null;
let loading: Promise<void> | null = null;
/** Per directory: whether it shows `${locale}:${eid}:${name}` (the answer never changes for a loaded release). */
const verdicts = new WeakMap<Directory, Map<string, boolean>>();

/**
 * Reads tenable_display_names (a few thousand rows) outside any caller's transaction; a failure keeps what was there.
 * Called at boot and on a timer (see the Tenable keeper), never from a view.
 */
export function refreshDisplayNames(): Promise<void> {
  loading ??= (async () => {
    try {
      const rows = await sql<Array<{ locale: string; kind: string; eid: string; name: string }>>`SELECT locale, kind, eid, name FROM tenable_display_names`;
      loaded = new Map(rows.map((r) => [`${r.locale}:${r.kind}:${r.eid}`, r.name]));
    } catch (error) {
      logger.warn({ err: error }, 'Tenable display names could not be read');
    } finally {
      loading = null;
    }
  })();
  return loading;
}

/**
 * Resolves once the names have been read, for callers that hold no lock and whose answer is cached for an hour: while
 * they cannot be read at all, a 503 (never cached), not an answer in English.
 */
export async function displayNamesReady(): Promise<void> {
  if (!loaded) await refreshDisplayNames();
  if (!loaded) throw new AppError('Names are unavailable right now', 503);
}

/**
 * A translated name is shown only when this release reads it as this same entity, and no other entity of it is called
 * that: the game never shows a name it would not accept, nor two answers that look the same.
 */
export function shows(directory: Directory, eid: string, name: string): boolean {
  const read = directory.identify(name);
  if (read.kind !== 'entity' || read.eid !== eid) return false;
  return directory.named(name).every((other) => other === eid);
}

/**
 * The name to show for an entity in a language, from memory only (callers may hold a transaction or a match lock):
 * Russian from the release's Russian names, Greek from its Greek names when it has them, pt/de/fr/el/it/es club and nation
 * names from tenable_display_names when the release accepts them (see `shows`); anything else is the release's own name,
 * or the English row that corrects it ("Norlandish" → "Norland": a release cannot be edited).
 * `greekNames: false` is a Greek daily run started before Greek names existed: it keeps the names it started with.
 */
export function shownName(directory: Directory, eid: string, locale: string | undefined, { greekNames = true }: { greekNames?: boolean } = {}): string | null {
  if (locale === 'ru') return displayName(directory, eid, true);
  const own = directory.entity(eid)?.name ?? null;
  if (locale === 'ar' && directory.arabic) return directory.arabic.entity(eid)?.name ?? own;
  if (locale === 'el' && greekNames && directory.greek) return directory.greek.entity(eid)?.name ?? own;
  if (own === null || !ALIAS_KINDS.has(directory.kind)) return own;
  return (isNameLocale(locale) ? storedName(directory, eid, locale, greekNames) : null) ?? storedName(directory, eid, 'en') ?? own;
}

function storedName(directory: Directory, eid: string, locale: NameLocale | 'en', greekNames = true): string | null {
  const local = loaded?.get(`${locale}:${directory.kind}:${eid}`);
  // Before the release had Greek names a Greek-letter name was never read as anyone, so never shown.
  if (!local || (!greekNames && directory.greek && isGreekText(local))) return null;
  let memo = verdicts.get(directory);
  if (!memo) verdicts.set(directory, (memo = new Map()));
  const key = `${locale}:${eid}:${local}`;
  let ok = memo.get(key);
  if (ok === undefined) memo.set(key, (ok = shows(directory, eid, local)));
  return ok ? local : null;
}

/** Tests only. */
export function setDisplayNames(rows: ReadonlyArray<{ locale: string; kind: string; eid: string; name: string }> | null): void {
  loaded = rows && new Map(rows.map((r) => [`${r.locale}:${r.kind}:${r.eid}`, r.name]));
  loading = null;
}
