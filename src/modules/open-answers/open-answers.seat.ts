import { config } from '../../core/config.js';
import { logger } from '../../core/logger.js';
import { startSweepInterval } from '../../core/sweep-interval.js';
import { sql } from '../../db/index.js';

/**
 * The live answer check on one HQ subscription. The checker service holds its login and runs Claude; here is the way to
 * ask it, whether it has room, and what HQ's card of that subscription shows.
 */
type Why = 'limit' | 'login' | 'busy' | 'timeout' | 'failed' | 'away';
export interface SeatState { account: string; open: boolean; why: 'limit' | 'login' | null; until: string | null; running: number; windows: Record<string, { seen_at: string }> }
interface SeatUsage { input_tokens: number; output_tokens: number; cache_creation_input_tokens: null; cache_read_input_tokens: null; server_tool_use: { web_search_requests: number; web_fetch_requests: number } }
type Said = { ok: true; text: string; pages: string[]; usage: { input: number; output: number; searches: number } } | { ok: false; why: Why };

const SAYS: Record<Why, string> = {
  limit: 'The subscription is at its limit', login: 'The subscription has to be signed in again', busy: 'Too many checks at the same time',
  timeout: 'The AI did not answer in time', failed: 'The AI gave no usable answer', away: 'The checker does not answer',
};
export class SeatRefusal extends Error {
  constructor(readonly why: Why) { super(SAYS[why]); }
}

const EVERY_MS = 20_000;
/** Without news for this long the checker counts as gone, and our lists decide alone. */
const STALE_MS = 70_000;
let last: { state: SeatState; at: number } | null = null;

/** Its address alone decides: without the key every check is refused, and none falls back to the paid key. */
export const onSeat = (): boolean => Boolean(config.ANSWER_CHECKER_URL);
/** The subscription whose HQ card tells about the checks. HQ lives on production only: nothing else touches its cards. */
export const cardOfSeat = (): string | null => (config.NODE_ENV === 'prod' ? last?.state.account ?? null : null);
export function seatOpen(now = Date.now()): boolean {
  if (!last || now - last.at > STALE_MS) return false;
  return last.state.open || Boolean(last.state.until && Date.parse(last.state.until) <= now);
}

/** Why it is closed and until when, and its checks running now. */
export const seatNow = (): { why: SeatState['why']; until: string | null; running: number } => (
  { why: last?.state.why ?? null, until: last?.state.until ?? null, running: last?.state.running ?? 0 });

async function call<T>(path: string, timeoutMs: number, body?: unknown): Promise<T> {
  const res = await fetch(new URL(path, config.ANSWER_CHECKER_URL), {
    method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${config.ANSWER_CHECKER_KEY}`, 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`checker answered ${res.status}`);
  return await res.json() as T;
}

export async function askSeat(ask: { system: string; user: string; schema: Record<string, unknown>; timeoutMs: number; search?: boolean }): Promise<{ text: string; pages: string[]; usage: SeatUsage }> {
  const said = await call<Said & { state: SeatState }>('/ask', ask.timeoutMs, {
    system: `${ask.system}\n\nReply with one JSON object and nothing else. It has exactly these fields: ${JSON.stringify(ask.schema)}`,
    user: ask.user, model: config.ANSWER_CHECK_MODEL, search: ask.search ?? false, timeoutMs: Math.max(500, Math.round(ask.timeoutMs) - 100),
  }).catch((error: unknown) => {
    if ((error as Error).name === 'TimeoutError') throw new SeatRefusal('timeout');
    // Our lists decide alone at once; the next reading of its state brings it back.
    if (last) last = { ...last, at: 0 };
    throw new SeatRefusal('away');
  });
  last = { state: said.state, at: Date.now() };
  if (!said.ok) throw new SeatRefusal(said.why);
  const { input, output, searches } = said.usage;
  return { text: said.text, pages: said.pages, usage: {
    input_tokens: input, output_tokens: output, cache_creation_input_tokens: null, cache_read_input_tokens: null, server_tool_use: { web_search_requests: searches, web_fetch_requests: 0 },
  } };
}

/** The JSON object of a reply; null when there is none. What is in it is checked by whoever asked. */
export function jsonIn(text: string): unknown {
  try { return JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)); } catch { return null; }
}

let recorded = '';
/** Reads the state of the subscription and puts its allowance on its card in HQ. */
export async function readSeat(): Promise<void> {
  const state = await call<SeatState>('/state', 5_000);
  last = { state, at: Date.now() };
  const windows = JSON.stringify(state.windows);
  if (windows === recorded || windows === '{}' || !cardOfSeat()) return;
  await sql`SELECT harness.record_windows(${state.account}, ${windows}::text::jsonb)`;
  recorded = windows;
}

let stop: (() => void) | null = null;
export function startAnswerSeat(): void {
  if (stop || !onSeat()) return;
  if (config.FOOTBALL_GRID_LIVE_CHECK_ENABLED && config.FOOTBALL_GRID_LIVE_CHECK_WAIT_MS < 15_000) logger.warn('A web search on the subscription can outlast FOOTBALL_GRID_LIVE_CHECK_WAIT_MS: set it to 15000');
  const read = () => void readSeat().catch((error: unknown) => logger.warn({ err: error }, 'The answer checker could not be read'));
  read();
  stop = startSweepInterval(read, EVERY_MS);
}
