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

/** `said`: what the worker wrote lately on the last job it put back for want of an account; null: nothing, or too long ago to count. `running`: how many it works on now. `done`: when it last finished one. */
export interface AgentQueue extends SeatAgent { said: string | null; running: number; done: Date | null }
/** Readers of one pile: said together, in one line. */
const PILES: ReadonlyArray<{ agents: readonly string[]; name: string; did: string }> = [{ agents: ['refusal-reader-codex', 'refusal-reader-claude'], name: 'Refused answers', did: 'read' }];
/** The account has room, only not for a text of its own maker's. */
const NOT_FOR_THIS = /would run on the writer's own model|of the writer's own make/;
/** `of`: the agents it is said of. */
export interface StandingQueue { agent: string; of: readonly string[]; name: string; waiting: number; since: Date; why: string }
/**
 * Pure: queues that finish nothing although an account is free. Each agent for itself: work of its own, room on an account,
 * and nothing done. And a pile of several readers: what waits is all for one without an account, and the other stands idle
 * beside it. An account counts as free when it has room and the worker's last word is not another one: the worker also keeps
 * shares of the week for other work. (Without a free account it is the account's own alarm.)
 */
export function standingQueues(agents: readonly AgentQueue[], rows: readonly SeatRow[], now: Date, afterMs: number): StandingQueue[] {
  const seats = new Map(rows.map((s) => [s.id, s]));
  const wordOn = (a: AgentQueue, s: SeatRow) => (a.said ?? '').split('; ').find((part) => part.includes(`${s.id}: `)) ?? '';
  const free = (a: AgentQueue, s: SeatRow): boolean => s.state === 'ok' && usableSeat(s, now) && (!wordOn(a, s) || NOT_FOR_THIS.test(wordOn(a, s)));
  const roomy = (a: AgentQueue) => seatsOf(a, seats).some((s) => free(a, s));
  /** It has room, but not for what it was given. */
  const barred = (a: AgentQueue) => a.queued > 0 && roomy(a) && seatsOf(a, seats).filter((s) => free(a, s)).every((s) => NOT_FOR_THIS.test(wordOn(a, s)));
  const quiet = (a: AgentQueue) => (a.running > 0 ? 0 : now.getTime() - Math.max(a.queued > 0 ? a.oldest?.getTime() ?? 0 : 0, a.done?.getTime() ?? 0));
  const waits = (a: AgentQueue) => a.queued > 0 && a.oldest !== null;
  /** Of the accounts it may use: the makers of those that have no room. */
  const full = (list: readonly AgentQueue[]) => [...new Set(list.flatMap((a) => seatsOf(a, seats).filter((s) => !free(a, s)).map((s) => AI_NAME[s.provider] ?? 'AI')))];
  const forHours = (ms: number) => `for ${Math.floor(ms / HOUR)} hours`;
  const line = (name: string, of: readonly AgentQueue[], why: string): StandingQueue => {
    const waiting = of.filter(waits);
    return { agent: of[0]!.slug, of: of.map((a) => a.slug), name, waiting: waiting.reduce((n, a) => n + a.queued, 0), since: new Date(Math.min(...waiting.map((a) => a.oldest!.getTime()))), why };
  };
  const working = agents.filter((a) => a.status === 'active');
  const stands = (a: AgentQueue) => waits(a) && quiet(a) > afterMs && roomy(a);
  const reason = (a: AgentQueue, account: string) => (!barred(a) ? `although ${account} is free` : full([a]).length ? `they wait for a ${full([a]).join(' or ')} account` : 'the free account may not take them, and they have no other');

  const piles = PILES.flatMap((pile): StandingQueue[] => {
    const mine = pile.agents.flatMap((slug) => working.filter((a) => a.slug === slug));
    const stuck = mine.filter((a) => waits(a) && !roomy(a));
    const idle = mine.filter((a) => roomy(a) && (!waits(a) || barred(a)));
    if (stuck.length && idle.length && stuck.length + idle.length === mine.length && mine.every((a) => quiet(a) > afterMs)) {
      return [line(pile.name, mine, `Nothing was ${pile.did} ${forHours(Math.min(...mine.map(quiet)))}, they wait for a ${full(stuck).join(' or ')} account`)];
    }
    const still = mine.filter(stands);
    return still.length ? [line(pile.name, still, still.map((a) => `${AI_NAME[a.provider] ?? a.name} has ${pile.did} nothing ${forHours(quiet(a))}, ${reason(a, 'its account')}`).join('. '))] : [];
  });
  const alone = working.filter((a) => !PILES.some((p) => p.agents.includes(a.slug)) && stands(a));
  return [...piles, ...alone.map((a) => line(a.name, [a], `Nothing was finished ${forHours(quiet(a))}, ${reason(a, 'an account')}`))];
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
