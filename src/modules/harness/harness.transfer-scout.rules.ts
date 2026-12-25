import { z } from 'zod';

// The Transfer Scout, without its database: when it reads, what counts as confirmed, when two reports are one move, and
// whom it asks about. The agent's side is in the workers' repository.

/** The groups of sites, one job each; the worker knows which sites. */
export const BEATS = ['england', 'south', 'north', 'world'] as const;
export type Beat = (typeof BEATS)[number];
export const BEAT_NAMES: Readonly<Record<Beat, string>> = { england: 'England, Scotland and the big sites', south: 'Italy, Spain, Portugal', north: 'France, Germany, Netherlands, Belgium, Turkey', world: 'Argentina, Brazil, United States, Saudi Arabia' };

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Tbilisi is UTC+4 all year. */
const local = (now: Date) => new Date(now.getTime() + 4 * HOUR);
export const dayOf = (now: Date): string => local(now).toISOString().slice(0, 10);
/** 2026 is 2026/27. The football database turns its page on 1 July. */
export const seasonOf = (now: Date): number => { const d = local(now); return d.getUTCFullYear() - (d.getUTCMonth() < 6 ? 1 : 0); };
/** The season a move of today is for: who signs in June plays for the club from the next one. */
export const signsFor = (now: Date): number => { const d = local(now); return d.getUTCFullYear() - (d.getUTCMonth() < 5 ? 1 : 0); };

/** While clubs may sign: the winter window with the days of announcements before it, and the summer one with the late leagues. */
export function windowOpen(now: Date): boolean {
  const md = dayOf(now).slice(5);
  return md >= '12-20' || md <= '02-10' || (md >= '06-01' && md <= '09-15');
}
const FROM_HOUR = 7;
/** The groups whose turn it is: `perDay` times between seven in the morning and midnight, twice at most between windows. */
export function beatsDue(last: ReadonlyMap<string, { at: Date; /** Times read since midnight. */ today: number }>, perDay: number, now: Date): Beat[] {
  const times = windowOpen(now) ? perDay : Math.min(perDay, 2);
  if (times <= 0 || local(now).getUTCHours() < FROM_HOUR) return [];
  // Half an hour less than the whole gap: the clock ticks every half hour.
  const gap = ((24 - FROM_HOUR) / times) * HOUR - HOUR / 2;
  return BEATS.filter((b) => { const l = last.get(b); return !l || (l.today < times && now.getTime() - l.at.getTime() >= gap); });
}
/** From where a group reads on: two days before it was last read, since a page is often a day late; ten days at the first time. */
export const readFrom = (last: Date | undefined, now: Date): string => dayOf(new Date(Math.max(last ? last.getTime() - 2 * DAY : 0, now.getTime() - 10 * DAY)));

const LETTERS: Record<string, string> = { ø: 'o', ł: 'l', đ: 'd', ð: 'd', ß: 'ss', æ: 'ae', œ: 'oe', ı: 'i', þ: 'th' };
export const plain = (s: string): string => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[øłđðßæœıþ]/g, (c) => LETTERS[c]!).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
/** Written or left out as one likes: "FC Barcelona", "Al-Nassr". */
const AROUND = new Set('fc cf ac as sc afc ssc us ud cd sd rc sv vfl vfb tsv bsc fk sk bk if ca club de del la el le los the of and al calcio football futbol clube futebol'.split(' '));
const clubWords = (club: string): string[] => { const all = plain(club).split(' ').filter(Boolean); const own = all.filter((w) => !AROUND.has(w)); return own.length ? own : all; };
/** One name inside the other, and still two clubs. */
const APART = new Set(['paris|paris saint germain', 'paris|paris sg', 'dundee|dundee united', 'milan|inter milan', 'independiente|independiente rivadavia', 'brugge|cercle brugge', 'bruges|cercle bruges']);
const COUNTRY: Record<string, string> = { usa: 'united states', us: 'united states', turkiye: 'turkey', holland: 'netherlands', 'the netherlands': 'netherlands', uk: '', 'united kingdom': '', 'great britain': '',
  // Clubs of these play in the other's league, and papers write either.
  monaco: 'france', wales: 'england', canada: 'united states', 'republic of ireland': 'ireland' };
export const countryOf = (name: string): string => { const p = plain(name); return COUNTRY[p] ?? p; };

