import { ROOM_LOCALES } from '../room/room.types.js';

/**
 * Pure: every text of a content that is not there in all twelve languages, as "where: languages". A text is anything with an
 * English version, or with nothing but languages in it (then English itself is what is missing). Empty: all are there.
 */
export function lackingLanguages(content: unknown, at = ''): string[] {
  if (Array.isArray(content)) return content.flatMap((v, i) => lackingLanguages(v, `${at}[${i}]`));
  if (!content || typeof content !== 'object') return [];
  const texts = content as Record<string, unknown>;
  const keys = Object.keys(texts);
  // `id` alone is a name of something, not Indonesian.
  const onlyLanguages = keys.some((k) => k !== 'id') && keys.every((k) => (ROOM_LOCALES as readonly string[]).includes(k)) && Object.values(texts).every((v) => typeof v === 'string');
  if ('en' in texts || onlyLanguages) {
    const lacking = ROOM_LOCALES.filter((l) => typeof texts[l] !== 'string' || !texts[l].trim());
    return lacking.length ? [`${at || 'text'}: ${lacking.join(', ')}`] : [];
  }
  return Object.entries(texts).flatMap(([k, v]) => lackingLanguages(v, at ? `${at}.${k}` : k));
}
