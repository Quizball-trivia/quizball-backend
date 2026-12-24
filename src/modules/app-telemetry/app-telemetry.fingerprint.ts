/** One id for the same problem on every phone and in every version. */
import { createHash } from 'node:crypto';

const MAX_MESSAGE = 300;
const MAX_LINE = 300;
const MAX_LINES = 60;

/** Ids, numbers and quoted parts differ between players; the sentence around them is the problem. */
export function maskMessage(message: string): string {
  return (message.split('\n').find((line) => line.trim() !== '') ?? '')
    .slice(0, 2 * MAX_MESSAGE)
    .replace(/https?:\/\/[^\s'"`)]+/g, '<url>')
    // A quote inside a word (can't) opens nothing.
    .replace(/(?<![\p{L}\p{N}])(["'`])(?:(?!\1).)*\1(?![\p{L}\p{N}])/gu, '<text>')
    .replace(/[“«„][^”»“]*[”»“]/g, '<text>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<id>')
    .replace(/\b0x[0-9a-f]+\b/gi, '<id>')
    .replace(/\b(?=[a-z_-]*\d)(?=[\d_-]*[a-z])[\w-]{12,}\b/gi, '<id>')
    .replace(/(\bCode=-?\d+)|<phone>|\d+(?:[.,]\d+)*/g, (_, code?: string) => code ?? '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_MESSAGE);
}

/** Code every error passes through: it says nothing about whose error it is. */
const PLUMBING = /node_modules|InternalBytecode|react-native\/|\[native code\]|\(native\)|regenerator|^(?:anonymous|<anonymous>|\?anon_\d*_?|global code|eval|value|next|_next|step|_step|asyncGeneratorStep|tryCatch|invoke|apply|call|Promise|new Promise|construct|_construct|_callSuper|emit|callFunctionReturnFlushedQueue|__callFunction|__guard|__invokeCallbacks|flushedQueue|runApplication)$/i;
const NATIVE_PLUMBING = /^(?:libsystem_|abort_message|libswift|libc\+\+|lib(?:c|m|art|base|log)\.so|art::|(?:java|javax|kotlin|kotlinx|android|androidx|dalvik|com\.android|com\.facebook\.(?:react|jni|yoga)|libdispatch|libobjc|(?:Core)?Foundation|GraphicsServices|dyld|UIKitCore|abort|raise|__pthread_kill|pthread_kill|objc_exception_throw|__exceptionPreprocess)\b)/;
const SOURCE_FILE = /\.(?:[jt]sx?|kt|java|swift|mm?|cpp|cs)$/i;
const BUNDLE = /(?:\.bundle|\.jsbundle|\.hbc|address at|index\.(?:android|ios))/i;

function readFrame(line: string): { name: string; file: string } | null {
  const raw = line.trim();
  // Hermes and V8: "at name (file:1:2)" or "at file:1:2"; Java: "at com.app.Thing.run(Thing.java:12)".
  if (/^at\s/.test(raw)) {
    const rest = raw.slice(2).trim();
    const open = rest.indexOf('(');
    if (open < 0) return /\s/.test(rest) ? null : { name: '', file: rest };
    const file = rest.slice(open + 1, -1);
    return rest.endsWith(')') && open > 0 && !file.includes(')') ? { name: rest.slice(0, open).trim(), file } : null;
  }
  // JavaScriptCore: "name@file:1:2".
  const jsc = /^([^@\s]*)@(\S+)$/.exec(raw);
  if (jsc) return { name: jsc[1] ?? '', file: jsc[2] ?? '' };
  // A native crash: "3  QuizBall  0x0000000104 symbol + 128" or "#03 pc 000abc  /lib/arm64/libgame.so (symbol+12)".
  const apple = /^\d+\s+(\S+)\s+0x[0-9a-f]+\s+(.+?)(?:\s\+\s\d+)?$/i.exec(raw);
  // Without symbols only the place in the library tells two crashes apart, if just within one build.
  if (apple) return apple[1] === apple[2] || /^0x[0-9a-f]+$/i.test(apple[2] ?? '') ? { name: '', file: `${apple[1]}(+${/\+\s(\d+)$/.exec(raw)?.[1] ?? ''})` } : { name: apple[2] ?? '', file: apple[1] ?? '' };
  const linux = /^#\d+\s+pc\s+[0-9a-f]+\s+(\S+)(?:\s+\((.+?)(?:\+\d+)?\))?/i.exec(raw);
  if (linux) return linux[2] ? { name: linux[2], file: linux[1] ?? '' } : { name: '', file: `${linux[1]}(+${/pc\s+0*([0-9a-f]+)/i.exec(raw)?.[1] ?? ''})` };
  if (raw.includes(': ')) return null;
  const symbol = /^(_Z\w+|[\w~<>:*&, ]+::[\w~<>:*& ]+(?=\())/.exec(raw);
  return symbol ? { name: symbol[1] ?? '', file: '' } : null;
}

/** The first frame that names our own code, without line and column (they move with every build). */
export function usefulFrame(stack: string): string {
  let fallback = '';
  for (const line of stack.split('\n', MAX_LINES)) {
    const frame = readFrame(line.slice(0, MAX_LINE));
    if (!frame) continue;
    const name = frame.name.replace(/^(?:async |new )/, '').replace(/\$?\d+$/, '').trim();
    // Bundles are renamed by every release and hold the whole app; only real files say something.
    const file = BUNDLE.test(frame.file) || /^https?:/.test(frame.file)
      ? ''
      : (frame.file.replace(/\?.*$/, '').replace(/(?::\d+){1,2}$/, '').split(/[/!]/).pop() ?? '');
    const label = [name, file].filter((part) => part && part !== 'native' && part !== 'Unknown Source').join(' ');
    if (!label) continue;
    fallback ||= label;
    // "next" in a file of ours is ours. A library of the system is known by its name, wherever it lies.
    if (PLUMBING.test(frame.file) || (PLUMBING.test(name) && !SOURCE_FILE.test(file))) continue;
    if (NATIVE_PLUMBING.test(name) || NATIVE_PLUMBING.test(frame.file) || (file.startsWith('lib') && NATIVE_PLUMBING.test(file))) continue;
    return label.slice(0, 200);
  }
  return fallback.slice(0, 200);
}

export function problemFingerprint(problem: { kind: string; name: string; message: string; stack: string }): string {
  return createHash('sha256')
    .update([problem.kind, problem.name, maskMessage(problem.message), usefulFrame(problem.stack)].join('\u0001'))
    .digest('hex')
    .slice(0, 20);
}
