/** What identifies a person or a login goes before a text from a phone is stored, whichever field it came in. */
import { cleanText, isUuidShaped, normalizePath } from '../../core/analytics/first-party.js';

const JWT = /\beyJ[\w-]{4,}\.[\w-]+(?:\.[\w-]*)?/g;
const BEARER = /\b(bearer|authorization\s+basic)\s+[\w.~+/-]+=*/gi;
const NAMES = '(?:token|password|passwd|passphrase|passcode|pwd|secret|jwt|credential|cookie|private[_ -]?key|api[_ -]?key|authorization)(?:s|[_-]?(?:key|value|hash))?';
/**
 * What follows a name like "password", spaces and all, for a password may hold some: to the closing quote (which can itself
 * be escaped), or without quotes to the end of the line or the next field.
 */
const NAMED_SECRET = new RegExp(
  `(?<![\\w-])(?<name>[\\w-]{0,40}?${NAMES}\\\\*["']?\\s{0,9}[=:]\\s{0,9})(?:`
  + '(?<escaped>\\\\+["\'])[^\\n]*?(?:(?<!\\\\)\\k<escaped>|$)'
  + '|(?<quote>["\'`])(?:(?:\\\\[^]|(?!\\k<quote>)[^\\\\]){0,300}\\k<quote>|[^\\n]*)'
  + '|(?!\\s|(?:null|true|false|undefined|<token>)(?:$|[\\s,;&)}\\]]))'
  + '(?<bare>(?:[^\\s,;&)}\\]]|[^\\S\\n]+(?=\\S)|[,;](?=[^\\s"\'\\\\])|[)}\\]](?=\\w)|&(?=\\w)(?![\\w.%-]{1,40}=))+))',
  'gim',
);
/** One cookie follows another, on one line. */
const COOKIES = /\b((?:set-)?cookie\s{0,9}[=:]\s{0,9})(?!\\*["'])[^\s][^\n]*/gi;
const COMPLAINT = /\b(?:(unexpected)|invalid(?:\s+\w{1,20})?)\s+$/i;

/** "Unexpected token: < at line 3" and "Invalid Refresh Token: Already Used" say what went wrong, not a token. */
function isComplaint(before: string, said: string): boolean {
  const about = COMPLAINT.exec(before);
  return about !== null && said.split(/\s+/).every((word) => /^[a-z'<>{}().-]{1,15}$/i.test(word) || (about[1] !== undefined && /^\d{1,6}$/.test(word)));
}

function hideNamed(value: string): string {
  return value.replace(COOKIES, '$1<token>').replace(NAMED_SECRET, (match: string, ...rest: unknown[]) => {
    const { name, escaped, quote, bare } = rest.at(-1) as Record<string, string | undefined>;
    const at = rest.at(-3) as number;
    if (bare && isComplaint(value.slice(Math.max(0, at - 40), at), bare)) return match;
    return `${name}${escaped ?? quote ?? ''}<token>${escaped ?? quote ?? ''}`;
  });
}
const EMAIL = /(?<![\w.+-])[\w.+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63}){1,4}/g;
const SOURCE_FILE = /\.(?:js|ts|tsx|jsx|bundle|jsbundle|hbc|java|kt)$/i;
const URL_LOGIN = /(https?:\/\/)[^\s/@]{1,200}@/gi;
/** The query of a URL or path; the ":line:column" a stack frame ends with stays. */
const QUERY = /((?:https?:\/|(?<![\w/]))\/[^\s?#'"`()]*)[?#][^\s'"`)]*/gi;
const HEX_SECRET = /(?<![0-9a-zA-Z])(?=[0-9a-f]*[a-f])[0-9a-f]{32,}(?![0-9a-zA-Z])/gi;
const LONG_WORD = /(?<![\w-])[\w-]{24,}/g;
const PLUS_PHONE = /(?<![\w.])\+\d[\d\s()-]{7,20}\d/g;
const PHONE = /(?<![\w.,:#-])\(?\d{3}\)?[\s-]\d{2,3}[\s-]?\d{2,3}(?:[\s-]?\d{2,4})?(?![\w.,:-]*\d)/g;
const LONG_NUMBER = /(?<![\w.,:#-])\d{9,15}(?![\w.,-]*\d|\w)/g;

const OCTET = '(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)';
const IPV4 = new RegExp(`(?<![\\w.])(?:${OCTET}\\.){3}${OCTET}(?!\\w|\\.\\d)`, 'g');
/** Written out, or shortened with "::"; the caller tells the latter from C++ names, which hold no digit there. */
const IPV6 = /(?<![\w:.])(?:(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})?::(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})?)(?![\w:])/gi;
const scrubAddresses = (value: string) => value.replace(IPV4, '<ip>').replace(IPV6, (match) => (/\d/.test(match) ? '<ip>' : match));

/** Random letters of both cases with several digits; ids with hyphens (uuids) and mangled C++ names are neither. */
function looksRandom(word: string): boolean {
  if (word.startsWith('_Z') || isUuidShaped(word)) return false;
  return /[a-z]/.test(word) && /[A-Z]/.test(word) && (word.match(/\d/g)?.length ?? 0) >= 3;
}

/** Logins, tokens, e-mails and URL queries. Safe for a line of a stack: names, files and positions stay. */
export function scrubSecrets(value: string): string {
  return hideNamed(value
    .replace(URL_LOGIN, '$1')
    .replace(QUERY, (match, path: string) => path + (/(?::\d+){1,2}$/.exec(match)?.[0] ?? ''))
    .replace(JWT, '<token>')
    .replace(BEARER, '$1 <token>'))
    .replace(EMAIL, (match) => (SOURCE_FILE.test(match) ? match : '<email>'))
    .replace(HEX_SECRET, '<token>')
    .replace(LONG_WORD, (word) => (looksRandom(word) ? '<token>' : word))
    .replace(PLUS_PHONE, '<phone>');
}

/** Everything above, network addresses and phone-like numbers. */
export function scrubText(value: string): string {
  return scrubAddresses(scrubSecrets(value)).replace(PHONE, '<phone>').replace(LONG_NUMBER, '<phone>');
}

/** Cut twice: a little late first, so that a secret at the edge is still whole when it is looked for. */
export function safeText(value: string, max: number): string {
  return cleanText(scrubText(cleanText(value, max + 200)), max);
}
/** Versions, builds and models: a build number is not a phone number, nor 1.2.3.4 an address. */
export function safeField(value: string, max: number): string {
  return cleanText(scrubSecrets(cleanText(value, max + 200)), max);
}

const MAX_STACK_LINES = 120;
const MAX_STACK_LINE = 300;
const FRAME = /^\s*(?:at\s|#?\d{1,3}\s+\S|[^\s@]{0,200}@\S)/;

/** Line by line, so that no expression ever runs over a whole stack. The error's own message is repeated in its first lines. */
export function safeStack(value: string, max: number): string {
  return cleanText(cleanText(value, max).split('\n', MAX_STACK_LINES)
    .map((line) => line.slice(0, MAX_STACK_LINE))
    .map((line) => (FRAME.test(line) ? scrubAddresses(scrubSecrets(line)) : scrubText(line))).join('\n'), max);
}

/** One name per screen, not per match, player or level. */
export function screenName(path: string): string {
  const clean = scrubText(normalizePath(path.split(/[?#]/)[0] ?? '').replace(/\/\d+(?=\/|$)/g, '/:id'));
  return clean.length > 1 ? clean.replace(/\/+$/, '') : clean;
}
