// The AI accounts the agents run on, as the output alarm sees them: which one is empty or refused, since when, when it
// comes back, and which agents have none left. The rules of "may be used now" are the worker's own (its account router).

const HOUR = 3_600_000;
/** The makers of our accounts, as people call them. */
export const AI_NAME: Readonly<Record<string, string>> = { codex: 'GPT', claude: 'Claude' };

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

/** `said`: what the worker wrote on the last job it put back for want of an account. `running`: how many it works on now. `done`: when it last finished one. */
export interface AgentQueue extends SeatAgent { said: string | null; running: number; done: Date | null }
/** Readers of one pile: while one of them gets on, the pile does. */
const PILES: ReadonlyArray<{ agents: readonly string[]; name: string; did: string }> = [{ agents: ['refusal-reader-codex', 'refusal-reader-claude'], name: 'Refused answers', did: 'read' }];
/** The account has room, only not for a text of its own maker's. */
const NOT_FOR_THIS = /would run on the writer's own model|of the writer's own make/;
/** `of`: every agent whose work it is. */
export interface StandingQueue { agent: string; of: readonly string[]; name: string; waiting: number; since: Date; why: string }
/**
 * Pure: queues that finish nothing although an account of theirs is free: something else holds them, like work for another
 * account that takes every place. An account counts as free when it has room and the worker's last word is not another one:
 * the worker also keeps shares of the week for other work. (Without a free account it is the account's own alarm.)
 */
export function standingQueues(agents: readonly AgentQueue[], rows: readonly SeatRow[], now: Date, afterMs: number): StandingQueue[] {
  const seats = new Map(rows.map((s) => [s.id, s]));
  const free = (a: AgentQueue, s: SeatRow): boolean => {
    if (s.state !== 'ok' || !usableSeat(s, now)) return false;
    const about = (a.said ?? '').split('; ').find((part) => part.includes(`${s.id}: `));
    return !about || NOT_FOR_THIS.test(about);
  };
  const working = agents.filter((a) => a.status === 'active');
  const piles = [...PILES, ...working.filter((a) => !PILES.some((p) => p.agents.includes(a.slug))).map((a) => ({ agents: [a.slug], name: a.name, did: 'finished' }))];
  return piles.flatMap((pile): StandingQueue[] => {
    const mine = working.filter((a) => pile.agents.includes(a.slug));
    const waits = mine.filter((a) => a.queued > 0 && a.oldest);
    if (!waits.length || mine.some((a) => a.running > 0)) return [];
    const oldest = Math.min(...waits.map((a) => a.oldest!.getTime()));
    const quiet = now.getTime() - Math.max(oldest, ...mine.map((a) => a.done?.getTime() ?? 0));
    if (quiet <= afterMs || !mine.some((a) => seatsOf(a, seats).some((s) => free(a, s)))) return [];
    // Whose account the waiting work needs: of those that it may use and that have no room.
    const makers = [...new Set(waits.flatMap((a) => seatsOf(a, seats).filter((s) => !free(a, s)).map((s) => AI_NAME[s.provider] ?? 'AI')))];
    const why = makers.length ? `they wait for a ${makers.join(' or ')} account` : waits.some((a) => NOT_FOR_THIS.test(a.said ?? '')) ? 'the free account may not take them, and they have no other' : 'although an account is free';
    const hours = Math.floor(quiet / HOUR);
    return [{ agent: pile.agents[0]!, of: pile.agents, name: pile.name, waiting: waits.reduce((n, a) => n + a.queued, 0), since: new Date(oldest), why: `Nothing was ${pile.did} for ${hours} hours, ${why}` }];
  });
}

/** The Fact Checker's GPT accounts, also one that is switched off, the new questions Claude checked alone since GPT's last check, and those that no account could take. */
export interface QuestionsWait { alone: number; waiting: number; oldest: Date | null; seats: Array<Pick<SeatRow, 'id' | 'label' | 'status' | 'reserved_for_people' | 'state'> & { read_at: string | null }> }
export interface GptWait { alone: number; waiting: number; since: string; what: string; todo: string; seats: string[]; names: string[] }
/** The worker reads GPT's use every ten minutes. */
const READ_LATE_MS = 2 * HOUR;
/**
 * Pure: while GPT is away a second Claude checks what Claude wrote, and GPT has to read those questions again. Said when
 * that takes long and does not end by itself. Null too while one account works: one that is only used up fills again.
 */
export function gptWait({ alone, waiting, oldest, seats }: QuestionsWait, now: Date): GptWait | null {
  if (!(alone + waiting) || !oldest || now.getTime() - oldest.getTime() <= LONG_MS) return null;
  const why = seats.map((s) =>
    s.status !== 'active' || s.reserved_for_people ? { what: 'is switched off', todo: 'Switch it on again' }
      : s.state === 'auth' ? { what: 'has lost its login', todo: 'Somebody must log in again on the HQ server' }
        : !s.read_at || now.getTime() - Date.parse(s.read_at) > READ_LATE_MS ? { what: 'does not say how much of it is used', todo: 'Look at the worker and its GPT launcher on the HQ server' }
          : null);
  if (why.includes(null)) return null;
  // Of several the one that needs the least: a login or a launcher before one that somebody switched off on purpose.
  const first = why.find((w) => w!.what !== 'is switched off') ?? why[0] ?? { what: 'is missing', todo: 'Give the Fact Checker one' };
  return { alone, waiting, since: oldest.toISOString(), ...first, seats: seats.map((s) => s.id), names: seats.map((s) => s.label) };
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