export interface Source { site: string; url: string; /** A club on its own site, a league or a federation. */ official: boolean; /** A newsroom whose word counts next to another one's. */ counts: boolean }
export type MoveKind = 'move' | 'loan' | 'back';
export interface FoundMove { name: string; /** Year of birth, when a page gave it. */ born: number | null; from: string; fromIn: string; to: string; toIn: string; kind: MoveKind; day: string | null; sources: Source[] }
export interface NewsRow { id: string; key: string; name: string; born: number | null; from_club: string; from_country: string; to_club: string; to_country: string; kind: MoveKind; day: string | null; sources: Source[]; state: 'one_site' | 'confirmed'; first_seen: Date }

/** One a season: a man can come to a club again another year. */
export const moveKey = (name: string, club: string, country: string, now: Date): string => `${signsFor(now)}|${plain(name)}|${clubWords(club).join(' ')}|${countryOf(country)}`.slice(0, 300);

type Alike = 'same' | 'like' | null;
function clubs(a: string, aIn: string, b: string, bIn: string): Alike {
  const [x, y] = [countryOf(aIn), countryOf(bIn)];
  if (x && y && x !== y) return null;
  const [p, q] = [clubWords(a), clubWords(b)].sort((m, n) => m.length - n.length) as [string[], string[]];
  if (!p.length || !p.every((w) => q.includes(w))) return null;
  if (p.length === q.length) return 'same';
  return APART.has(`${p.join(' ')}|${q.join(' ')}`) ? null : 'like';
}
/** "O. Brindle", "Brindle" and "Alex Moss" may be Ollo Brindle and Alexander Moss; Ollo and Orin Brindle are two men. */
function men(a: string, b: string): Alike {
  const [x, y] = [a, b].map((n) => { const w = plain(n).split(' '); return w.length > 1 && /^(jr|junior|sr)$/.test(w.at(-1)!) ? w.slice(0, -1) : w; }) as [string[], string[]];
  if (x.join(' ') === y.join(' ')) return 'same';
  if (x.at(-1) !== y.at(-1)) return null;
  if (x.length === 1 || y.length === 1) return 'like';
  const [p, q] = [x[0]!, y[0]!].sort((m, n) => m.length - n.length) as [string, string];
  return q.startsWith(p) && (p.length === 1 || p.length > 2) ? 'like' : null;
}
interface Told { name: string; from: string; fromIn: string; to: string; toIn: string; born: number | null }
/** Two reports of one move. When the name or the club is only like the other's, the club he left has to fit too. */
export function sameMove(a: Told, b: Told): Alike {
  if (a.born && b.born && Math.abs(a.born - b.born) > 1) return null;
  const [man, club] = [men(a.name, b.name), clubs(a.to, a.toIn, b.to, b.toIn)];
  if (!man || !club) return null;
  if (man === 'same' && club === 'same') return 'same';
  return !a.from || !b.from || clubs(a.from, a.fromIn, b.from, b.fromIn) ? 'like' : null;
}
/** A club, a league or a federation says so itself, or two newsrooms do. */
export const confirmed = (sources: readonly Source[]): boolean => sources.some((s) => s.official) || new Set(sources.filter((s) => s.counts).map((s) => s.site)).size > 1;
const MOST_SOURCES = 6;
const joined = (a: readonly Source[], b: readonly Source[]): Source[] => {
  const by = new Map(a.map((s) => [s.site, s]));
  for (const s of b) if (!by.has(s.site) || (s.official && !by.get(s.site)!.official)) by.set(s.site, s);
  return [...by.values()].sort((x, y) => Number(y.official) - Number(x.official) || Number(y.counts) - Number(x.counts)).slice(0, MOST_SOURCES);
};

