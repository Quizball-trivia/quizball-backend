/** Whether a problem marked as fixed happened again in something newer than what it had been seen in. */

export interface SeenIn { versions: Partial<Record<string, [appVersion: string, build: string | null]>>; updates: string[] }
export interface VersionOf { platform: string; app_version: string; build: string | null; update_id: string | null }

export function compareVersions(a: string, b: string): number {
  const parts = (v: string) => (v.match(/\d+/g) ?? []).map(Number);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i += 1) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return Math.sign(d);
  }
  return 0;
}

export function newestSeen(rows: VersionOf[]): SeenIn {
  const versions: SeenIn['versions'] = {};
  const updates = new Set<string>();
  for (const row of rows) {
    if (row.update_id) updates.add(row.update_id);
    const held = versions[row.platform];
    const d = held ? compareVersions(row.app_version, held[0]) || compareVersions(row.build ?? '', held[1] ?? '') : 1;
    if (d > 0) versions[row.platform] = [row.app_version, row.build];
  }
  return { versions, updates: [...updates] };
}

export function isNewer(problem: VersionOf, seen: SeenIn): boolean {
  // "unknown" and the like prove nothing.
  if (!/\d/.test(problem.app_version)) return false;
  const same = seen.versions[problem.platform];
  if (!same) {
    // Never seen on this platform: build numbers do not compare across stores, versions do.
    return Object.values(seen.versions).every((held) => !held || compareVersions(problem.app_version, held[0]) > 0);
  }
  const d = compareVersions(problem.app_version, same[0]) || compareVersions(problem.build ?? '', same[1] ?? '');
  // An over-the-air update keeps the version and build of the app it lands on.
  return d > 0 || (d === 0 && problem.update_id !== null && !seen.updates.includes(problem.update_id));
}
