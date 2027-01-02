import { randomBytes, randomInt } from 'node:crypto';
import type { sql } from '../../db/index.js';
import { datoFalsoCalendar } from '../dato-falso/dato-falso.days.js';
import { dayCardsSchema, type DayCards } from '../dato-falso/dato-falso.rules.js';
import {
  DATO_FALSO_CONTENT_LOCK, DF_ORDER, dfCardSchema, dfPlayerKeys, type DfArt, type DfCard, type DfCategory, type DfDifficulty,
} from '../room/games/dato-falso/dato-falso.rules.js';
import { careerOver, careers, countriesOf, FINALS, mayChange, mayMove, mentions, portraitUrl, rulesOut, wonThere, type Career, withoutNamesakes } from './harness.days.careers.js';
import { clubCore, clubNames, countryOf, LEAGUES } from './harness.days.places.js';
import {
  answerSet, clues, daysApart, footballers, isPlayerId, LANGS, mergeClubs, newestRelease, pacer, restClash, seeded, standing, text12, type Clue, type DayMaker, type Held, type Kept, type Footballer, type JudgedItem, type Lang, type MadeDay, type Text12,
} from './harness.days.facts.js';
import type { Unfit } from './harness.wishes.days.js';

// Odd One Out days, made by HQ. A day is ten footballers, each with five claims of one kind (clubs, countries whose
// league he played in, or trophies): four true, one false.
//
//   true   the answer set lists it and his career page agrees; a trophy only when he was still there at the end;
//   false  his career rules it out, his page does not mention it either, and it is likely enough to make one think:
//          a club of the footballers he played with, a trophy of a country he played in.
//
// "Never played there" can stop being true: when a transfer window falls between today and the day it is played, only
// footballers whose career is over are used, and the same goes for trophies and the cup finals.
//
// A footballer the friend and online rooms have a card about is never in a daily (their reveal would help), and the
// wording, crests and flags are those the stored cards already have.

type Db = typeof sql;
export type Kind = Extract<DfCategory, 'clubs' | 'leagues' | 'trophies'>;

/**
 * How strict a day is made. `player`: days before a footballer comes back, `kind`: before he comes back with the same
 * kind of claim (much later with the same false one); `fame`: what each place of the difficulty curve needs; `most`: cards
 * of a kind in a day. When a strict day cannot be made (in summer, with finished careers only) the second one is tried.
 */
interface Strictness { player: number; kind: number; fame: Record<DfDifficulty, readonly [number, number]>; most: Record<Kind, number> }
export const STRICT: Strictness = { player: 14, kind: 60, fame: { easy: [45, 101], medium: [29, 56], hard: [21, 36] }, most: { clubs: 6, leagues: 4, trophies: 2 } };
export const LOOSER: Strictness = { player: 9, kind: 28, fame: { easy: [36, 101], medium: [25, 50], hard: [21, 36] }, most: { clubs: 8, leagues: 5, trophies: 4 } };
const FAKE_REST_DAYS = 2;
/** Before he may have the same false claim again. There are only ten countries to choose from. */
const sameClaimDays = (kind: string): number => (kind === 'leagues' ? 180 : 365);
/** A false club needs this many known footballers of his generation, and this standing. */
const FAKE_PEERS = 4;
const FAKE_STANDING = 24;

export const TROPHIES: Record<string, { name: string; page: RegExp; country: string | null }> = {
  'trophy:uefa-champions-league': { name: 'Champions League', page: /champions league|european cup\b(?! winners)/i, country: null },
  'trophy:uefa-europa-league': { name: 'Europa League', page: /europa league|uefa cup/i, country: null },
  'trophy:premier-league-title': { name: 'Premier League', page: /premier league/i, country: 'gb-eng' },
  'trophy:fa-cup': { name: 'FA Cup', page: /fa cup/i, country: 'gb-eng' },
  'trophy:la-liga-title': { name: 'La Liga', page: /la liga/i, country: 'es' },
  'trophy:copa-del-rey': { name: 'Copa del Rey', page: /copa del rey/i, country: 'es' },
  'trophy:serie-a-title': { name: 'Serie A', page: /s[eé]rie a\b/i, country: 'it' },
  'trophy:coppa-italia': { name: 'Coppa Italia', page: /coppa italia/i, country: 'it' },
  'trophy:bundesliga-title': { name: 'Bundesliga', page: /bundesliga/i, country: 'de' },
  'trophy:dfb-pokal': { name: 'German Cup (DFB-Pokal)', page: /dfb.pokal/i, country: 'de' },
  'trophy:ligue-1-title': { name: 'Ligue 1', page: /ligue 1/i, country: 'fr' },
  'trophy:knvb-cup': { name: 'KNVB Cup (Dutch Cup)', page: /knvb/i, country: 'nl' },
};

