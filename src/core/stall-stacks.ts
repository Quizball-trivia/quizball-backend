const TOP = 6;

/** Function names are code; one that does not look like it (a computed name) is not written down. */
const CODE_NAME = /^[\w$.<> ]{1,80}$/;
/** A file of code on this server or a part of Node itself; a module made of text or an address with a query is not written down. */
const CODE_FILE = /^(?:node:[\w/-]+|(?:file:\/\/)?\/[\w@.+/ -]+\.[cm]?[jt]s)$/;

/** One frame, "name|file|line". Null for the engine's own frames and those of the question itself, which have no file. */
export function place(frame: string): { text: string; own: boolean } | null {
  const [name, file, line] = frame.split('|');
  if (!file) return null;
  return {
    text: `${!name ? '(anonymous)' : CODE_NAME.test(name) ? name : '(name hidden)'} ${CODE_FILE.test(file) ? file.split('/').slice(-2).join('/') : '(file hidden)'}:${/^\d+$/.test(line) ? line : '?'}`,
    own: !file.startsWith('node:') && !file.includes('/node_modules/'),
  };
}

/**
 * Where a server stood still, from the stacks seen meanwhile: the innermost function, and our own functions around it,
 * each with the share of looks it was seen in. `looks: 0` means native code that answers no question (one long sort,
 * JSON.parse or memory clean-up), or a machine that gave the server no time at all. The same goes for the part of a stop
 * the report calls `noAnswerMs`: what was seen after it may be what came next, not what held the server up.
 */
export function describeStall(stacks: readonly string[]): { looks: number; inside: string[]; under: string[]; stack: string[] } {
  const inside = new Map<string, number>();
  const under = new Map<string, number>();
  let longest: string[] = [];
  for (const stack of stacks) {
    const places = stack.split('\n').map(place).filter((found) => found !== null);
    if (places.length === 0) continue;
    inside.set(places[0].text, (inside.get(places[0].text) ?? 0) + 1);
    const own = [...new Set(places.filter((found) => found.own).map((found) => found.text))];
    for (const text of own) under.set(text, (under.get(text) ?? 0) + 1);
    if (own.length > longest.length) longest = own;
  }
  const top = (seen: Map<string, number>) => [...seen].sort((a, b) => b[1] - a[1]).slice(0, TOP)
    .map(([text, times]) => `${Math.round((100 * times) / stacks.length)}% ${text}`);
  return { looks: stacks.length, inside: top(inside), under: top(under), stack: longest.slice(0, 15) };
}
