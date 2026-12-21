/**
 * Players should mostly meet opponents from home: a share of pairings prefers a bot from the player's country, a
 * share from its language group (an Argentine meets a Chilean before a Turk), the rest take the nearest-RP bot from
 * anywhere so the game still feels international. The preference only reorders bots that already passed every RP,
 * rotation, schedule and cap rule; when no local bot is eligible the order falls back to RP as before.
 */

export const DEFAULT_SAME_COUNTRY_SHARE = 0.6;
export const DEFAULT_SAME_LANGUAGE_SHARE = 0.25;

const LANGUAGE_GROUP: Record<string, string> = {
  AR: 'es', ES: 'es', CO: 'es', MX: 'es', CL: 'es', PE: 'es', UY: 'es', VE: 'es', EC: 'es', BO: 'es', PY: 'es',
  CR: 'es', GT: 'es', HN: 'es', SV: 'es', NI: 'es', PA: 'es', DO: 'es', CU: 'es', PR: 'es',
  BR: 'pt', PT: 'pt', AO: 'pt', MZ: 'pt',
  GB: 'en', US: 'en', IE: 'en', CA: 'en', AU: 'en', NZ: 'en',
  TR: 'tr', AZ: 'tr',
  DE: 'de', AT: 'de', CH: 'de',
  FR: 'fr', BE: 'fr',
  IT: 'it',
  IN: 'in',
  GE: 'ka',
};

export type AffinityPreference = 'country' | 'language' | 'any';

export function languageGroup(country: string | null | undefined): string | null {
  if (!country) return null;
  return LANGUAGE_GROUP[country.toUpperCase()] ?? null;
}

/** Every country of the same language group (the country itself included); none for a country outside the groups. */
export function sameLanguageCountries(country: string | null | undefined): string[] {
  const group = languageGroup(country);
  return group ? Object.keys(LANGUAGE_GROUP).filter((c) => LANGUAGE_GROUP[c] === group) : [];
}

/** Which preference this pairing uses, from one uniform draw in [0, 1). */
export function drawPreference(roll: number, shares: { sameCountryShare: number; sameLanguageShare: number }): AffinityPreference {
  if (roll < shares.sameCountryShare) return 'country';
  if (roll < shares.sameCountryShare + shares.sameLanguageShare) return 'language';
  return 'any';
}

/**
 * Stable reorder: same country first, then same language group, then the rest, each keeping the incoming RP order.
 * 'language' skips the country tier (a Chilean pairing may still land on a Chilean bot, just not preferentially).
 */
export function orderByAffinity<T extends { country: string | null }>(
  bots: readonly T[],
  humanCountry: string | null,
  preference: AffinityPreference,
): T[] {
  if (preference === 'any' || !humanCountry) return [...bots];
  const home = humanCountry.toUpperCase();
  const group = languageGroup(home);
  const rank = (bot: T): number => {
    const country = bot.country?.toUpperCase() ?? null;
    if (preference === 'country' && country === home) return 0;
    if (group && languageGroup(country) === group) return 1;
    return 2;
  };
  return bots.map((bot, index) => ({ bot, index, r: rank(bot) }))
    .sort((a, b) => a.r - b.r || a.index - b.index)
    .map((x) => x.bot);
}
