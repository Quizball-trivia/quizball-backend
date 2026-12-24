/** What identifies a person or a login goes before a text from a phone is stored, whichever field it came in. */
import { cleanText, isUuidShaped, normalizePath } from '../../core/analytics/first-party.js';
import { cleanLines, hideSecrets } from './app-telemetry.secrets.js';

const TOKEN = '<token>';
/** Its first part alone, when a cut took the rest, holds nothing but is not told from the others. */
const JWT = /\beyJ[\w-]{4,}(?:\.[\w-]*){0,2}/g;
const BEARER = /\b(bearer|authorization\s+basic)\s+[\w.~+/-]+=*/gi;
const CODE = /\b(code\\*["']?\s{0,9}[:=]\s{0,9}\\*["']?)\d{4,8}(?!\w)/gi;
/** The last label has no digits: packages and their versions (react@19.1.0) are written alike. */
const EMAIL = /(?<![\w.+%-])[\w.+%\u0080-\uffff-]{1,64}(?:@|%40|\\u0040)(?:[\w\u0080-\uffff-]{1,63}\.){1,4}[a-z\u0080-\uffff-]{2,24}/gi;
const HALF_EMAIL = /(?<![\w.+%-])[\w.+%-]{1,64}(?:@|%40)(?:[a-z][\w.-]{0,64})?$/i;
const SOURCE_FILE = /\.(?:js|ts|tsx|jsx|bundle|jsbundle|hbc|java|kt)$/i;
const URL_LOGIN = /(https?:\/\/)[^\s/@]{1,200}@/gi;
/** A login whose "@" was cut off; a port has digits only. */
const HALF_URL_LOGIN = /(https?:\/\/)[^\s/@:]{1,100}:(?!\d{0,5}$)[^\s/@]{1,200}$/i;
/** The query of a URL or path; the ":line:column" a stack frame ends with stays. */
const QUERY = /((?:https?:\/|(?<![\w/]))\/[^\s?#'"`()]*)[?#][^\s'"`)]*/gi;
const HEX_SECRET = /(?<![0-9a-zA-Z])(?=[0-9a-f]*[a-f])[0-9a-f]{32,}(?![0-9a-zA-Z])/gi;
const LONG_WORD = /(?<![\w-])[\w-]{20,}/g;
const PLUS_PHONE = /(?<![\w.])\+\d[\d\s()-]{7,20}\d/g;
const PHONE = /(?<![\w.,:#-])\(?\d{3}\)?[\s-]\d{2,3}[\s-]?\d{2,3}(?:[\s-]?\d{2,4})?(?![\w.,:-]*\d)/g;
const LOCAL_PHONE = /(?<![\w.,:#-])(?:0\d{3}[\s-]\d{2,3}[\s-]\d{2}[\s-]\d{2}|\(?\d{3}\)?\.\d{3}\.\d{4})(?![\w.-]*\d)/g;
const NAMED_PHONE = /\b((?:phone|mobile|tel)\w{0,10}\\*["']?\s{0,9}[:=]\s{0,9}\\*["']?)\+?\d[\d\s().-]{5,20}\d/gi;
/** Sizes and times are written with their unit. */
const LONG_NUMBER = /(?<![\w.,:#-])\d{9,15}(?![\w.,-]*\d|\w|\s?(?:bytes?|[kmg]b|[mn]s)\b)/g;

const OCTET = '(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)';
const IPV4 = new RegExp(`(?<![\\w.])(?:${OCTET}\\.){3}${OCTET}(?!\\w|\\.\\d)`, 'g');
/** Written out, or shortened with "::"; the caller tells the latter from C++ names. */
const IPV6 = /(?:(?<![\w:.])|(?<=[g-z]:))(?:(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})?::(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})?)(?![\w:])/gi;
/** The only addresses that can do without a digit: private, link-local and multicast ones. */
const LETTERS_ONLY_ADDRESS = /^f(?:[cdf][0-9a-f]|e[89ab])[0-9a-f]:/i;
const scrubAddresses = (value: string) => value.replace(IPV4, '<ip>')
  .replace(IPV6, (match) => (match.includes('::') && !/\d/.test(match) && !LETTERS_ONLY_ADDRESS.test(match) ? match : '<ip>'));

/** Random letters of both cases with several digits; ids with hyphens (uuids) and mangled C++ names are neither. */
function looksRandom(word: string): boolean {
  if (word.startsWith('_Z') || isUuidShaped(word)) return false;
  return /[a-z]/.test(word) && /[A-Z]/.test(word) && (word.match(/\d/g)?.length ?? 0) >= 3;
}

/** Logins, tokens, e-mails and URL queries. Safe for a line of a stack: names, files and positions stay. */
export function scrubSecrets(value: string): string {
  return value
    .replace(URL_LOGIN, '$1')
    .replace(HALF_URL_LOGIN, '$1')
    .replace(QUERY, (match, path: string) => path + (/(?::\d+){1,2}$/.exec(match)?.[0] ?? ''))
    .replace(JWT, '<token>')
    .replace(BEARER, '$1 <token>')
    .replace(CODE, '$1<token>')
    .replace(EMAIL, (match) => (SOURCE_FILE.test(match) ? match : '<email>'))
    .replace(HALF_EMAIL, '<email>')
    .replace(HEX_SECRET, '<token>')
    .replace(LONG_WORD, (word) => (looksRandom(word) ? '<token>' : word))
    .replace(PLUS_PHONE, '<phone>');
}

/** Everything above, network addresses and phone-like numbers. */
const scrubWords = (value: string) => scrubAddresses(scrubSecrets(value.replace(NAMED_PHONE, '$1<phone>')))
  .replace(LOCAL_PHONE, '<phone>').replace(PHONE, '<phone>').replace(LONG_NUMBER, '<phone>');
const scrubFrame = (value: string) => scrubAddresses(scrubSecrets(value));

export const scrubText = (value: string): string => cleanLines(value.split('\n'), TOKEN, scrubWords, scrubFrame);

const EDGE = 300;
/**
 * Cut twice: a little late first, so that a secret at the edge is still whole when it is looked for. Cleaning shortens: when
 * the late cut itself ends up in what is kept, its last word may be half a secret nobody recognised.
 */
function cleanAndCut(value: string, max: number, scrub: (value: string) => string): string {
  const clean = scrub(cleanText(value, max + EDGE));
  const halved = value.length > max + EDGE && clean.length <= max;
  return cleanText(halved ? clean.slice(0, Math.max(clean.lastIndexOf(' '), clean.lastIndexOf('\n')) + 1).trimEnd() : clean, max);
}

export function safeText(value: string, max: number): string {
  return cleanAndCut(value, max, scrubText);
}
/** Versions, builds and models: a build number is not a phone number, nor 1.2.3.4 an address. */
export function safeField(value: string, max: number): string {
  return cleanAndCut(value, max, (text) => hideSecrets(scrubSecrets(text), TOKEN));
}

const MAX_STACK_LINES = 120;
const MAX_STACK_LINE = 300;
/** No expression ever runs over a whole stack. The error's own message is repeated in its first lines. */
export function safeStack(value: string, max: number): string {
  const line = (scrub: (text: string) => string) => (text: string) => cleanAndCut(text, MAX_STACK_LINE, scrub);
  return cleanAndCut(value, max, (text) => cleanLines(text.split('\n', MAX_STACK_LINES), TOKEN, line(scrubWords), line(scrubFrame)));
}

/** One name per screen, not per match, player or level. */
export function screenName(path: string): string {
  const clean = scrubText(normalizePath(path.split(/[?#]/)[0] ?? '').replace(/\/\d+(?=\/|$)/g, '/:id'));
  return clean.length > 1 ? clean.replace(/\/+$/, '') : clean;
}
