import { ROOM_LOCALES } from '../room/room.types.js';

/**
 * Pure: every text of a content that is not there in all twelve languages, as "where: languages". A text is anything with an
 * English version. Empty: all are there.
 */
export function lackingLanguages(content: unknown, at = ''): string[] {
  if (Array.isArray(content)) return content.flatMap((v, i) => lackingLanguages(v, `${at}[${i}]`));
  if (!content || typeof content !== 'object') return [];
  const texts = content as Record<string, unknown>;
  if (typeof texts.en === 'string') {
    const lacking = ROOM_LOCALES.filter((l) => typeof texts[l] !== 'string' || !texts[l].trim());
    return lacking.length ? [`${at || 'text'}: ${lacking.join(', ')}`] : [];
  }
  return Object.entries(texts).flatMap(([k, v]) => lackingLanguages(v, at ? `${at}.${k}` : k));
}