/** The reveal line. A list after a colon wherever the language would bend the names or need their gender. */
const LINES: Record<Kind, Record<Lang, (four: string, fake: string) => string>> = {
  clubs: {
    en: (a, x) => `Played for ${a}. Never for ${x}.`, es: (a, x) => `Jugó en ${a}. Nunca en ${x}.`, ka: (a, x) => `თამაშობდა: ${a}. არასდროს: ${x}.`,
    tr: (a, x) => `Oynadığı kulüpler: ${a}. Hiç oynamadığı: ${x}.`, ru: (a, x) => `Играл за: ${a}. Никогда — ${x}.`, pt: (a, x) => `Clubes em que jogou: ${a}. Nunca: ${x}.`,
    de: (a, x) => `Spielte für ${a}. Nie für ${x}.`, fr: (a, x) => `A joué pour ${a}. Jamais pour ${x}.`, el: (a, x) => `Έπαιξε σε: ${a}. Ποτέ: ${x}.`,
    it: (a, x) => `Ha giocato con ${a}. Mai con ${x}.`, id: (a, x) => `Pernah bermain untuk ${a}. Tidak pernah untuk ${x}.`, ar: (a, x) => `أندية لعب لها: ${a}. لم يلعب أبدًا في: ${x}.`,
  },
  leagues: {
    en: (a, x) => `Played league football in ${a}. Never in ${x}.`, es: (a, x) => `Jugó la liga de ${a}. Nunca la de ${x}.`, ka: (a, x) => `ლიგებში თამაშობდა: ${a}. არასდროს: ${x}.`,
    tr: (a, x) => `Lig maçı oynadığı ülkeler: ${a}. Hiç oynamadığı: ${x}.`, ru: (a, x) => `Играл в чемпионатах: ${a}. Никогда — ${x}.`, pt: (a, x) => `Países em cuja liga jogou: ${a}. Nunca: ${x}.`,
    de: (a, x) => `Ligaspiele in diesen Ländern: ${a}. Nie: ${x}.`, fr: (a, x) => `Championnats disputés : ${a}. Jamais : ${x}.`, el: (a, x) => `Έπαιξε στα πρωταθλήματα: ${a}. Ποτέ: ${x}.`,
    it: (a, x) => `Campionati in cui ha giocato: ${a}. Mai: ${x}.`, id: (a, x) => `Pernah bermain di liga ${a}. Tidak pernah di ${x}.`, ar: (a, x) => `لعب في دوريات: ${a}. لم يلعب أبدًا في: ${x}.`,
  },
  trophies: {
    en: (a, x) => `Won ${a}. Never ${x}.`, es: (a, x) => `Ganó ${a}. Nunca ${x}.`, ka: (a, x) => `მოიგო: ${a}. არასდროს: ${x}.`,
    tr: (a, x) => `Kazandıkları: ${a}. Hiç kazanmadığı: ${x}.`, ru: (a, x) => `Выигрывал: ${a}. Никогда — ${x}.`, pt: (a, x) => `Conquistou: ${a}. Nunca: ${x}.`,
    de: (a, x) => `Gewann: ${a}. Nie: ${x}.`, fr: (a, x) => `A remporté : ${a}. Jamais : ${x}.`, el: (a, x) => `Κατέκτησε: ${a}. Ποτέ: ${x}.`,
    it: (a, x) => `Ha vinto: ${a}. Mai: ${x}.`, id: (a, x) => `Menjuarai ${a}. Tidak pernah ${x}.`, ar: (a, x) => `فاز بـ: ${a}. لم يفز أبدًا بـ: ${x}.`,
  },
};
const LAST_AND: Record<Lang, string> = { en: ' and ', es: ' y ', ka: ', ', tr: ', ', ru: ', ', pt: ' e ', de: ' und ', fr: ' et ', el: ', ', it: ' e ', id: ', dan ', ar: '، ' };
const listed = (names: readonly string[], lang: Lang): string => names.slice(0, -1).join(lang === 'ar' ? '، ' : ', ') + LAST_AND[lang] + names.at(-1)!;
/** Pure: the line shown once a card is over, in twelve languages. */
export const revealLine = (kind: Kind, four: readonly Text12[], fake: Text12): Text12 =>
  Object.fromEntries(LANGS.map((lang) => [lang, LINES[kind][lang](listed(four.map((t) => t[lang]), lang), fake[lang])])) as Text12;

