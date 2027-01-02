import { ROOM_LOCALES } from '../room/room.types.js';
import type { L10n, RaceTournamentData } from '../room/games/football-race/football-race.rules.js';
import { dictionaryTranslation, isDictionaryLocale } from '../room/games/football-race/football-race.russian.js';

/** Count only real fallbacks. A dictionary may intentionally spell a name exactly as in English. */
export function raceLanguageGaps(data: RaceTournamentData): string[] {
  const labels: L10n[] = [
    data.source, data.tournament.label, ...data.nations.map((n) => n.name),
    ...[...data.scopes, ...data.metrics, ...data.families].map((s) => s.label),
    ...data.stats.flatMap((s) => Object.values(s.details ?? {})),
  ];
  return ROOM_LOCALES.flatMap((lang) => {
    const missing = labels.filter((text) => !(text[lang] ?? (isDictionaryLocale(lang) ? dictionaryTranslation(lang, text.en) : undefined))?.trim());
    return missing.length ? [`${lang} (${missing.length})`] : [];
  });
}
