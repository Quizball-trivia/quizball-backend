/** The season-close CLI's arguments: anything unknown, malformed or repeated is refused before the close is called. */
export class CloseArgsError extends Error {}

export interface CloseArgs { seasonNumber: number; apply: boolean; endNow: boolean; limit?: number; waitSeconds?: number }

export const CLOSE_USAGE = 'Usage: season-close.ts --season <n> [--end-now] [--apply] [--limit <n>] [--wait-seconds <s>]';

const VALUED = new Set(['season', 'limit', 'wait-seconds']);
const FLAGS = new Set(['apply', 'end-now']);

export function parseCloseArgs(argv: readonly string[]): CloseArgs {
  const seen = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const m = /^--([a-z-]+)(?:=(.*))?$/s.exec(argv[i]!);
    if (!m) throw new CloseArgsError(`Refused: unexpected argument "${argv[i]}". ${CLOSE_USAGE}`);
    const [, name, inline] = m as unknown as [string, string, string | undefined];
    if (seen.has(name)) throw new CloseArgsError(`Refused: --${name} is given more than once`);
    if (FLAGS.has(name)) {
      if (inline !== undefined) throw new CloseArgsError(`Refused: --${name} takes no value`);
      seen.set(name, true);
    } else if (VALUED.has(name)) {
      const value = inline ?? argv[++i];
      if (value === undefined || !/^[1-9][0-9]{0,8}$/.test(value)) {
        throw new CloseArgsError(`Refused: --${name} needs a whole number of at least 1 (got ${value === undefined ? 'nothing' : `"${value}"`})`);
      }
      seen.set(name, value);
    } else {
      throw new CloseArgsError(`Refused: unknown option --${name}. ${CLOSE_USAGE}`);
    }
  }
  if (!seen.has('season')) throw new CloseArgsError(`Refused: --season is required. ${CLOSE_USAGE}`);
  const num = (name: string) => (seen.has(name) ? Number(seen.get(name)) : undefined);
  return {
    seasonNumber: num('season')!,
    apply: seen.has('apply'),
    endNow: seen.has('end-now'),
    ...(seen.has('limit') ? { limit: num('limit') } : {}),
    ...(seen.has('wait-seconds') ? { waitSeconds: num('wait-seconds') } : {}),
  };
}