export interface Option { label: Text12; art: DfArt }
/** A thing a claim can be about: a club, a country, a trophy. `refs`: its clues in the answer set. */
export interface Topic { key: string; option: Option; refs: string[]; players: ReadonlySet<string>; names: string[]; country: string | null; standing: number }
export interface Shown { day: string; kind: string; pid: string; name: string; fake: string }
export interface Universe {
  people: readonly Footballer[];
  topics: Record<Kind, readonly Topic[]>;
  /** The clues that say "was in the squad" for a trophy: enough to doubt a false claim. */
  squads: ReadonlyMap<string, ReadonlySet<string>>;
  /** Footballers by the decade they were born in. */
  decades: ReadonlyArray<ReadonlySet<string>>;
  /** Cards that were turned down before: a footballer and a kind of claim. */
  avoid?: ReadonlySet<string>;
}

const BIG_COUNTRIES = new Set(LEAGUES.values());
/** Pure: whether "never" is still true on the day it is played, when the card is made on `made`. */
export const settledFor = (kind: Kind, career: Career, made: string, day: string): boolean =>
  (kind === 'trophies' ? careerOver(career, made) || !mayChange(made, day, FINALS) : !mayMove(career, made, day));

/** Pure: a card about him, or null when no good one can be made. */
export function cardAbout(person: Footballer, career: Career, kind: Kind, difficulty: DfDifficulty, made: string, day: string, u: Universe, avoid: ReadonlySet<string>, random: () => number): { card: DfCard; fake: string } | null {
  if (!career.name || !career.portrait || !career.whole || !settledFor(kind, career, made, day)) return null;
  const his = u.topics[kind].filter((t) => t.players.has(person.id));
  const others = u.topics[kind].filter((t) => !t.players.has(person.id));
  const at = new Set(u.topics.leagues.filter((t) => t.players.has(person.id)).map((t) => t.key));
  let agreed: Topic[];
  let fakes: Array<{ topic: Topic; weight: number }>;
  if (kind === 'clubs') {
    agreed = his.filter((t) => mentions(career, t.names, true));
    const generation = u.decades.find((d) => d.has(person.id));
    if (!generation || agreed.length < 4) return null;
    const peers = new Map<string, number>();
    for (const t of others) {
      // River Plate gives itself away beside four European clubs.
      if (t.country !== null && !BIG_COUNTRIES.has(t.country) && !at.has(t.country)) continue;
      if (t.standing < FAKE_STANDING || avoid.has(t.key) || !rulesOut(career, t.refs) || mentions(career, t.names) || mayMove(career, made, day, t.country)) continue;
      const known = [...t.players].filter((p) => generation.has(p));
      if (known.length < FAKE_PEERS) continue;
      const together = known.filter((p) => agreed.some((a) => a.players.has(p))).length;
      peers.set(t.key, together / Math.sqrt(known.length));
    }
    const likely = others.filter((t) => peers.has(t.key)).sort((a, b) => peers.get(b.key)! - peers.get(a.key)! || (a.key < b.key ? -1 : 1));
    fakes = likely.slice(0, difficulty === 'hard' ? 6 : 12).map((topic) => ({ topic, weight: peers.get(topic.key)! }));
  } else if (kind === 'leagues') {
    const played = countriesOf(career);
    if (!played) return null;
    agreed = his.filter((t) => played.has(t.key));
    // The rarer a country is among the true ones, the rarer it is as the false one: else "Scotland" gives itself away.
    const usual: Record<string, number> = { 'gb-eng': 8, es: 6, it: 5, de: 3, fr: 3, pt: 1.5, nl: 1.5, tr: 1.5, be: 0.25, 'gb-sct': 0.05 };
    fakes = others.filter((t) => usual[t.key] !== undefined && !played.has(t.key) && !avoid.has(t.key) && rulesOut(career, t.refs.filter((r) => LEAGUES.has(r)))
      && !t.refs.some((r) => !LEAGUES.has(r) && career.asked.has(r) && !career.never.has(r))).map((topic) => ({ topic, weight: usual[topic.key]! }));
  } else {
    if (career.honours.length === 0) return null;
    const page = (t: Topic) => career.honours.some((h) => TROPHIES[t.key]!.page.test(h));
    agreed = his.filter((t) => wonThere(career, TROPHIES[t.key]!.page, TROPHIES[t.key]!.country));
    fakes = others.filter((t) => (t.country === null || at.has(t.country)) && !avoid.has(t.key) && rulesOut(career, t.refs) && !page(t) && !u.squads.get(t.key)?.has(person.id))
      .map((topic) => ({ topic, weight: 1 }));
  }
  if (agreed.length < 4 || fakes.length === 0) return null;
  // The better known a club is, the likelier it is on the card.
  const four = agreed.map((t) => ({ t, at: t.standing * (0.6 + 0.8 * random()) })).sort((a, b) => b.at - a.at).slice(0, 4).map((x) => x.t);
  if (kind === 'clubs') {
    // The false club comes from a country of the other four, wherever there is a choice: one from elsewhere stands out.
    const lands = new Set(four.map((t) => t.country));
    const close = fakes.filter((f) => lands.has(f.topic.country));
    if (lands.size === 1 || close.length >= 3) fakes = close;
    if (fakes.length === 0) return null;
  }
  let left = random() * fakes.reduce((s, f) => s + f.weight, 0);
  const fake = fakes.find((f) => (left -= f.weight) <= 0)?.topic ?? fakes[0]!.topic;
  const options = [...four, fake].map((topic) => ({ topic, at: random() })).sort((a, b) => a.at - b.at).map((x) => x.topic);
  const card = dfCardSchema.safeParse({
    // Players see the id before they answer, and this code is public: nothing about the card may be worked out from it.
    id: `df-${randomBytes(8).toString('hex')}`, category: kind, difficulty, player: { id: person.id, name: career.name, portrait: portraitUrl(person.id) },
    options: options.map((t) => t.option), fake: options.indexOf(fake),
    explain: revealLine(kind, options.filter((t) => t !== fake).map((t) => t.option.label), fake.option.label),
  });
  // A line too long for the game, or two options that read the same in one language.
  return card.success ? { card: card.data, fake: fake.key } : null;
}

