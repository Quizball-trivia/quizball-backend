export interface CpuProfile {
  nodes: Array<{ id: number; callFrame: { functionName: string; url: string; lineNumber: number }; children?: number[] }>;
  startTime: number;
  endTime: number;
  samples?: number[];
  timeDeltas?: number[];
}

const TOP = 8;

/** Where the time went in the last stretch of a recording: the busiest functions, and our own functions they ran under. */
export function describeStall(profile: CpuProfile, stoppedMs: number): { busiest: string[]; under: string[] } {
  const nodes = new Map(profile.nodes.map((node) => [node.id, node]));
  const parent = new Map<number, number>();
  for (const node of profile.nodes) for (const child of node.children ?? []) parent.set(child, node.id);
  const place = (id: number): string => {
    const { functionName, url, lineNumber } = nodes.get(id)!.callFrame;
    const file = url.split(/[\\/]/).slice(-2).join('/');
    return `${functionName || '(anonymous)'}${file ? ` ${file}:${lineNumber + 1}` : ''}`;
  };
  // The beat is up to 50 ms old when the stop begins, and the watcher notices its end up to 50 ms late.
  const from = profile.endTime - (stoppedMs + 250) * 1_000;
  const self = new Map<string, number>();
  const under = new Map<string, number>();
  let at = profile.startTime;
  let total = 0;
  (profile.samples ?? []).forEach((id, index) => {
    const spent = profile.timeDeltas?.[index] ?? 0;
    at += spent;
    if (at < from || !nodes.has(id) || nodes.get(id)!.callFrame.functionName === '(idle)') return;
    total += spent;
    self.set(place(id), (self.get(place(id)) ?? 0) + spent);
    const seen = new Set<string>();
    for (let node: number | undefined = id; node !== undefined; node = parent.get(node)) {
      const { url } = nodes.get(node)!.callFrame;
      if (url && !url.startsWith('node:') && !url.includes('/node_modules/')) seen.add(place(node));
    }
    for (const name of seen) under.set(name, (under.get(name) ?? 0) + spent);
  });
  const top = (times: Map<string, number>) => [...times].sort((a, b) => b[1] - a[1]).slice(0, TOP)
    .map(([name, spent]) => `${Math.round((100 * spent) / Math.max(1, total))}% ${name}`);
  return { busiest: top(self), under: top(under) };
}
