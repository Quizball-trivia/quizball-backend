/**
 * Raw material for the name generator. How often each piece is used comes from the measured patterns.json. The name
 * lists themselves are private (name-pools.json next to patterns.json): with them and a guessed seed, anyone could
 * rebuild the bots' names from this public code.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';

export interface NamePools {
  firstNamesM: string[];
  firstNamesF: string[];
  /** Combined with a suffix below to form a surname. */
  surnameStems: string[];
  /** The few names written in Georgian script. */
  georgianScript: string[];
  /** Famous players' names: never emitted bare, always with digits or an ending, so a bot never reads as the player. */
  athleteTokens: string[];
  /** Generic football words seen among real names. */
  footballTokens: string[];
}

/** The private lists stored beside the patterns file. */
export function readNamePools(patternsPath: string): NamePools {
  return JSON.parse(readFileSync(path.join(path.dirname(patternsPath), 'name-pools.json'), 'utf8')) as NamePools;
}

/** Surname suffixes with rough real-world prevalence weights. */
export const SURNAME_SUFFIXES: { value: string; weight: number }[] = [
  { value: 'shvili', weight: 40 },
  { value: 'idze', weight: 22 },
  { value: 'adze', weight: 12 },
  { value: 'ava', weight: 6 },
  { value: 'iani', weight: 6 },
  { value: 'eli', weight: 5 },
  { value: 'ua', weight: 4 },
  { value: 'ashvili', weight: 5 },
];

/** Diminutive suffixes occasionally appended to a first name (kukusha, gogaB). */
export const DIMINUTIVE_SUFFIXES: string[] = ['o', 'a', 'ika', 'ka', 'iko', 'ushka', 'una'];

/**
 * Transliteration variant map: some roots have kh/x, ts/c alternates. Applying
 * a variant occasionally (at a low rate) produces the Talakhadze/Talaxadze
 * style diversity seen in real names.
 */
export const TRANSLIT_VARIANTS: { from: RegExp; to: string }[] = [
  { from: /kh/g, to: 'x' },
  { from: /ts/g, to: 'c' },
  { from: /ch/g, to: 'tch' },
];

/** Curated cities + coordinates per country code (small list each). */
export const COUNTRY_CITIES: Record<string, { name: string; lat: number; lng: number }[]> = {
  GE: [
    { name: 'Tbilisi', lat: 41.7151, lng: 44.8271 },
    { name: 'Batumi', lat: 41.6168, lng: 41.6367 },
    { name: 'Kutaisi', lat: 42.2679, lng: 42.7180 },
    { name: 'Rustavi', lat: 41.5495, lng: 45.0028 },
    { name: 'Zugdidi', lat: 42.5088, lng: 41.8709 },
    { name: 'Gori', lat: 41.9847, lng: 44.1086 },
    { name: 'Poti', lat: 42.1465, lng: 41.6710 },
    { name: 'Telavi', lat: 41.9192, lng: 45.4731 },
    { name: 'Ozurgeti', lat: 41.9245, lng: 42.0064 },
    { name: 'Akhaltsikhe', lat: 41.6392, lng: 42.9826 },
  ],
  US: [
    { name: 'New York', lat: 40.7128, lng: -74.006 },
    { name: 'Los Angeles', lat: 34.0522, lng: -118.2437 },
    { name: 'Chicago', lat: 41.8781, lng: -87.6298 },
  ],
  GB: [
    { name: 'London', lat: 51.5074, lng: -0.1278 },
    { name: 'Manchester', lat: 53.4808, lng: -2.2426 },
    { name: 'Birmingham', lat: 52.4862, lng: -1.8904 },
  ],
  GR: [
    { name: 'Athens', lat: 37.9838, lng: 23.7275 },
    { name: 'Thessaloniki', lat: 40.6401, lng: 22.9444 },
  ],
  TR: [
    { name: 'Istanbul', lat: 41.0082, lng: 28.9784 },
    { name: 'Ankara', lat: 39.9334, lng: 32.8597 },
    { name: 'Izmir', lat: 38.4237, lng: 27.1428 },
  ],
  DE: [
    { name: 'Berlin', lat: 52.52, lng: 13.405 },
    { name: 'Munich', lat: 48.1351, lng: 11.582 },
  ],
  ES: [
    { name: 'Madrid', lat: 40.4168, lng: -3.7038 },
    { name: 'Barcelona', lat: 41.3874, lng: 2.1686 },
  ],
};