/** Cards a day has already, by their place in it. */
export type KeptCards = ReadonlyMap<number, DfCard>;
/** Pure: the ten cards of a day, or null when too few good ones are left. */
export const pickCards = async (today: string, day: string, u: Universe, careerOf: ReadonlyMap<string, Career>, shown: readonly Shown[], seed: number, kept: KeptCards = new Map(), lowered: () => void = () => {}): Promise<Picked | null> => {
  const strict = await attempts(3, (i) => pick(today, day, u, careerOf, shown, seed + i, STRICT, kept));
  if (strict) return strict;
  const looser = await attempts(9, (i) => pick(today, day, u, careerOf, shown, seed + i, LOOSER, kept));
  if (looser) lowered();
  return looser;
};

/** An unlucky order of kinds can leave no card for the last places; another order may do. */
async function attempts<T>(most: number, make: (i: number) => Promise<T | null>): Promise<T | null> {
  for (let i = 0; i < most; i += 1) { const made = await make(i); if (made) return made; }
  return null;
}

interface Picked { cards: DayCards; shown: Shown[] }
async function pick(today: string, day: string, u: Universe, careerOf: ReadonlyMap<string, Career>, shown: readonly Shown[], seed: number, rule: Strictness, kept: KeptCards): Promise<Picked | null> {
  const random = seeded(seed);
  const turn = pacer();
  const resting = new Map<string, number>();
  const nearest = (key: string, gap: number) => resting.set(key, Math.min(resting.get(key) ?? Infinity, gap));
  const before = new Set<string>();
  for (const s of shown) {
    const gap = Math.abs(daysApart(s.day, day));
    // By id and by name: one man can come from two sources under two ids.
    for (const who of [`id:${s.pid}`, `name:${s.name}`]) { nearest(who, gap); nearest(`${who}|${s.kind}`, gap); if (gap < sameClaimDays(s.kind)) before.add(`${who}|${s.kind}|${s.fake}`); }
    // A false club rests; there are too few countries and trophies for that.
    if (s.kind === 'clubs' && gap <= FAKE_REST_DAYS) nearest(`fake:${s.fake}`, gap);
  }
  const rested = (key: string, days: number) => (resting.get(key) ?? Infinity) >= days;
  const order = u.people.filter((p) => careerOf.has(p.id)).map((p) => ({ p, at: random() })).sort((a, b) => a.at - b.at).map((x) => x.p);
  const left: Record<Kind, number> = { ...rule.most };
  const used = new Set<string>();
  const taken = new Set<string>();
  const fakes = new Set([...resting.keys()].filter((k) => k.startsWith('fake:')).map((k) => k.slice(5)));
  const out: Array<{ card: DfCard; fake: string; pid: string; name: string }> = [];
  const take = (o: (typeof out)[number]) => { used.add(o.pid); taken.add(o.name); fakes.add(o.fake); left[o.card.category as Kind] -= 1; };
  const stay = new Map([...kept].map(([slot, card]) => { const s = shownOf(day, card); return [slot, { card, fake: s.fake, pid: s.pid, name: s.name }] as const; }));
  for (const o of stay.values()) take(o);
  for (const [slot, difficulty] of DF_ORDER.entries()) {
    if (stay.has(slot)) { out[slot] = stay.get(slot)!; continue; }
    const [low, high] = rule.fame[difficulty];
    const last = out.slice(-2).map((o) => o.card.category);
    let made: (typeof out)[number] | null = null;
    // The kinds take turns by chance, weighted by how many of each are left; never three of a kind in a row.
    const kinds = (Object.keys(left) as Kind[]).filter((k) => left[k] > 0 && !(last.length === 2 && last.every((l) => l === k)))
      .map((k) => ({ k, at: random() ** (1 / left[k]) })).sort((a, b) => b.at - a.at).map((x) => x.k);
    for (const kind of kinds) {
      for (const p of order) {
        if (p.fame < low || p.fame >= high || used.has(p.id) || u.avoid?.has(cardKey(p.id, kind))) continue;
        const career = careerOf.get(p.id)!;
        const name = dfPlayerKeys({ player: { id: p.id, name: career.name ?? { en: p.name }, portrait: null } } as never).name;
        const whos = [`id:${p.id}`, `id:${p.pid}`, `name:${name}`];
        if (taken.has(name) || !whos.every((w) => rested(w, rule.player) && rested(`${w}|${kind}`, rule.kind))) continue;
        const again = new Set(u.topics[kind].filter((t) => whos.some((w) => before.has(`${w}|${kind}|${t.key}`))).map((t) => t.key));
        await turn();
        const c = cardAbout(p, career, kind, difficulty, today, day, u, new Set([...fakes, ...again]), random);
        if (c) { made = { ...c, pid: p.id, name }; break; }
      }
      if (made) break;
    }
    if (!made) return null;
    out[slot] = made;
    take(made);
  }
  return { cards: dayCardsSchema.parse({ cards: out.map((o) => o.card) }), shown: out.map((o) => ({ day, kind: o.card.category, pid: o.pid, name: o.name, fake: o.fake })) };
}

