import type { LocalePool } from './types.js';
import { AR } from './ar.js';
import { BR } from './br.js';
import { CL } from './cl.js';
import { CO } from './co.js';
import { DE } from './de.js';
import { EC } from './ec.js';
import { ES } from './es.js';
import { FR } from './fr.js';
import { GB } from './gb.js';
import { IN } from './in.js';
import { IT } from './it.js';
import { MX } from './mx.js';
import { PE } from './pe.js';
import { PT } from './pt.js';
import { TR } from './tr.js';
import { US } from './us.js';
import { UY } from './uy.js';
import { VE } from './ve.js';

export type { LocaleCity, LocalePool } from './types.js';

export const LOCALES: Record<string, LocalePool> = {
  ES, AR, MX, CO, CL, PE, UY, EC, VE, BR, TR, GB, US, IN, DE, FR, IT, PT,
};

/** The zone a country's real players are measured in (its most populous one). */
export const MAIN_TZ: Record<string, string> = {
  ES: 'Europe/Madrid', AR: 'America/Argentina/Buenos_Aires', MX: 'America/Mexico_City', CO: 'America/Bogota',
  CL: 'America/Santiago', PE: 'America/Lima', UY: 'America/Montevideo', EC: 'America/Guayaquil',
  VE: 'America/Caracas', BR: 'America/Sao_Paulo', TR: 'Europe/Istanbul', GB: 'Europe/London',
  US: 'America/New_York', IN: 'Asia/Kolkata', DE: 'Europe/Berlin', FR: 'Europe/Paris', IT: 'Europe/Rome',
  PT: 'Europe/Lisbon',
};

export const LOCALE_COUNTRIES = Object.keys(LOCALES);

/**
 * New bots per country, in proportion to real players' match seats over the 14 days to 2026-12-06 (prod, bots and
 * seed accounts excluded), at least 15 each. Georgia keeps its existing 1,000.
 */
export const QUOTAS: Record<string, number> = {
  BR: 325, ES: 317, TR: 265, AR: 147, GB: 99, DE: 73, CO: 68, IN: 64, CL: 63, MX: 53, PE: 51, US: 45, VE: 32, FR: 31,
  EC: 20, UY: 17, PT: 15, IT: 15,
};
