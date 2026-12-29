const TOP = 6;

/** One line of a stack: "sortNames names/names.js:10". Null for lines of the engine, of Node and of the question itself. */
function place(line: string): { text: string; own: boolean } | null {
  const found = /^\s*at (?:async )?(?:(.+?) \()?(?:file:\/\/)?([^()\s]+?):(\d+):\d+\)?$/.exec(line);
  if (!found || found[2] === '<anonymous>') return null;
  const [, name, file, row] = found;
  return {
    text: `${name ?? '(anonymous)'} ${file.split(/[\\/]/).slice(-2).join('/')}:${row}`,
    own: !file.startsWith('node:') && !file.includes('/node_modules/'),
  };
}

/**
 * Where a server stood still, from the stacks seen meanwhile: the innermost function, and our own functions around it,
 * each with the share of looks it was seen in. `looks: 0` means native code that answers no question (one long sort,
 * JSON.parse or memory clean-up), or a machine that gave the server no time at all.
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