/** Pure: what a card has shown, as the rests count it. */
function shownOf(day: string, card: Pick<DfCard, 'category' | 'player' | 'options' | 'fake'>): Shown {
  const { id, name } = dfPlayerKeys(card as never);
  const { label: { en }, art } = card.options[card.fake]!;
  const fake = card.category === 'clubs' ? clubCore(en) : card.category === 'leagues' ? flagOf(art) ?? en : Object.entries(TROPHIES).find(([, t]) => t.name === en)?.[0] ?? en;
  return { day, kind: card.category, pid: id, name, fake };
}
const flagOf = (art: DfArt): string | null => (art.kind === 'flag' ? /\/flags\/([a-z-]+)\.svg$/.exec(art.src)?.[1] ?? null : null);
/** Clubs the stored cards name differently from the answer set. */
const CARD_NAMES: Record<string, string> = { 'bologna 1909': 'bologna', bologna: 'bologna', 'girondins bordeaux': 'bordeaux' };

/** Pure: what claims can be about, with the wording and picture the stored cards already have for it. */
export function topicsOf(lists: readonly Clue[], known: ReadonlyArray<{ kind: string; label: unknown; art: DfArt }>, fame: ReadonlyMap<string, number>): Universe['topics'] {
  const options = { clubs: new Map<string, Option>(), leagues: new Map<string, Option>(), trophies: new Map<string, Option>() };
  for (const k of known) {
    const label = text12(k.label);
    if (!label) continue;
    if (k.kind === 'clubs' && k.art.kind === 'crest') { const core = clubCore(label.en); options.clubs.set(CARD_NAMES[core] ?? core, { label, art: k.art }); }
    const flag = flagOf(k.art);
    if (k.kind === 'leagues' && flag) options.leagues.set(flag, { label, art: k.art });
    if (k.kind === 'trophies') options.trophies.set(label.en, { label, art: k.art });
  }
  const clubs = new Map<string, Topic>();
  const countries = new Map<string, Topic>();
  for (const same of mergeClubs(lists.filter((c) => c.family === 'club'))) {
    const names = clubNames(same.flatMap((c) => [c.ref.replace(/^club[:-](wl-)?/, '').replaceAll('-', ' '), ...(c.label ? [c.label.en] : [])]));
    const key = names.find((n) => options.clubs.has(n));
    if (!key || clubs.has(key)) continue;
    const players = new Set(same.flatMap((c) => [...c.players]));
    clubs.set(key, { key, option: options.clubs.get(key)!, refs: same.map((c) => c.ref), players, names, country: countryOf(same[0]!.ref), standing: standing(players, fame) });
  }
  for (const c of lists.filter((x) => x.family === 'club' || x.family === 'league')) {
    const key = countryOf(c.ref);
    if (!key || !options.leagues.has(key)) continue;
    const at = countries.get(key) ?? { key, option: options.leagues.get(key)!, refs: [] as string[], players: new Set<string>(), names: [], country: key, standing: 1 };
    at.refs.push(c.ref);
    for (const p of c.players) (at.players as Set<string>).add(p);
    countries.set(key, at);
  }
  const trophies = lists.filter((c) => c.family === 'trophy_award' && c.how === 'winning-campaign-appearance' && options.trophies.has(TROPHIES[c.ref]?.name ?? '')).map((c) => ({
    key: c.ref, option: options.trophies.get(TROPHIES[c.ref]!.name)!, refs: [c.ref], players: c.players, names: [], country: TROPHIES[c.ref]!.country, standing: 1,
  }));
  const sorted = (m: Map<string, Topic>) => [...m.values()].sort((a, b) => (a.key < b.key ? -1 : 1));
  return { clubs: sorted(clubs), leagues: sorted(countries), trophies: trophies.sort((a, b) => (a.key < b.key ? -1 : 1)) };
}

