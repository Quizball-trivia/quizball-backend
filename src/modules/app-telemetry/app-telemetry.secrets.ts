/**
 * What identifies a person or a login goes from a text of the phone app: before it leaves the phone, and again before the
 * server stores it. The same file lies in both (server: app-telemetry.secrets.ts, app: src/lib/telemetry/secrets.ts): change
 * both. No server or phone code in here.
 */

const JWT = /\beyJ[\w-]{4,}(?:\.[\w-]*){0,2}/g;
const BEARER = /\b(bearer|authorization\s+basic)\s+[\w.~+/-]+=*/gi;
const BASIC = /\b(basic(?:\s+|\s?:\s?)\\*["']?)([\w+/]{8,}={0,2})/gi;
/** An encoded login mixes the cases or has other signs; "Basic Authentication" does not. */
const ENCODED = /[\d=+/]|[a-z][A-Z]|[A-Z]{2}[A-Z]*[a-z]/;
/** Keys that say themselves what they are. */
const KNOWN_KEY = /\b(?:A[KS]IA[A-Z0-9]{16}|[srp]k_(?:live|test)_\w+|gh[oprsu]_\w{20,}|github_pat_\w{20,}|glpat-[\w-]{16,}|xox[a-z]-[\w-]{10,}|sk-(?:ant|proj)-[\w-]{16,}|sb_secret_[\w-]{10,}|whsec_\w{16,}|GOCSPX-[\w-]{16,}|AIza[\w-]{30,}|4\/0[A-Za-z][\w-]{10,})/g;
const CODE_WORD = '(?:t?otp|pin|passcode|(?:verification|confirmation|sms|login|one[ -]?time|security|auth\\w{0,10}|access|reset)[ _-]?code)';
const ONE_TIME_CODE = new RegExp(`\\b(${CODE_WORD}(?![a-z])[^\\d\\n]{0,30})\\d{4,8}(?!\\d)`, 'gi');
/** Any other "code" is an error's, unless it has the six digits of a login code. */
const SIX_DIGITS = /((?:\b\w{0,20}(?<!error[ _-]?|status[ _-]?|exit[ _-]?|result[ _-]?|signal[ _-]?|response[ _-]?|request[ _-]?|version[ _-]?|native[ _-]?|\b(?:de|en|uni|byte|bar|geo))code|\bc[oó]digo|\bcodice|\bkod[ue]?)\b|код|კოდი?|رمز|κωδικός)([^\d\n]{1,30})\d{6}(?!\d)/gi;
const CODE_BEFORE = new RegExp(`(?<!\\d)\\d{4,8}(?=\\W{1,3}(?:is|was)\\s(?:not\\s)?(?:your|the|my|an?)\\s(?:[\\w-]+\\s){0,3}(?:code|${CODE_WORD})\\b|\\sto\\s(?:sign|log)\\s?in\\b)`, 'gi');
/** Next to a phone number shorter ones as well. */
const CODE_FIELD = /("code\\*"\s?:\s?\\*")\d{4,8}(?=\\*")/gi;
/** The last label has no digits: packages and their versions (react@19.1.0) are written alike. */
const EMAIL = /(?<![\w.+%-])[\w.+%\u0080-\uffff-]{1,64}(?:@|%40|\\u0040)(?:[\w\u0080-\uffff-]{1,63}\.){1,4}[a-z\u0080-\uffff-]{2,24}/gi;
const HALF_EMAIL = /(?<![\w.+%-])[\w.+%-]{1,64}(?:@|%40)(?:[a-z][\w.-]{0,64})?$/i;
const SOURCE_FILE = /\.(?:js|ts|tsx|jsx|bundle|jsbundle|hbc|java|kt)$/i;
/** Up to the last "@": a password may hold one. */
const URL_LOGIN = /(\b[a-z][a-z\d+.-]{1,20}:\/\/)[^\s/?#]+@/gi;
/** A login whose "@" was cut off; a port has digits only. */
const HALF_URL_LOGIN = /(\b[a-z][a-z\d+.-]{1,20}:\/\/)[^\s/@:"]{1,100}:(?!\d{0,5}(?:$|[\\"',;)}\]]))[^\s/@]+$/i;
/** The query of a URL or path, if it has one (asked for only after the match: a long list of URLs takes forever otherwise); the ":line:column" a stack frame ends with stays. */
const QUERY = /((?:https?:\/|(?<![\w/]))\/[^\s?#'"`()]*)([?#][^\s'"`)]*)?/gi;
/** What is left of a query: links without a slash before it. */
const BARE_QUERY = /(?<=[\w/])\?[\w.%-]{1,40}=[^\s'"`)]*/g;
const HEX_SECRET = /(?<![0-9a-zA-Z]|BuildId: )(?=[0-9a-f]*[a-f])[0-9a-f]{32,}(?![0-9a-zA-Z])/gi;
const LONG_WORD = /(?<![\w-])[\w-]{20,}/g;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const PLUS_PHONE = /(?<![\w.])\+\d[\d\s().-]{7,20}\d/g;
const NAMED_PHONE = /\b((?:phone|mobile|tel)\w{0,10}\\*["']?\s{0,9}[:=]\s{0,9}\\*["']?)\+?\d[\d\s().-]{5,20}\d/gi;
/** In a frame only right after its label: "showCode + 123456" is a place in the code. */
const CODE_IN_FRAME = new RegExp(`((?:code|${CODE_WORD})\\\\*["']?\\s?[=:]\\s?\\\\*["']?)\\d{6}(?!\\d)`, 'gi');
const NOT_INSIDE_A_NUMBER = '(?<![\\w.,#-]|\\d:)';
const PHONES = [
  // 0532-123-4567, 1-555-123-4567, 8-916-123-45-67, 995-599-12-34-56
  `${NOT_INSIDE_A_NUMBER}(?:(?:\\d{1,3}[\\s-])?\\d{3,4}[\\s-]\\d{3}[\\s-]\\d{2}[\\s-]?\\d{2}|\\d{3}[\\s-]\\d{3}(?:[\\s-]\\d{2}){3})(?![\\w.,:-]*\\d)`,
  // 0555 12 34 56, 06.12.34.56.78, 599.12.34.56
  `${NOT_INSIDE_A_NUMBER}(?:0\\d{3,4}\\s\\d{6,7}|0\\d{3}[\\s-]\\d{2,3}[\\s-]\\d{2}[\\s-]\\d{2}|0\\d(?:[\\s.-]\\d{2}){4}|\\d{3}(?:\\.\\d{2}){3})(?![\\w.-]*\\d)`,
  // 555.123.4567, (11) 91234-5678, 55 1234 5678
  `${NOT_INSIDE_A_NUMBER}(?:\\(?\\d{3}\\)?\\.\\d{3}\\.\\d{4}|\\(\\d{2,3}\\)\\s?\\d{4,5}[\\s-]\\d{4}|\\d{2}\\s\\d{4,5}[\\s-]\\d{4})(?![\\w.-]*\\d)`,
  `${NOT_INSIDE_A_NUMBER}\\(?\\d{3}\\)?[\\s-]\\d{2,3}[\\s-]?\\d{2,3}(?:[\\s-]?\\d{2,4})?(?![\\w.,:-]*\\d)`,
].map((source) => new RegExp(source, 'g'));
/** Sizes and times are written with their unit, or with what they measure. */
const LONG_NUMBER = /(?<![\w.,#-]|(?:footprint|limit|size|used|free|total|allocate|allocation|error|code|status)[ =:]|\d:)\d{9,15}(?![\w.,-]*\d|\w|\s?(?:bytes?|[kmg]b|[mn]s)\b)/gi;

const OCTET = '(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)';
const IPV4 = new RegExp(`(?<![\\w.])(?:${OCTET}\\.){3}${OCTET}(?!\\w|\\.\\d)`, 'g');
/** Written out, or shortened with "::"; the latter is told from C++ names. */
const IPV6 = /(?:(?<![\w:.])|(?<=[g-z]:))(?:(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})?::(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})?)(?![\w:])/gi;
/** The only addresses that can do without a digit: private, link-local and multicast ones. */
const LETTERS_ONLY_ADDRESS = /^f(?:[cdf][0-9a-f]|e[89ab])[0-9a-f]:/i;

/** Random letters of both cases with several digits. Not: ids with hyphens, mangled names of C++ (_ZN4moon) and Swift ($s4Moon). */
function looksRandom(word: string, before: string): boolean {
  if (word.startsWith('_Z') || UUID.test(word) || (before === '$' && /^s{1,2}[\dA-Z]/.test(word))) return false;
  return /[a-z]/.test(word) && /[A-Z]/.test(word) && (word.match(/\d/g)?.length ?? 0) >= 3;
}

const placeInFrame = (link: string): string => /(?::\d{1,8}){1,2}$/.exec(link)?.[0] ?? '';
const noPlace = (): string => '';
/** Whatever tells by its own form what it is. Safe for a line of a stack: names, files and positions stay. Only there a query ends with a place. */
function scrubForms(line: string, place: (link: string) => string = noPlace): string {
  return line
    .replace(URL_LOGIN, '$1')
    .replace(HALF_URL_LOGIN, '$1')
    .replace(QUERY, (match, path: string, query?: string) => (query ? path + place(match) : match))
    .replace(BARE_QUERY, place)
    .replace(JWT, '<token>')
    .replace(KNOWN_KEY, '<token>')
    .replace(BEARER, '$1 <token>')
    .replace(BASIC, (match, basic: string, word: string) => (ENCODED.test(word) ? `${basic}<token>` : match))
    .replace(EMAIL, (match) => (SOURCE_FILE.test(match) ? match : '<email>'))
    .replace(HALF_EMAIL, '<email>')
    .replace(HEX_SECRET, '<token>')
    .replace(LONG_WORD, (word, at: number, all: string) => (looksRandom(word, all[at - 1] ?? '') ? '<token>' : word))
    .replace(PLUS_PHONE, '<phone>');
}
const scrubAddresses = (line: string) => line.replace(IPV4, '<ip>')
  .replace(IPV6, (match) => (match.includes('::') && !/\d/.test(match) && !LETTERS_ONLY_ADDRESS.test(match) ? match : '<ip>'));

const scrubFrame = (line: string): string => scrubAddresses(scrubForms(line.replace(NAMED_PHONE, '$1<phone>').replace(CODE_IN_FRAME, '$1<token>'), placeInFrame));
/** In a message also numbers that look like a phone's or a login code. */
const scrubMessage = (line: string): string => PHONES.reduce(
  (text, phone) => text.replace(phone, '<phone>'),
  scrubAddresses(scrubForms(line.replace(NAMED_PHONE, '$1<phone>').replace(ONE_TIME_CODE, '$1<token>').replace(SIX_DIGITS, '$1$2<token>').replace(CODE_BEFORE, '<token>'))),
).replace(LONG_NUMBER, '<phone>').replace(CODE_FIELD, (all, field: string) => (/phone|mobile/i.test(line) ? `${field}<token>` : all));

/**
 * What follows the name of a secret, in whatever form, may be the secret. So nothing after such a name is kept but words from
 * a short list and punctuation; from the first other thing on, everything goes, to the stack or the end of the text.
 */
const NAME = new RegExp(
  // Not the mark of what is hidden already.
  '(?<!<(?=token>))(?:token|password|passwd|pass[ _-]?phrase|passcode|passwort|kennwort|pwd|secret(?!ar)|jwt|credential|cookie|bearer|authorization'
  + '|(?:api|private|access|anon|secret|signing|encryption|service[_ -]?role)[._ -]?key|auth[_ -]?code|sess(?:ion)?[\\s_-]{0,3}id|code[_ -]?verifier'
  + '|contrase(?:ñ|n|n\u0303|%C3%B1|\\\\u00f1)a|senha|mot de passe|motdepasse|kata[_ -]?sandi|ş[iİı]fre|пароль|пароля|პაროლ|κωδικ|كلمة المرور|كلمة السر)'
  // The rest of a longer name, like passwordConfirm or token_hash.
  + '(?:[a-z_-]{0,30}\\d?(?![\\w-]))?'
  // Words that mean something else in a football game, unless a value comes next.
  + '|(?<![a-z])(?:(?:pass|pin|otp|sid)(?:[_-]?(?:code|key|value|hash|number|id))?|parola|sifre|auth)\\d?(?=\\\\*["\'`]?\\s*(?:[=:]|%3[ad]))'
  + '|(?:user|nick)[ _-]?name\\d?(?=\\\\*["\'`]?\\s*(?:[=:]|%3[ad]))'
  + '|(?<![a-z])(?:session|refresh)(?=\\\\*["\'`]?\\s?(?:=|:\\s?\\\\*["\'`]))',
  'i',
);
/** io.moon.credentials.NoCredentialException: the name of a class, not of a value. */
const CLASS_PATH = /(?<![\w.$])(?:[a-z]\w*\.){2,10}[\w$.]*/gi;
const CLOSING_QUOTE = /\\*["'`]?/y;
/** One character is no secret: what a parser stumbled over. */
const ONE_CHARACTER = /:?\s{0,3}(?:(["'`])[^\n]\1|[^\s])(?=[\s,]|$)/y;
const HARMLESS = new RegExp(
  '(?:<(?:token|email|phone|ip)>|[\\s.,;!?()[\\]{}&|/>*-]|""|\'\''
  + '|(?:line|position|column) \\d{1,6}(?![\\w-])|code[= ]-?\\d{1,5}(?!\\w)|\\d{1,3}(?!\\w|[\\s.,-]*\\d)'
  + '|(?:access|again|already|an?|and|are|at|available|be|been|but|can|cannot|column|could|credentials?|did|does|doesn\'t|empty|end|error|exception|exist|exists|expired|failed|field|file|for|format'
  + '|found|from|has|have|header|in|input|invalid|is|isn\'t|json|jwt|length|line|login|malformed|mismatch|missing|must|name|no|not|null|object|of|on|or|password|position|please|property'
  + '|refresh|rejected|required|revoked|session|short|signature|string|the|this|to|token|too|undefined|unexpected|unsupported|used|user|valid|verification|was|were|with|wrong|your)(?![\\w\\u0080-\\uffff\'-]))+',
  'iy',
);
/** What systems call their errors: SERVICE_NOT_AVAILABLE, errSecItemNotFound, java.io.IOException. */
const ERROR_NAME = /(?:(?:[a-z]\w{0,30}\.){1,8}[A-Z][A-Za-z]{0,60}(?:Error|Exception)|errSec[A-Z][A-Za-z]{3,40}|[A-Z]{2,}(?:_[A-Z]{2,}){1,6})(?![\w-])/y;
const SEPARATOR = /[=:]\s*/y;
/** The only values a password or a key is shown with; and its type, in a function's signature. */
const NOTHING = /(?:null|undefined|true|false|""|'')(?=\s*(?:[,;&)}\]\n]|$))|(?:Swift\.)?(?:String|Data|Int|Bool)\??(?=[,)])|(?=[,;&)}\]]\s|$)/iy;

/** Another name right before a colon: what follows is its value, not a sentence. */
const NEXT_NAME = /(?:password|credentials?|jwt|session|signature|access|login)\\*["'`]?\s*$/i;

function matchEnd(pattern: RegExp, text: string, at: number): number {
  pattern.lastIndex = at;
  return pattern.test(text) ? pattern.lastIndex : -1;
}

/** Where the harmless part after a name ends. `freely`: what comes after a colon may be a sentence. */
function harmlessEnd(text: string, start: number, freely: boolean): number {
  let at = Math.max(start, matchEnd(CLOSING_QUOTE, text, start));
  if (freely) at = Math.max(at, matchEnd(ONE_CHARACTER, text, at));
  while (at < text.length) {
    let next = Math.max(matchEnd(HARMLESS, text, at), matchEnd(ERROR_NAME, text, at));
    if (next < 0) {
      next = matchEnd(SEPARATOR, text, at);
      if (next < 0) return at;
      if (text[at] === '=' || !freely || (at > start && NEXT_NAME.test(text.slice(Math.max(start, at - 20), at)))) {
        next = matchEnd(NOTHING, text, next);
        if (next < 0) return at + 1;
      }
    }
    at = next;
  }
  return at;
}

/** Before the name a value goes too: `"…" is no password`, `"received":"…","path":["password"]`. Not a key, nor what code is called. */
const OF_CODE = '(\\b(?:property|reading|evaluating|variable|module|component|function|method|field|prop|type|class) )?';
/** An apostrophe inside a word opens nothing. */
const QUOTED_BEFORE = new RegExp(`${OF_CODE}((?<![a-z\\d\\u0080-\\uffff])'|["\`“‘«„])((?:(?!\\2)[^\\n"”’»“])+)(["'\`”’»“])(\\s*:)?`, 'gi');
/** JSON inside JSON. Looked for from the first backslash of a run only, or a long run takes forever. */
const ESCAPED_BEFORE = new RegExp(`${OF_CODE}((?<!\\\\)\\\\+["'])((?:(?!\\2)[^\\n])+)(\\2)(\\s*:)?`, 'gi');
const WORD_BEFORE = /(?<!\S)(?=\S*\d)(?=\S*[a-z])[^\s"'{}[\]<>]{6,}(?!\S)|(?<![\w./:-])(?=[a-z]*\d)(?=\d*[a-z])\w{6,}(?![\w./:-])/gi;
/** `zorb is not a valid password`: what such a sentence is about, with the sentence's own words left. */
const SAID_BEFORE = /(?<=^|\n|[.:;,!?]\s|[([])([^\n]{1,200}?)(?=\s(?:(?:is|are|was|were)(?:\s(?:not|no|never))?|(?:isn|wasn|aren|doesn|didn)['’]t|(?:does|did|do)\snot|can(?:\s?not|['’]t)\sbe|must\snot\sbe|matches)(?:\s(?:match|contain|equal|an?|the|your|my|this|any|no|valid|invalid|correct|incorrect|right|wrong|good|weak|strong|known|unknown|expired|revoked|common|acceptable|used|accepted|allowed|access|refresh|too|short|long|as|for)){0,6}\s$)/i;
const SENTENCE_WORD = /^(?:it|that|which|what|there|here|value|text|response|request|result|data|argument|parameter|provided|given|received|entered|expected|actual|new|old|server|client|account|you|we|sent|type)$/i;
const LOCATION = /^\(?(?:0x[0-9a-f]+|[\w./@-]+(?::\d+){1,2}|v?\d+(?:\.\d+)+)[),.:]?$/i;
const MARK = /^<\w+>$/;
const EDGE = 300;

function hideQuoted(all: string, ofCode: string | undefined, open: string, value: string, close: string, colon: string | undefined, at: number, text: string): string {
  const key = colon && /(?:^|[{,[\n])\s*$/.test(text.slice(Math.max(0, at - 20), at));
  return ofCode || key || MARK.test(value) ? all : `${open}<token>${close}${colon ?? ''}`;
}

function hideSaid(before: string): string {
  const edge = Math.max(0, before.length - EDGE);
  return before.slice(0, edge) + before.slice(edge).replace(SAID_BEFORE, (said: string) => {
    const from = /^[\s\S]*[.:;,!?]\s/.exec(said)?.[0].length ?? 0;
    const words = said.slice(from).split(/(?<=\s)/);
    const known = words.findIndex((word) => word.trim() && !SENTENCE_WORD.test(word.trim()) && matchEnd(HARMLESS, word, 0) < word.length);
    return known < 0 ? said : `${said.slice(0, from)}${words.slice(0, known).join('')}<token>`;
  });
}

const NEXT_ERROR = /^\s*(?:Caused by|Suppressed): /;
const QUOTED_VALUE = new RegExp(`(?:${NAME.source})\\\\*["'\`]?\\s*(?:=|:|%3[ad])\\s*(\\\\*["'\`])`, 'gi');
/** The quote around a value that has not ended yet: the next line belongs to it, whatever it looks like. */
function openQuote(message: string): string | undefined {
  let ended = 0;
  for (const found of message.matchAll(QUOTED_VALUE)) {
    if (found.index < ended) continue;
    const from = found.index + found[0].length;
    const close = message.indexOf(found[1]!, from);
    if (close < 0) return found[1];
    ended = close + 1;
  }
  return undefined;
}

function hideSecrets(text: string): string {
  // Classes of the system are named after secrets as well: what follows them is a sentence.
  const name = NAME.exec(text);
  if (!name) return text;
  const from = name.index;
  let start = from + name[0].length;
  for (const path of text.matchAll(CLASS_PATH)) {
    if (path.index > from) break;
    if (path.index + path[0].length > from) start = Math.max(start, path.index + path[0].length);
  }
  const named = text.slice(from, start);
  const before = hideSaid(text.slice(0, from)
    .replace(ESCAPED_BEFORE, hideQuoted)
    .replace(QUOTED_BEFORE, hideQuoted)
    .replace(WORD_BEFORE, (word) => (LOCATION.test(word) ? word : '<token>')));
  const end = harmlessEnd(text, start, /token|(?:error|exception)$/i.test(named));
  if (end >= text.length) return before + text.slice(from);
  const kept = text.slice(from, end);
  if (kept.endsWith('<token>')) return before + kept;
  return `${before}${kept}${/[\w)\]}>,;]$/.test(kept) || /\s/.test(text[end]!) ? ' ' : ''}<token>`;
}

const FRAME = new RegExp(
  '^\\s*(?:at\\s+(?=\\S)(?:(?:async|new|get|set)\\s+)?(?:\\[object \\w+\\]\\.?)?[^\\s()"\']*(?:\\s\\[as [^\\]]*\\])?'
  + '\\s*(?:\\((?:address at |eval at .*?)?(?:native method|unknown source(?::\\d+)?|index \\d+|[^\\s"\']*)\\)?)?$'
  + '|in \\S+ \\(at [^\\s)]+\\)$|_Z\\w+$|(?:native: )?#\\d{1,3}\\s+pc\\s|\\d{1,3}\\s+\\S.{0,80}?\\s0x[0-9a-f]+\\s|\\.\\.\\. \\d+ more$'
  + '|[^\\s@]{0,200}@(?:\\S*:\\d+|\\[native code\\]|\\S*\\.(?:js|jsx|ts|tsx|bundle|jsbundle|hbc))$)',
  'i',
);
/** In a frame a name is most often a function's; only with a value behind it does it say a secret. */
const NAMED_IN_FRAME = new RegExp(`((?:${NAME.source})\\\\*["'\`]?\\s*(?:=|:\\s|:\\\\*["'\`]))(?!(?:Swift\\.)?(?:String|Data|Int|Bool)\\??[,)])[^\\n]*`, 'i');

/**
 * Cut twice: a little late first, so that a secret at the edge is still whole when it is looked for. Cleaning shortens: when
 * the late cut itself ends up in what is kept, its last word may be half a secret nobody recognised.
 */
function cleanAndCut(value: string, max: number, scrub: (value: string) => string): string {
  const clean = scrub(value.slice(0, max + EDGE));
  if (value.length <= max + EDGE || clean.length > max) return clean.slice(0, max);
  let end = clean.length;
  while (end > 0 && !/[\s"'`,;:=(){}[\]<>]/.test(clean[end - 1]!)) end -= 1;
  return end > 0 ? clean.slice(0, end) : clean;
}

const MAX_LINE = 300;
/** The frames of a stack one by one; what stands between them is one text, for a secret may run over lines. */
function cleanLines(lines: string[], maxLine: number, maxLines = Infinity): string {
  const out: string[] = [];
  let message: string[] = [];
  const flush = () => {
    if (message.length) out.push(...hideSecrets(message.join('\n')).split('\n').map((line) => line.slice(0, maxLine)));
    message = [];
  };
  let quoted = -1;
  for (const [index, line] of lines.entries()) {
    // The lines past the last one kept only tell where a quote closes.
    if (index >= maxLines) break;
    const isFrame = index > quoted && FRAME.test(line.slice(0, MAX_LINE));
    if (isFrame && message.length) {
      const quote = openQuote(message.join('\n'));
      // Never closed: then only what stands before the frames is the value.
      if (quote) quoted = lines.findIndex((later, at) => at >= index && (later.includes(quote) || NEXT_ERROR.test(later)));
      if (quoted >= index && NEXT_ERROR.test(lines[quoted]!)) quoted = -1;
    }
    // A frame's own secrets make it no message: they go first, as does what the cut would leave of it.
    if (isFrame && index > quoted) {
      flush();
      out.push(cleanAndCut(line, MAX_LINE, scrubFrame).replace(NAMED_IN_FRAME, '$1<token>'));
    } else {
      // Not cut yet: a name past the cut tells what the next line holds.
      message.push(scrubMessage(line));
    }
  }
  flush();
  return out.join('\n');
}

export const cleanMessage = (value: string, max: number): string => cleanAndCut(value, max, (text) => cleanLines(text.split('\n'), Infinity));
export const cleanStack = (value: string, max: number, maxLines: number): string => cleanAndCut(value, max, (text) => cleanLines(text.split('\n'), MAX_LINE, maxLines));
/** Versions, builds and models: a build number is not a phone number, nor 1.2.3.4 an address. */
export const cleanField = (value: string, max: number): string => cleanAndCut(value, max, (text) => hideSecrets(scrubForms(text)));
