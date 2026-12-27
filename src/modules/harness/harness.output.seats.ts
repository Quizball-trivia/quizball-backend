// The AI accounts the agents run on, as the output alarm sees them: which one is empty or refused, since when, when it
// comes back, and which agents have none left. The rules of "may be used now" are the worker's own (its account router).

const HOUR = 3_600_000;

interface Window { status?: string; utilization?: number | null; resets_at?: string; seen_at?: string }
export interface SeatRow {
  id: string;
  provider: string;
  label: string;
  status: string;
  reserved_for_people: boolean;
  soft_pct: number;
  state: string;
  blocked_until: Date | null;
  windows: Record<string, Window> | null;
  last_error: string | null;
  /** Its last good run, and the first one refused since. */
  worked_at: Date | null;
  refused_at: Date | null;
}
export interface SeatAgent { slug: string; name: string; status: string; provider: string; alt_provider: string | null; alt_model: string | null; primary_account: string; fallback_accounts: string[] | null; queued: number; oldest: Date | null }

export interface SeatView {
  id: string;
  name: string;
  provider: string;
  /** empty: its limit is used up. refused: the login no longer works. */
  state: 'ok' | 'empty' | 'refused';
  since: string | null;
  /** When it can be used again, as its maker says; null: nobody said. */
  backAt: string | null;
  /** Jobs that wait because no other account can take them. */
  waiting: number;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** Pure: "try again at Dec 26th, 2026 10:02 PM", or only the hour when it is the same day. The worker's clock is UTC. */
export function namedReturn(error: string | null, saidAt: Date): Date | null {
  const m = /try again at (?:([A-Z][a-z]{2}) (\d{1,2})(?:st|nd|rd|th)?, (\d{4}) )?(\d{1,2}):(\d{2}) ([AP])M/.exec(error ?? '');
  if (!m) return null;
  const [, month, day, year, h, min, half] = m;
  const hour = (Number(h) % 12) + (half === 'P' ? 12 : 0);
  if (month) return MONTHS.includes(month) ? new Date(Date.UTC(Number(year), MONTHS.indexOf(month), Number(day), hour, Number(min))) : null;
  const at = new Date(Date.UTC(saidAt.getUTCFullYear(), saidAt.getUTCMonth(), saidAt.getUTCDate(), hour, Number(min)));
  return at < saidAt ? new Date(at.getTime() + 24 * HOUR) : at;
}

/** The windows that keep an account from being used now. */
const fullWindows = (s: SeatRow, now: Date): Window[] => Object.values(s.windows ?? {}).filter((w) =>
  w.resets_at && Date.parse(w.resets_at) > now.getTime() && (w.status === 'rejected' || (typeof w.utilization === 'number' && w.utilization * 100 >= s.soft_pct)));

/** Pure: an agent may run on it now. */
export const usableSeat = (s: SeatRow, now: Date): boolean =>
  s.status === 'active' && !s.reserved_for_people && !(s.blocked_until && s.blocked_until > now) && fullWindows(s, now).length === 0;

/** Pure: one account. Between two tries a block has run out, but the account is as empty as before: only a good run ends it. */
export function seatView(s: SeatRow, waiting: number, now: Date): SeatView {
  const view = { id: s.id, name: s.label, provider: s.provider, waiting };
  const full = fullWindows(s, now);
  const bad = s.state !== 'ok' || !usableSeat(s, now);
  if (!bad) return { ...view, state: 'ok', since: null, backAt: null, waiting: 0 };
  const seen = full.flatMap((w) => (w.seen_at ? [Date.parse(w.seen_at)] : []));
  const since = s.state !== 'ok' && s.refused_at ? s.refused_at : seen.length ? new Date(Math.min(...seen)) : (s.refused_at ?? s.worked_at);
  const named = namedReturn(s.last_error, s.refused_at ?? now);
  const resets = full.map((w) => Date.parse(w.resets_at!));
  const back = s.state === 'auth' ? null : named && named > now ? named : resets.length ? new Date(Math.max(...resets)) : null;
  return { ...view, state: s.state === 'auth' ? 'refused' : 'empty', since: since?.toISOString() ?? null, backAt: back?.toISOString() ?? null };
}

/** Pure: the accounts an agent was given that run a model it has. */
const seatsOf = (a: SeatAgent, seats: ReadonlyMap<string, SeatRow>): SeatRow[] => [a.primary_account, ...(a.fallback_accounts ?? [])].flatMap((id) => {
  const s = seats.get(id);
  return s && s.status === 'active' && !s.reserved_for_people && (s.provider === a.provider || (s.provider === a.alt_provider && a.alt_model)) ? [s] : [];
});

/** Pure: the working agents that no account can run now. `seats` of each: the ones it waits for. */
export function seatsDown(agents: readonly SeatAgent[], rows: readonly SeatRow[], now: Date): Map<string, SeatRow[]> {
  const seats = new Map(rows.map((s) => [s.id, s]));
  return new Map(agents.filter((a) => a.status === 'active').flatMap((a) => {
    const mine = seatsOf(a, seats);
    return mine.some((s) => s.state === 'ok' && usableSeat(s, now)) ? [] : [[a.slug, mine] as const];
  }));
}

/** A limit of a few hours is an ordinary day: it is said when it lasts longer than this, or will. */
const LONG_MS = 6 * HOUR;
export const seatIsAlarm = (v: SeatView, now: Date): boolean => {
  // An empty account fills again by itself: without work that waits for it there is nothing to do. A refused one needs a login.
  if (v.state === 'ok' || (v.state === 'empty' && v.waiting === 0)) return false;
  // With no good run to count from nobody knows since when, so it is said now.
  if (!v.since) return true;
  const until = v.backAt ? Date.parse(v.backAt) : now.getTime();
  return v.state === 'refused' ? now.getTime() - Date.parse(v.since) > HOUR : Math.max(until, now.getTime()) - Date.parse(v.since) > LONG_MS;
};