/** Footballers read for one day, and for each further one: enough to choose from, never everyone. */
const READ_FIRST = 260;
const READ_MORE = 60;

/** Every claim the cards have a wording and a picture for, the one in most languages first. */
const wordings = (tx: Db) => tx<Array<{ kind: string; label: unknown; art: DfArt }>>`
    SELECT DISTINCT ON (kind, label->>'en') kind, label, art FROM (
      SELECT c->>'category' AS kind, o->'label' AS label, o->'art' AS art
        FROM (SELECT jsonb_array_elements(cards->'cards') AS c FROM dato_falso_days UNION ALL SELECT payload FROM room_pool WHERE game = 'dato_falso') cards
        CROSS JOIN LATERAL jsonb_array_elements(c->'options') AS o WHERE c->>'category' IN ('clubs', 'leagues', 'trophies')) options
     ORDER BY kind, label->>'en', (SELECT count(*) FROM jsonb_object_keys(label)) DESC`;

/** Every card of the stored days: of whom, of which kind, and its false claim. */
const shownCards = async (tx: Db) => (await tx<Array<{ day: string; kind: DfCard['category']; id: string; name: DfCard['player']['name']; fake: string; art: DfArt }>>`
    SELECT d.day::text AS day, c->>'category' AS kind, c->'player'->>'id' AS id, c->'player'->'name' AS name,
           c->'options'->(c->>'fake')::int->'label'->>'en' AS fake, c->'options'->(c->>'fake')::int->'art' AS art
      FROM dato_falso_days d CROSS JOIN LATERAL jsonb_array_elements(d.cards->'cards') AS c`)
  .map((r) => shownOf(r.day, { category: r.kind, player: { id: r.id, name: r.name, portrait: null }, options: [{ label: { en: r.fake }, art: r.art }], fake: 0 } as never));

