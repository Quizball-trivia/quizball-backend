/**
 * Shape of locale-patterns.json: what real named players of each country look like, measured read-only (aggregates
 * only, never a real nickname), plus the salted-hash set of every nickname taken in any environment.
 */

import type { RosterPatterns, WeightedString } from './patterns.js';

/** Shares (0..1) of real players' nicknames with each feature, per country. */
export interface LocaleNameShape {
  /** Real named players of this country who played at least one match. */
  sample: number;
  twoWord: number;
  digit: number;
  allLower: number;
  allUpper: number;
  underscore: number;
  dot: number;
  /** Contains a letter outside ASCII (á, ñ, ç, ğ, ü …). */
  accent: number;
  /** Ends in a year 19xx/20xx. */
  yearSuffix: number;
}

export interface LocaleCountryPatterns {
  name: LocaleNameShape;
  /** Favourite clubs of real players of this country (top 25), weight = players. */
  clubs: WeightedString[];
  /** Share of human match seats per local hour (24 buckets, sums to ~1). */
  localHourShare: number[];
  /** preferred_language of real named players of this country. */
  languages: WeightedString[];
}

export interface LocalePatterns {
  schemaVersion: 1;
  generatedAt: string;
  measuredAgainst: string;
  countries: Record<string, LocaleCountryPatterns>;
  /** Trailing number tokens on real nicknames across these countries (top 60). */
  trailingDigitTokens: WeightedString[];
  /**
   * The taken nicknames this roster's generation ran into, as salted hashes: enough to regenerate it exactly. The full
   * measured set (every nickname in users + nickname_history of every measured environment) stays out of the
   * repository, in out-locales/exclusion.json; measuredCount and measuredSha256 identify it.
   */
  exclusion: LocaleExclusion;
  /** How real players build their nicknames from real names (measure-name-templates.ts). */
  nameTemplates: NameTemplatePatterns;
}

export type LocaleExclusion = RosterPatterns['exclusion'] & { measuredCount: number; measuredSha256: string };

/** Measured share of one value: a template key, a root name, an affix. */
export type Weighted = { value: string; weight: number };

export interface CountryNameTemplates {
  /** Registered players read, and how many of their nicknames a name template explains. */
  sample: number;
  explained: number;
  /**
   * Template keys: F first name, S surname, D short form, I initial, I* initials only; X+ root with an ending,
   * +X root with a beginning, X~ last letter repeated; then the separator and a trailing # for digits.
   */
  templates: Weighted[];
  /** Players using each root from the country's name pool, folded to lower-case ASCII. */
  roots: { F: Weighted[]; S: Weighted[]; D: Weighted[] };
  initialsLength: Weighted[];
  stretchExtra: Weighted[];
  /** Endings ("ending|letters dropped") and beginnings this country's players put on ≥3 different names. */
  suffixes: Weighted[];
  prefixes: Weighted[];
}

export interface NameTemplatePatterns {
  generatedAt: string;
  /** Country → language group whose endings and beginnings it shares (es, pt, en, tr …). */
  languageGroup: Record<string, string>;
  countries: Record<string, CountryNameTemplates>;
  /**
   * Per language group, the endings and beginnings players of at least two of its countries use, so a small country
   * borrows -ito from its neighbours but never Argentina's River and Boca tags.
   */
  groups: Record<string, { suffixes: Weighted[]; prefixes: Weighted[] }>;
}
