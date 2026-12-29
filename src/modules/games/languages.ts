import { z } from 'zod';
import { ROOM_LOCALES, type RoomLocale } from '../room/room.types.js';

export type LocalizedText = Readonly<Record<RoomLocale, string>>;

const LOCALES: ReadonlySet<string> = new Set(ROOM_LOCALES);

/**
 * Explicit schema for every player-facing text in a new game's stored content.
 * Every one of the twelve languages must be present, non-blank, and no extra keys are allowed.
 */
export const localizedTextSchema: z.ZodType<LocalizedText> = z.object(
  Object.fromEntries(ROOM_LOCALES.map((l) => [l, z.string().trim().min(1)])) as Record<RoomLocale, z.ZodString>,
).strict();

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Pure: checks one explicitly declared player-facing text field against all twelve languages.
 * Refuses standalone strings, empty objects, non-objects, missing/blank languages, and unknown keys.
 */
export function checkLocalizedText(value: unknown, at: string): string[] {
  if (!isPlainObject(value)) return [`${at}: must be a 12-language map`];
  const keys = Object.keys(value);
  const lacking = ROOM_LOCALES.filter((l) => typeof value[l] !== 'string' || !value[l].trim());
  const extra = keys.filter((k) => !LOCALES.has(k));
  const out: string[] = [];
  if (lacking.length) out.push(`${at}: ${lacking.join(', ')}`);
  if (extra.length) out.push(`${at}: unknown language keys (${extra.join(', ')})`);
  return out;
}

/**
 * Pure: checks every declared player-facing field returned by a game's `texts(part)`.
 * Each entry may be one localized text map or a non-empty array of localized text maps.
 */
export function lackingDeclaredTexts(fields: Readonly<Record<string, unknown>>, prefix = ''): string[] {
  const out: string[] = [];
  for (const [name, value] of Object.entries(fields)) {
    const at = prefix ? `${prefix}.${name}` : name;
    if (Array.isArray(value)) {
      if (value.length === 0) out.push(`${at}: empty list of localized texts`);
      else value.forEach((item, i) => out.push(...checkLocalizedText(item, `${at}[${i}]`)));
    } else {
      out.push(...checkLocalizedText(value, at));
    }
  }
  return out;
}

/**
 * Pure: defense-in-depth scan over stored content for any translation-like object missing one of the twelve languages.
 * Catches objects with `en`, objects whose keys are all language codes (with non-string values too), and rejects any
 * blank or non-string translation entry. For new games, pair this with `lackingDeclaredTexts(code.texts(part))` so
 * empty objects `{}` and standalone strings cannot escape either.
 */
export function lackingLanguages(content: unknown, at = ''): string[] {
  if (Array.isArray(content)) return content.flatMap((v, i) => lackingLanguages(v, `${at}[${i}]`));
  if (!isPlainObject(content)) return [];
  const keys = Object.keys(content);
  // `id` alone is an identifier, not Indonesian.
  const onlyLanguages = keys.some((k) => k !== 'id') && keys.every((k) => LOCALES.has(k));
  if ('en' in content || onlyLanguages) {
    const lacking = ROOM_LOCALES.filter((l) => typeof content[l] !== 'string' || !content[l].trim());
    return lacking.length ? [`${at || 'text'}: ${lacking.join(', ')}`] : [];
  }
  return Object.entries(content).flatMap(([k, v]) => lackingLanguages(v, at ? `${at}.${k}` : k));
}
