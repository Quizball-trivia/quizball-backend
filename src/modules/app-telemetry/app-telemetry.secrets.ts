/**
 * What follows the name of a secret, in whatever form, may be the secret. So nothing after such a name is kept but words from
 * a short list and punctuation; from the first other thing on, everything goes, to the stack or the end of the text.
 * The phone has the same file (src/lib/telemetry/secrets.ts): change both.
 */

const NAME = new RegExp(
  // Not the mark of what is hidden already.
  '(?<![<[](?=token[>\\]]))(?:token|password|passwd|passphrase|passcode|passwort|kennwort|pwd|secret(?!ar)|jwt|credential|cookie|bearer|authorization'
  + '|(?:api|private|access|anon|secret|service[_ -]?role)[_ -]?key|session[_-]?id|code[_ -]?verifier'
  + '|contrase(?:ñ|n|n\u0303|%C3%B1|\\\\u00f1)a|senha|mot de passe|motdepasse|kata[_ -]?sandi|şifre|пароль|пароля|პაროლ|κωδικ|كلمة المرور|كلمة السر)'
  // The rest of a longer name, like passwordConfirm or token_hash.
  + '(?:[a-z_-]{0,20}\\d?(?![\\w-]))?'
  // Words that mean something else in a football game, unless a value comes next.
  + '|(?:^|[^a-z])(?:pass|pin|otp|sid|parola|sifre)[a-z_]{0,10}\\d?(?=\\\\*["\'`]?\\s*(?:[=:]|%3[ad]))',
  'i',
);
const CLOSING_QUOTE = /\\*["'`]?/y;
/** One character is no secret: what a parser stumbled over. */
const ONE_CHARACTER = /:?\s{0,3}(?:(["'`])[^\n]\1|[^\s])(?=[\s,]|$)/y;
const HARMLESS = new RegExp(
  '(?:[\\s.,;!?()[\\]{}&|/>*-]|""|\'\'|<(?:token|email|phone|ip|text|\\[?hidden\\]?)>|\\[(?:hidden|token|email|number|id)\\]'
  + '|(?:line|position|column) \\d{1,6}(?![\\w-])|\\d{1,3}(?!\\w|[\\s.,-]*\\d)'
  + '|(?:access|again|already|an?|and|are|at|be|been|but|can|cannot|column|could|did|does|doesn\'t|empty|end|error|exception|exist|exists|expired|failed|field|file|for|format'
  + '|found|from|has|have|header|in|input|invalid|is|isn\'t|json|jwt|length|line|login|malformed|mismatch|missing|must|name|no|not|null|object|of|on|or|password|position|please|property'
  + '|refresh|rejected|required|revoked|session|short|signature|string|the|this|to|token|too|undefined|unexpected|unsupported|used|user|valid|verification|was|were|with|wrong|your)(?![\\w\\u0080-\\uffff\'-]))+',
  'iy',
);
const SEPARATOR = /[=:]\s*/y;
/** The only values a password or a key is shown with. */
const NOTHING = /(?:null|undefined|true|false|""|'')(?=\s*(?:[,;&)}\]\n]|$))|(?=[,;&)}\]]\s|$)/iy;

function matchEnd(pattern: RegExp, text: string, at: number): number {
  pattern.lastIndex = at;
  return pattern.test(text) ? pattern.lastIndex : -1;
}

/** Where the harmless part after a name ends. */
function harmlessEnd(text: string, start: number, isToken: boolean): number {
  let at = Math.max(start, matchEnd(CLOSING_QUOTE, text, start));
  if (isToken) at = Math.max(at, matchEnd(ONE_CHARACTER, text, at));
  while (at < text.length) {
    let next = matchEnd(HARMLESS, text, at);
    if (next < 0) {
      next = matchEnd(SEPARATOR, text, at);
      if (next < 0) return at;
      if (text[at] === '=' || !isToken) {
        next = matchEnd(NOTHING, text, next);
        if (next < 0) return at + 1;
      }
    }
    at = next;
  }
  return at;
}

/** Before the name only what looks like a value goes: `"received":"…","path":["password"]`. */
const VALUE_BEFORE = /([:[,=]\s{0,9}\\*)(["'`])((?:(?!\2)[^\n]){1,300})\2(?!\s*:)/g;
const MIXED_WORD = /(?<![\w./:-])(?=[a-z]*\d)(?=\d*[a-z])\w{6,}(?![\w./:-])/gi;
const MARKER = /^[<[]\w+[>\]]$/;

export function hideSecrets(text: string, mark: string): string {
  const name = NAME.exec(text);
  if (!name) return text;
  const start = name.index + name[0].length;
  const before = text.slice(0, name.index)
    .replace(VALUE_BEFORE, (all, lead: string, quote: string, value: string) => (MARKER.test(value) ? all : lead + quote + mark + quote))
    .replace(MIXED_WORD, mark);
  const end = harmlessEnd(text, start, /token/i.test(name[0]));
  if (end >= text.length) return before + text.slice(name.index);
  const kept = text.slice(name.index, end);
  return before + kept + (/[\w)\]}>,;]$/.test(kept) || /\s/.test(text[end]!) ? ' ' : '') + mark;
}

const FRAME = new RegExp(
  '^\\s*(?:at\\s+(?:async\\s+|new\\s+)?\\S+(?:\\s\\[as [^\\]]*\\])?(?:\\s+\\(.*)?$'
  + '|#\\d{1,3}\\s+pc\\s|\\d{1,3}\\s+\\S.{0,80}?\\s0x[0-9a-f]+\\s|\\.\\.\\. \\d+ more$'
  + '|[^\\s@]{0,200}@(?:\\S*:\\d+|\\[native code\\]|\\S*\\.(?:js|jsx|ts|tsx|bundle|jsbundle|hbc))$)',
  'i',
);
export const isFrame = (line: string): boolean => FRAME.test(line);

/** In a frame a name is most often a function; only with a value behind it does it say a secret. */
const NAMED_IN_FRAME = new RegExp(`((?:${NAME.source})\\\\*["'\`]?\\s*(?:=|:\\s|:\\\\*["'\`]))[^\\n]*`, 'i');
export const hideInFrame = (line: string, mark: string): string => line.replace(NAMED_IN_FRAME, `$1${mark}`);

/**
 * The stack's frames one by one, and what stands between them as one text, for a secret may run over lines. `scrubText` and
 * `scrubFrame` see one line each.
 */
export function cleanLines(lines: string[], mark: string, scrubText: (line: string) => string, scrubFrame: (line: string) => string): string {
  const out: string[] = [];
  let message: string[] = [];
  const flush = () => {
    if (message.length) out.push(hideSecrets(message.join('\n'), mark));
    message = [];
  };
  for (const line of lines) {
    if (isFrame(line)) {
      flush();
      out.push(hideInFrame(scrubFrame(line), mark));
    } else {
      message.push(scrubText(line));
    }
  }
  flush();
  return out.join('\n');
}