export interface NewsChange extends FoundMove { id: string | null; key: string; confirmed: boolean; wasConfirmed: boolean }
/** Older news than this is an old page, not a move of now. */
const OLD = 21 * DAY;
/** The one that is surely the same; else the only one that is like it. Two that are like it: nobody can tell, so it stands alone. */
function twin<T extends Told>(all: readonly T[], f: Told): T | undefined {
  const near = all.map((x) => ({ x, how: sameMove(x, f) })).filter((c) => c.how);
  const same = near.filter((c) => c.how === 'same');
  return same.length ? same[0]!.x : near.length === 1 ? near[0]!.x : undefined;
}
/** What a round brought, put together with what is there: new moves, and moves that got another page. The words of the first report stay. */
export function takeIn(rows: readonly NewsRow[], found: readonly FoundMove[], now: Date): NewsChange[] {
  const today = dayOf(now);
  const known: NewsChange[] = rows.map((r) => ({
    id: r.id, key: r.key, name: r.name, born: r.born, from: r.from_club, fromIn: r.from_country, to: r.to_club, toIn: r.to_country, kind: r.kind, day: r.day, sources: r.sources, confirmed: r.state === 'confirmed', wasConfirmed: r.state === 'confirmed',
  }));
  const changed = new Set<NewsChange>();
  for (const f of found) {
    if (f.day && f.day < dayOf(new Date(now.getTime() - OLD))) continue;
    // A day after today is the start of a contract, or a slip.
    const day = f.day && f.day <= today ? f.day : null;
    let c = twin(known, f);
    if (!c) {
      const plainKey = moveKey(f.name, f.to, f.toIn, now);
      // Another man of the same name went to the same club: with the plain key one would be written over the other.
      const key = known.some((x) => x.key === plainKey) ? `${plainKey}|${f.born ?? ''}|${clubWords(f.from).join(' ')}`.slice(0, 300) : plainKey;
      // (The same two again, too alike to tell whose news it is: left alone rather than given to the wrong one.)
      if (known.some((x) => x.key === key)) continue;
      c = { ...f, id: null, key, day, sources: [], confirmed: false, wasConfirmed: false };
      known.push(c);
    }
    c.from ||= f.from;
    c.fromIn ||= f.fromIn;
    c.toIn ||= f.toIn;
    c.born ??= f.born;
    c.day ??= day;
    c.sources = joined(c.sources, f.sources);
    c.confirmed ||= confirmed(c.sources);
    changed.add(c);
  }
  return [...changed];
}

// ── has he played? ─────────────────────────────────────────────────────────

export type Said = 'yes' | 'no' | 'unsure';
export interface Reading { played: Said; model: string; at: Date }
/** A "no" or "not sure" is asked again after this. */
const AGAIN = 4 * DAY;
/** Whose turn it is with this footballer: two readers have to see him play, and the second one is asked only after a yes. */
export function readerDue(first: Reading | null, second: Reading | null, now: Date): 'first' | 'second' | null {
  const old = (r: Reading) => now.getTime() - r.at.getTime() >= AGAIN;
  if (!first) return 'first';
  if (first.played !== 'yes') return old(first) ? 'first' : null;
  if (!second) return 'second';
  return second.played === 'yes' || !old(second) ? null : 'second';
}
/** At night: last evening's matches are written about by then, and the football database takes the proofs at eight. Not in summer, before the leagues play. */
export const askHours = (now: Date): boolean => { const h = local(now).getUTCHours(); const md = dayOf(now).slice(5); return h >= 2 && h < 7 && !(md >= '06-05' && md < '08-10'); };

// ── what the agents hand in ────────────────────────────────────────────────

const line = (max: number) => z.string().trim().max(max);
const sourceSchema = z.object({ site: line(120).min(3), url: line(700).url(), official: z.boolean(), counts: z.boolean().catch(false) });
const foundSchema = z.object({
  name: line(120).min(2), born: z.number().int().min(1950).max(2030).nullable().catch(null), from: line(120).catch(''), fromIn: line(60).catch(''), to: line(120).min(2), toIn: line(60).catch(''),
   kind: z.enum(['move', 'loan', 'back']), day: z.string().date().nullable().catch(null), sources: z.array(sourceSchema).min(1).max(10),
});
export const newsAnswerSchema = z.object({ model: z.string().catch(''), moves: z.array(z.unknown()).max(400), read: z.array(line(120)).max(60).catch([]), unproven: z.number().int().catch(0) })
  .transform((a) => ({ ...a, moves: a.moves.flatMap((m): FoundMove[] => { const r = foundSchema.safeParse(m); return r.success ? [r.data] : []; }) }));
const said = z.enum(['yes', 'no', 'unsure']);
const playedSchema = z.object({ id: line(80).min(3), played: said, league: said, match: line(300).catch(''), url: line(700).catch('') });
export const playedAnswerSchema = z.object({ model: z.string().catch(''), answers: z.array(z.unknown()).max(100) })
  .transform((a) => ({ ...a, answers: a.answers.flatMap((m): Array<z.infer<typeof playedSchema>> => { const r = playedSchema.safeParse(m); return r.success ? [r.data] : []; }) }));