export async function datoFalsoRows(tx: Db, days: readonly string[], today: string, seedOf: () => number = () => randomInt(0, 0x1_0000_0000), avoid: ReadonlySet<string> = new Set(), kept: Kept = new Map()): Promise<MadeDay[]> {
  const shown = await shownCards(tx);
  const rooms = await tx<Array<{ id: string; name: string }>>`SELECT DISTINCT player_id AS id, player_name AS name FROM dato_falso_ledger WHERE side = 'room'`;
  const inRooms = new Set(rooms.flatMap((r) => [`id:${r.id}`, `name:${r.name}`]));
  const version = await answerSet(tx);
  const people = await footballers(tx, version, await newestRelease(tx), STRICT.fame.hard[0]);
  const fame = new Map(people.map((p) => [p.id, p.fame]));
  const lists = await clues(tx, version, ['club', 'league', 'trophy_award', 'wildcard'], people);
  const topics = topicsOf(lists, await wordings(tx), fame);
  const count = (kind: Kind, id: string) => topics[kind].filter((t) => t.players.has(id)).length;
  const free = people.filter((p) => !inRooms.has(`id:${p.id}`) && !inRooms.has(`id:${p.pid}`) && !inRooms.has(`name:${dfPlayerKeys({ player: { id: p.id, name: { en: p.name }, portrait: null } } as never).name}`)
    && (Object.keys(topics) as Kind[]).some((k) => count(k, p.id) >= 4));
  const u: Universe = {
    people: free, topics, avoid,
    squads: new Map(lists.filter((c) => c.family === 'trophy_award' && c.how !== 'winning-campaign-appearance').map((c) => [c.ref, c.players])),
    decades: lists.filter((c) => c.ref.startsWith('wildcard:born-')).map((c) => c.players),
  };
  const random = seeded(seedOf());
  const some = free.map((p) => ({ p, at: random() })).sort((a, b) => a.at - b.at).slice(0, READ_FIRST + READ_MORE * (days.length - 1)).map((x) => x.p.id);
  const careerOf = withoutNamesakes(await careers(tx, version, some), people, lists);
  // Cards that stay in their day. Known before any day is made: another day must not take their footballers.
  const before = [...shown];
  const stay = new Map(days.map((day) => {
    const k = kept.get(day);
    const cards = k ? dayCardsSchema.parse(k.row.content).cards : [];
    const near = new Set(before.filter((s) => Math.abs(daysApart(s.day, day)) < LOOSER.player).flatMap((s) => [`id:${s.pid}`, `name:${s.name}`]));
    return [day, new Map([...cards.entries()].filter(([, c]) => { const s = shownOf(day, c); return k!.keys.has(cardKey(c.player.id, c.category)) && [`id:${s.pid}`, `name:${s.name}`].every((w) => !inRooms.has(w) && !near.has(w)); }))] as const;
  }));
  for (const [day, cards] of stay) for (const c of cards.values()) shown.push(shownOf(day, c));
  const out: MadeDay[] = [];
  const turn = pacer();
  for (const day of days) {
    await turn();
    let weak: string | undefined;
    const made = await pickCards(today, day, u, careerOf, shown, seedOf(), stay.get(day), () => { weak = 'no strict day could be made, the looser rules were used'; });
    if (!made) continue;
    shown.push(...made.shown.filter((_, slot) => !stay.get(day)!.has(slot)));
    // Players see the version too, so it is no hash of the answers.
    out.push({ day, number: datoFalsoCalendar.dayNumber(day), contentVersion: randomInt(1, 0xffff_ffff), content: made.cards, ...(weak && { weak }) });
  }
  return out;
}

/** The cards of a stored day go into the ledger that keeps the dailies and the rooms apart. */
async function writeLedger(tx: Db, row: MadeDay): Promise<void> {
  const cards = (row.content as DayCards).cards;
  const keys = cards.map(dfPlayerKeys);
  await tx`
    INSERT INTO dato_falso_ledger (side, card_id, player_id, player_name, day)
    SELECT 'daily', c, p, n, ${row.day}::date FROM unnest(${tx.array(cards.map((c) => c.id))}::text[], ${tx.array(keys.map((k) => k.id))}::text[], ${tx.array(keys.map((k) => k.name))}::text[]) AS x(c, p, n)
    ON CONFLICT DO NOTHING`;
}

const cardKey = (id: string, kind: string): string => `${id}|${kind}`;
const cardItems = async (_tx: Db, rows: ReadonlyArray<{ content: object }>): Promise<JudgedItem[][]> => rows.map((r) => dayCardsSchema.parse(r.content).cards.map((c) => ({
  key: cardKey(c.player.id, c.category),
  text: `[${c.category}, ${c.difficulty}] ${c.player.name.en} | ${c.options.map((o, i) => `${i === c.fake ? '*' : ''}${o.label.en}`).join(' / ')}`,
})));

/** Pure: whether a claim about a footballer is true, by the answer set and by his career page together. Null: nothing sure can be said. `squads`: who was in the squad when a trophy was won. */
export function claimIs(kind: Kind, t: Pick<Topic, 'key' | 'refs' | 'players' | 'names'>, id: string, career: Career, squads: ReadonlyMap<string, ReadonlySet<string>>): boolean | null {
  const played = kind === 'leagues' ? countriesOf(career) : null;
  const onPage = kind === 'clubs' ? mentions(career, t.names) : kind === 'leagues' ? !played || played.has(t.key) : career.honours.length === 0 || career.honours.some((h) => TROPHIES[t.key]!.page.test(h));
  const surely = kind === 'clubs' ? mentions(career, t.names, true) : kind === 'leagues' ? !!played?.has(t.key) : wonThere(career, TROPHIES[t.key]!.page, TROPHIES[t.key]!.country);
  if (t.players.has(id)) return surely ? true : null;
  // A club of that country he may have been at, by a clue nobody ruled out: then the league is not sure either.
  const unsure = kind === 'leagues' && t.refs.some((r) => !LEAGUES.has(r) && career.asked.has(r) && !career.never.has(r));
  return career.whole && !unsure && !onPage && !squads.get(t.key)?.has(id) && rulesOut(career, kind === 'leagues' ? t.refs.filter((r) => LEAGUES.has(r)) : t.refs) ? false : null;
}

