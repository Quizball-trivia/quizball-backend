/**
 * Raw material for one country's bot names and homes. Only the material is curated here; how often each shape is
 * used and how names are put together comes from the measured locale-patterns.json.
 */
export interface LocaleCity {
  name: string;
  /** IANA zone the bot's schedule runs in. */
  tz: string;
  lat: number;
  lng: number;
  /** Relative share of bots placed here: metro population in thousands. */
  weight: number;
}

export interface LocalePool {
  /** ISO 3166-1 alpha-2, upper case. */
  country: string;
  /** Common male given names, natural local spelling (with diacritics where locals write them). */
  firstNamesM: string[];
  /** Common female given names. */
  firstNamesF: string[];
  /** Common surnames. */
  surnames: string[];
  /** Nickname forms locals really use as handles (diminutives, short forms). Lower case. */
  diminutives: string[];
  cities: LocaleCity[];
}