/** False claims that turned out true, and true ones the footballer's career rules out. Both what the answer set lists and what the page says count here. */
async function wrongNow(tx: Db, rows: ReadonlyArray<{ day: string; content: object }>): Promise<Held> {
  const days = rows.map((r) => ({ day: r.day, cards: dayCardsSchema.parse(r.content).cards }));
  const version = await answerSet(tx);
  const known = await footballers(tx, version, await newestRelease(tx), STRICT.fame.hard[0]);
  const idOf = new Map(known.flatMap((p) => [[p.pid, p.id], [p.id, p.id]] as const));
  const playerOf = (c: DfCard) => idOf.get(c.player.id) ?? c.player.id;
  const have = new Set(known.map((p) => p.id));
  const others = new Map(days.flatMap((d) => d.cards.map((c) => [playerOf(c), c.player.name.en] as const)).filter(([id]) => isPlayerId(id) && !have.has(id)));
  const people = [...known, ...[...others].map(([id, name]) => ({ id, pid: id, name, fame: 0 }))];
  const lists = await clues(tx, version, ['club', 'league', 'trophy_award'], people);
  const topics = topicsOf(lists, await wordings(tx), new Map(people.map((p) => [p.id, p.fame])));
  const squads = new Map(lists.filter((c) => c.family === 'trophy_award' && c.how !== 'winning-campaign-appearance').map((c) => [c.ref, c.players]));
  const careerOf = withoutNamesakes(await careers(tx, version, [...new Set(days.flatMap((d) => d.cards.map(playerOf)))].filter(isPlayerId)), people, lists);
  const unseen = new Set<object>();
  const found = new Map(days.flatMap(({ day, cards }) => {
    const wrong = cards.flatMap((c) => {
      const kind = c.category as Kind;
      const career = careerOf.get(playerOf(c));
      if (!career || !Object.hasOwn(topics, kind)) { unseen.add(c); return []; }
      return c.options.flatMap((o, i) => {
        const topic = topics[kind].find((t) => t.option.label.en === o.label.en);
        const is = topic ? claimIs(kind, topic, playerOf(c), career, squads) : null;
        // One given as true that the answer set lists is as sure as it gets.
        if (is === null && (i === c.fake || !topic?.players.has(playerOf(c)))) unseen.add(c);
        if (i === c.fake && is === true) return [`${c.player.name.en}: “${o.label.en}” is given as the false one, but it is true`];
        return i !== c.fake && is === false ? [`${c.player.name.en}: “${o.label.en}” is given as true, but the career page rules it out`] : [];
      });
    });
    return wrong.length ? [[day, wrong] as const] : [];
  }));
  return { wrong: found, unseen: unseen.size };
}

/** The footballers of the stored days, by id and by name, and each with the kind of his card, as the maker looks at them. */
async function unfit(tx: Db): Promise<Unfit> {
  const rows = await tx<Array<{ day: string; pid: string; name: string }>>`SELECT DISTINCT day::text AS day, player_id AS pid, player_name AS name FROM dato_falso_ledger WHERE side = 'daily' AND day IS NOT NULL`;
  return restClash([
    ...rows.flatMap((r) => [`id:${r.pid}`, `name:${r.name}`].map((key) => ({ day: r.day, key, never: LOOSER.player, rest: STRICT.player }))),
    ...(await shownCards(tx)).flatMap((c) => [`id:${c.pid}|${c.kind}`, `name:${c.name}|${c.kind}`].map((key) => ({ day: c.day, key, never: LOOSER.kind, rest: STRICT.kind }))),
  ]);
}

export const DATO_FALSO: DayMaker = {
  label: 'Odd One Out', table: 'dato_falso_days', column: 'cards', ahead: 30, calendar: datoFalsoCalendar, lock: DATO_FALSO_CONTENT_LOCK, rooms: { table: 'room_pool', game: 'dato_falso' }, rows: datoFalsoRows, items: cardItems, wrongNow, unfit, stored: writeLedger,
  moved: async (tx, from, to) => {
    await tx`UPDATE dato_falso_ledger SET day = CASE WHEN day = ${from}::date THEN ${to}::date ELSE ${from}::date END WHERE side = 'daily' AND day IN (${from}::date, ${to}::date)`;
  },
};
