import { NameHolders } from '../../core/name-holders.js';
import { letterCount, PackedTexts } from '../../core/packed-texts.js';
import { config } from '../../core/config.js';
import { finishIndex, inSlices, loadIndex, sortedByText, sortedRuns } from '../../core/index-build.js';
import { currentFootballerNames, namesPending, namesSomeoneElseThan, scriptOf, type FootballerNames } from '../footballers/footballers.names.js';
import { eachOnce, everyRecord, MISSPELT_MIN_FAME } from '../footballers/footballers.universe.js';
import { EarIndex, earFor, isGeorgian } from '../name-reader/name-ear.js';
import { farApart, farTeam, lettersOf, namedInPlace, nameList, nearestListed, namesReady, prepareNames, prepareSpellings, readName, readPartOfOne, spellingsReady, type NameEntry, type NameList } from '../name-reader/name-reader.js';
import { aliasKey, currentTeamNames, isOtherSide, isTeamName, nameKey, spokenWords, teamWords, type TeamNames } from '../name-reader/name-teams.js';
import { boundedTypoDistance, normalizeAnswer } from '../name-reader/name-text.js';
import { isArabicText, normalizeNameArabic, isCyrillicText, isGreekText, normalizeName as normalizeLatin, normalizeNameCyrillic, normalizeNameGreek, normalizeTyped, surnameOf as surnameOfLatin, surnameOfCyrillicKey, surnameOfGreekKey, surnameOfKey as surnameOfLatinKey, typoBudget, withinEdits, withinOneEdit } from '../footballers/footballers.text.js';

/**
 * Who a typed text means, decided against every entity of one kind and never against a hidden list: every verdict a
 * player can observe apart from "right" and "wrong" is then the same whatever the list holds (no answer oracle).
 * Bumped whenever a change could identify the same text differently; content records the version it was validated with.
 */
export const TENABLE_MATCHER_VERSION = 1;
/** Bumped with the judge (not the matcher): gap contexts carry it, so misses recorded under an older judge stay apart. */
export const TENABLE_JUDGE_VERSION = 11;

export const ENTITY_KINDS = ['player', 'manager', 'club', 'nation'] as const;
export type EntityKind = (typeof ENTITY_KINDS)[number];

export interface TenableEntity {
  eid: string;
  name: string;
  /** The name the entity is known by ("Messi", "Barça"). */
  known: string;
  /** 0–100, from the release: orders suggestions and decides which holder a shared name means. */
  fame: number;
  aliases: readonly string[];
  /** Every record of this footballer when the release holds him more than once (himself included). */
  records?: readonly string[];
  /** Tells namesakes apart in suggestions ("ARG · 1987"). */
  qualifier: string | null;
}

export type Identity = { kind: 'entity'; eid: string } | { kind: 'ambiguous' } | { kind: 'unknown' };
export interface Suggestion { eid: string; label: string; qualifier: string | null }

/** A shared name means its best-known holder only when that one is well known and every other holder is far less so. */
export const DOMINANT_MIN_FAME = 40;
export const DOMINANT_RATIO = 0.5;
/** Words that never identify anyone on their own. */
const PARTICLES = new Set(['de', 'da', 'do', 'dos', 'das', 'del', 'della', 'di', 'van', 'von', 'der', 'den', 'el', 'al', 'la', 'le', 'los', 'las', 'bin', 'ben', 'mac', 'mc', 'st', 'y', 'e', 'fc', 'cf', 'sc', 'ac', 'cd', 'club']);
/** The same words as Russian media write them (in the compared form: й is и). */
const PARTICLES_CYRILLIC = new Set(['де', 'да', 'ду', 'дус', 'дас', 'дель', 'делла', 'ди', 'ван', 'фон', 'дер', 'ден', 'эль', 'аль', 'ла', 'ле', 'лос', 'лас', 'бин', 'бен', 'мак', 'сент', 'и', 'фк', 'ск', 'клуб', 'сборная']);
/** And as Greek media write them (in the compared form: no accents, σ for ς). */
const PARTICLES_GREEK = new Set([
  'ντε', 'ντα', 'ντο', 'ντου', 'ντοσ', 'ντουσ', 'ντασ', 'ντελ', 'ντελα', 'ντελλα', 'ντι', 'βαν', 'φον', 'ντερ', 'ντεν', 'ελ', 'αλ', 'λα', 'λε',
  'λοσ', 'λασ', 'μπιν', 'μπεν', 'μακ', 'σεντ', 'και', 'φκ', 'παε', 'κλαμπ', 'ομαδα', 'εθνικη',
]);

/**
 * Words a club or a national team is written with that name no team on their own ("FC Vellmora", "Lissandra Football
 * Club", "équipe de Vestria de football"). Dropped only when the whole text names nothing.
 */
const TEAM_FILLER = new Set([
  'fc', 'cf', 'sc', 'sk', 'ac', 'afc', 'cd', 'cp', 'sv', 'fk', 'nk', 'bk', 'jk', 'ks', 'sd', 'ud', 'rc', 'rcd', 'cs', 'if', 'ik', 'ifk', 'bsc',
  'vfb', 'vfl', 'tsv', 'ssc', 'as', 'us', 'ss', 'spor', 'football', 'futbol', 'futebol', 'fussball', 'calcio', 'soccer', 'club', 'clube', 'klub',
  'kulubu', 'team', 'national', 'nacional', 'men', 'mens', 'selecao', 'seleccion', 'equipe', 'association', 'de', 'of', 'the', 'la', 'el', 'du',
  'da', 'do',
]);
const TEAM_KINDS: ReadonlySet<EntityKind> = new Set(['club', 'nation']);

/**
 * A typo near several entities is read against the list only when it is long enough that its near spellings are
 * genuinely one name misspelt: short surnames (dense in Georgian transliteration) sit within a typo of many people.
 * Letters, spaces ignored. A typo in another script never is: transliterations put many names within a letter or two.
 */
export const TYPO_READ_MIN = { latin: 7, other: Infinity, singleWordLatin: 7, singleWordOther: Infinity } as const;
const LATIN_ONLY = /^[a-z0-9 ]+$/;
function typoReadable(key: string): boolean {
  const letters = compact(key).length;
  const latin = LATIN_ONLY.test(key);
  const single = !key.includes(' ');
  // An initial or a cut-off word ("kelvaro m") narrows nothing: it is an unfinished name, not a typo.
  if (key.split(' ').some((word) => word.length < 3)) return false;
  return letters >= (latin ? TYPO_READ_MIN.latin : TYPO_READ_MIN.other)
    && (!single || letters >= (latin ? TYPO_READ_MIN.singleWordLatin : TYPO_READ_MIN.singleWordOther));
}

/** How names are compared: the Latin alphabet (every list's own names), Cyrillic (Russian names) or Greek (Greek names). */
export type DirectoryAlphabet = 'latin' | 'cyrillic' | 'greek' | 'arabic';
/** `surname` reads a normalised name. */
const ALPHABETS = {
  latin: { normalize: normalizeLatin, surname: surnameOfLatinKey, particles: PARTICLES },
  cyrillic: { normalize: normalizeNameCyrillic, surname: surnameOfCyrillicKey, particles: PARTICLES_CYRILLIC },
  arabic: { normalize: normalizeNameArabic, surname: (key: string) => key.slice(key.lastIndexOf(' ') + 1), particles: new Set(['بن','ابن','ال','نادي','منتخب','دي','دو','دا','فان','فون']) },
  greek: { normalize: normalizeNameGreek, surname: surnameOfGreekKey, particles: PARTICLES_GREEK },
} as const;
const MIN_WORD = 3;
/** A person whose whole name is this short ("Zú") is found by it, typed just so: never by an alias, a surname or a slip. */
const SHORTEST_NAME = 2;
/** Of the footballers only a known one is: among the little-known ones two letters are mostly initials that stand for a name. */
const SHORTEST_MIN_FAME = 20;
export const SUGGEST_MIN = 2;
export const SUGGEST_MAX = 40;
export const SUGGEST_LIMIT = 8;
const IDENTITY_CACHE = 5_000;
/** Queries up to this long are answered from a table built with the directory (a short prefix matches thousands of names). */
const SHORT_PREFIX = 3;

export interface Directory {
  kind: EntityKind;
  releaseId: string;
  size: number;
  entity(eid: string): TenableEntity | undefined;
  /** All of them, best known first. */
  entities?(): readonly TenableEntity[];
  identify(text: string): Identity;
  suggest(query: string, limit?: number): Suggestion[];
  /** Every entity whose own name is this text (normalised): the label a suggestion or an answer shows it by. */
  named(text: string): readonly string[];
  /** Every key the matcher reads an answer by: whole names, compact forms, surnames and one-word names. */
  identifyingKeys(): string[];
  /** The release under its Russian names (every entity of it), when the release has them. */
  russian?: Directory;
  /** The same under its Greek names. */
  greek?: Directory;
  arabic?: Directory;
  /** Diagnostics only (never scoring): who an ambiguous text could be, best known first, at most 10. */
  candidates?(text: string): string[];
  /** Everyone who holds this exact name, word or compact form (not typos): the namesakes `onBoard` chooses between. */
  namesakes(text: string): readonly string[];
  /** A typo near several entities (no exact holder): all of them, best known first. Empty otherwise. */
  nearby(text: string): readonly string[];
  /**
   * Everyone whose name, known name or an alias ends with this word (normalised) as its last word, indexed or not. Darts
   * only; built on first use (the directory loader warms it for players).
   */
  tailHolders?(word: string): readonly string[];
  /** Everyone with a one-word name, known name or alias longer than this word (4+ letters) ending with it. Darts only. */
  endingHolders?(word: string): readonly string[];
}

/**
 * Refuses a typo reading: true when the text must not be read as a misspelling of this entity (it is, as typed, the
 * name of somebody else). Decided from the text and the entity only, never from a list.
 */
export type TypoVeto = (text: string, entity: TenableEntity) => boolean;

const vetoes = new WeakMap<FootballerNames, { held: TypoVeto; after?: TypoVeto }>();
/**
 * For a kind whose people are also footballers (managers): a footballer's own name is never a typo of another person,
 * in Latin or in Greek (the Greek directory reads Greek texts with the Greek names). One veto per names index, so a directory can tell when the index it judged with has changed.
 */
export function footballerTypoVeto(names: FootballerNames | null): TypoVeto | undefined {
  if (!names) return undefined;
  let pair = vetoes.get(names);
  // While the names are loading no typo is read at all: it cannot be told from another footballer's name yet.
  if (!pair) vetoes.set(names, (pair = { held: (text, entity) => namesPending(names, text) || namesSomeoneElseThan(names, text, () => [entity.name, entity.known, ...entity.aliases], { person: true, respace: true }) }));
  // Past the names' pending deadline the veto is another one, so readings decided while they held typos back are read again.
  if (names.pendingUntil === undefined || Date.now() < names.pendingUntil) return pair.held;
  return (pair.after ??= (text, entity) => namesSomeoneElseThan(names, text, () => [entity.name, entity.known, ...entity.aliases], { person: true, respace: true }));
}

const compact = (key: string) => key.replace(/ /g, '');

/** What a suggestion shows, from the normalised name and known name: whole, compact and word by word. */
function visibleKeys(own: readonly string[], particles: ReadonlySet<string>): Set<string> {
  const keys = new Set<string>();
  for (const name of own) {
    if (!name) continue;
    keys.add(name).add(compact(name));
    for (const word of name.split(' ')) if (!particles.has(word)) keys.add(word);
  }
  return keys;
}

/**
 * `typoVeto` is asked on every uncached reading: the veto in force (none before the names load) is part of what a cached
 * reading was decided with, and a reading decided under another one is read again.
 */
export function buildDirectory(kind: EntityKind, releaseId: string, rows: readonly TenableEntity[], alphabet: DirectoryAlphabet = 'latin', typoVeto?: () => TypoVeto | undefined): Directory {
  return finishIndex(directorySteps(kind, releaseId, rows, alphabet, typoVeto, false));
}

export function loadDirectoryIndex(...args: Parameters<typeof buildDirectory>): Promise<Directory> {
  const [kind, releaseId, rows, alphabet = 'latin', typoVeto] = args;
  return loadIndex(directorySteps(kind, releaseId, rows, alphabet, typoVeto, kind === 'player'));
}

function* directorySteps(kind: EntityKind, releaseId: string, rows: readonly TenableEntity[], alphabet: DirectoryAlphabet,
  typoVeto: (() => TypoVeto | undefined) | undefined, warmTails: boolean): Generator<void, Directory> {
  const { normalize: normalizeName, surname: surnameOfKey, particles } = ALPHABETS[alphabet];
  const surnameOf = (name: string) => surnameOfKey(normalizeName(name));
  // Best known first, ties by id: every "best known" decision depends on the release only.
  const all = yield* sortedRuns([...rows], (a, b) => b.fame - a.fame || (a.eid < b.eid ? -1 : a.eid > b.eid ? 1 : 0));
  const byEid = new Map<string, number>();

  const names = new NameHolders();
  const words = new NameHolders();
  const shownOnly = new NameHolders();
  // Only keys of length five or more can ever pass the typo test below. By first letter and length: numbers of them.
  const typoKeys = new PackedTexts();
  const typoOwners: number[] = [];
  const typoBuckets = new Map<string, number[]>();
  const reverse = (word: string) => [...word].reverse().join('');
  function tailBuilder() {
    const last = new NameHolders();
    const single: Array<[string, number]> = [];
    return {
      last, single,
      add(key: string, i: number) {
        if (!key) return;
        const space = key.lastIndexOf(' ');
        last.add(key.slice(space + 1), i);
        if (space === -1) single.push([reverse(key), i]);
      },
    };
  }
  // Reuse the normalized names for Darts while they're in hand. Offline
  // callers that don't need tails can still skip the entire index.
  const eager = warmTails ? tailBuilder() : undefined;
  // Suggestions matching the shown name come before ones found only through an alias or another spelling ("sp":
  // Sporting before Tottenham's "Spurs"). The best known holders of every short prefix, the two kinds apart: entities
  // arrive best known first, so the first few of each are the answer (the same as rank() below, built in one pass).
  // `last…`: the last entity the prefix was counted for, so none is counted twice.
  const short = new Map<string, { shown: number[]; other: number[]; lastShown: number; lastOther: number }>();
  const shortOf = (key: string, length: number) => {
    const prefix = key.slice(0, length);
    let held = short.get(prefix);
    if (!held) short.set(prefix, (held = { shown: [], other: [], lastShown: -1, lastOther: -1 }));
    return held;
  };
  /** His other record takes no second place. */
  const keepTop = (top: number[], i: number) => {
    if (top.length < SUGGEST_LIMIT && !(all[i].records && top.some((j) => all[i].records!.includes(all[j].eid)))) top.push(i);
  };
  // The Latin names a Georgian text may sound like; of the many footballers only the well-known ones.
  // (A wrong answer costs a life or a dart: only Georgian is read by ear here.)
  const ear = new EarIndex((text) => (isGeorgian(text) ? earFor(text) : null));
  // The Georgian first names (every word of a person's name but the last): such a word is not the sound of a surname.
  const given = new Set<string>();
  const other = new Set<string>();
  for (const [i, e] of all.entries()) {
    if (i % 256 === 0 && all.length > 256) yield;
    if (byEid.has(e.eid)) throw new Error('Duplicate entity id in the release');
    byEid.set(e.eid, i);
    other.clear();
    const name = normalizeName(e.name);
    const own = [name, e.known === e.name ? name : normalizeName(e.known)];
    const aliases = e.aliases.map(normalizeName);
    const surname = surnameOfKey(name);
    const whole = new Set([...own, ...aliases].filter(Boolean));
    if (alphabet === 'latin' && (kind !== 'player' || e.fame >= MISSPELT_MIN_FAME)) ear.add(i, TEAM_KINDS.has(kind) ? whole : own, TEAM_KINDS.has(kind) ? [] : [surname]);
    if (!TEAM_KINDS.has(kind)) for (const key of whole) if (isGeorgian(key)) for (const word of key.split(' ').slice(0, -1)) given.add(word);
    for (const key of whole) {
      const joined = compact(key);
      eager?.add(key, i);
      if (joined.length >= 5) {
        const bucketKey = joined.charAt(0) + joined.length;
        const bucket = typoBuckets.get(bucketKey);
        const at = typoKeys.push(joined);
        typoOwners.push(i);
        if (bucket) bucket.push(at);
        else typoBuckets.set(bucketKey, [at]);
      }
      // A name of several words identifies outright; a single word (a known name like "Vega", an alias, a surname)
      // always goes through the dominance rule, whichever way the release happened to classify it.
      if (key.includes(' ')) {
        other.add(key).add(joined);
        names.add(key, i);
        names.add(joined, i);
      }
    }
    // One word identifies only as a surname or a one-word name, never as a first name or a particle.
    for (const word of new Set([surname, ...[...whole].filter((k) => !k.includes(' '))])) {
      if (word.length >= MIN_WORD && !particles.has(word)) {
        other.add(word);
        words.add(word, i);
      }
    }
    if (!TEAM_KINDS.has(kind) && name.length === SHORTEST_NAME && (kind !== 'player' || e.fame >= SHORTEST_MIN_FAME) && !particles.has(name)) words.add(name, i);
    const visible = visibleKeys(own, particles);
    // A translated full-name alias must also be discoverable by surname or
    // first name. These keys are suggestions only: typed-answer identity and
    // the pinned matcher's ambiguity rules stay unchanged. A picked ID is
    // already judged by the normal, list-independent path.
    for (const translated of aliases) {
      if (/[ა-ჰ]/u.test(translated)) {
        for (const word of translated.split(' ')) if (!particles.has(word)) visible.add(word);
      }
    }
    for (const key of visible) {
      if (!other.has(key)) shownOnly.add(key, i);
      for (let n = SUGGEST_MIN; n <= Math.min(SHORT_PREFIX, key.length); n += 1) {
        const held = shortOf(key, n);
        if (held.lastShown === i) continue;
        held.lastShown = i;
        keepTop(held.shown, i);
      }
    }
    for (const key of other) {
      for (let n = SUGGEST_MIN; n <= Math.min(SHORT_PREFIX, key.length); n += 1) {
        const held = shortOf(key, n);
        if (held.lastShown === i || held.lastOther === i) continue;
        held.lastOther = i;
        keepTop(held.other, i);
      }
    }
  }
  /** Best known first, a footballer with several records once: by his best-known one. */
  const men = (holders: Iterable<number>): number[] => once([...new Set(holders)].sort((a, b) => a - b));
  const once = (holders: readonly number[]): number[] => {
    const seen = new Set<string>();
    return holders.filter((i) => {
      const { eid, records } = all[i];
      if (seen.has(eid)) return false;
      for (const id of records ?? [eid]) seen.add(id);
      return true;
    });
  };
  const shortTops = new Map<string, number[]>();
  for (const [prefix, { shown, other: rest }] of short) {
    if (shortTops.size % 4096 === 4095) yield;
    shortTops.set(prefix, once([...shown, ...rest]).slice(0, SUGGEST_LIMIT));
  }
  // Build-only state shares the scope the returned functions keep alive.
  short.clear();
  other.clear();
  typoKeys.trim();
  for (const held of [names, words, shownOnly]) held.trim();
  /** One holder, or the dominant one of several, or ambiguous. Indices are best known first. */
  const decide = (holders: readonly number[]): Identity => {
    const sorted = men(holders);
    if (sorted.length === 1) return { kind: 'entity', eid: all[sorted[0]].eid };
    const [top, ...rest] = sorted.map((i) => all[i]);
    const dominant = top.fame >= DOMINANT_MIN_FAME && rest.every((o) => o.fame <= top.fame * DOMINANT_RATIO);
    return dominant ? { kind: 'entity', eid: top.eid } : { kind: 'ambiguous' };
  };

  /**
   * Who a text can mean, by the strongest tier that knows it: the holders of a whole name, word or compact form, or the
   * near spellings of a typo. Null: nobody (too short, a particle, no typo budget). `identify` decides from it and the
   * diagnostics list it, so the two can never read a text differently.
   */
  type Lookup = { tier: 'held'; holders: readonly number[] } | { tier: 'near'; near: ReadonlySet<number> } | null;
  /** The holders of the text itself (whole name, word or compact form); 'none' = too short or a particle. */
  const held = (key: string): readonly number[] | 'none' | undefined => {
    if (!key || compact(key).length < 2) return 'none';
    // The strongest tier that knows the text decides; an ambiguity there never falls through to a weaker tier.
    if (key.includes(' ')) {
      const exact = names.get(key);
      if (exact) return exact;
    } else {
      if (particles.has(key) || key.length < MIN_WORD) return (key.length === SHORTEST_NAME && !particles.has(key) && words.get(key)) || 'none';
      const holders = words.get(key) ?? names.get(key);
      if (holders) return holders;
    }
    // Typed without spaces ("vanbasten"): the compact form of a name of several words.
    return names.get(compact(key));
  };
  const lookupKey = (key: string, text: string, veto: TypoVeto | undefined): Lookup => {
    const holders = held(key);
    if (holders === 'none') return null;
    if (holders) return { tier: 'held', holders };
    const target = compact(key);
    const budget = typoBudget(target.length);
    if (budget === 0) return null;
    const near = new Set<number>();
    const letters = letterCount(target);
    for (let length = target.length - budget; length <= target.length + budget; length += 1) {
      for (const at of typoBuckets.get(target.charAt(0) + length) ?? []) {
        if (typoKeys.maybeNear(at, letters, budget) && withinEdits(target, typoKeys.at(at), budget)) near.add(typoOwners[at]);
      }
    }
    if (veto) for (const i of [...near]) if (veto(text, all[i])) near.delete(i);
    return { tier: 'near', near };
  };
  const stripFiller = (key: string): string | null => {
    if (alphabet !== 'latin' || !TEAM_KINDS.has(kind)) return null;
    // Initials written apart ("s k" from "S.K.") are one word; a lone letter ("B", a reserve side) is kept.
    const joined: string[] = [];
    let initials = '';
    // "men's" is one generic word, never the initial "s" of a side ("men s b").
    for (const word of key.replace(/\bmen s\b/g, 'mens').split(' ')) {
      if (word.length === 1) { initials += word; continue; }
      if (initials) joined.push(initials);
      initials = '';
      joined.push(word);
    }
    if (initials) joined.push(initials);
    const words = joined.filter((word) => !TEAM_FILLER.has(word));
    const stripped = words.join(' ');
    return words.some((word) => word.length >= MIN_WORD) && stripped !== key ? stripped : null;
  };
  const lookup = (text: string, veto = typoVeto?.()): Lookup => {
    const key = normalizeName(text);
    const found = lookupKey(key, text, veto);
    if (found?.tier === 'held') return found;
    // A person's surname may be typed first ("Varnik Tomas", "van Farran Pim").
    const spelled = TEAM_KINDS.has(kind) ? [] : key.split(' ');
    for (const at of spelled.length > 1 ? new Set([1, spelled.length - 1]) : []) {
      const turned = names.get([...spelled.slice(at), ...spelled.slice(0, at)].join(' '));
      // Not when it is a slip from somebody far better known ("Simon Davi" is Simon Davis, not Davi Simon).
      const top = turned ? Math.max(...turned.map((i) => all[i].fame)) : 0;
      const slip = found?.tier === 'near' && [...found.near].some((i) => all[i].fame >= MISSPELT_MIN_FAME && all[i].fame * DOMINANT_RATIO >= top);
      if (turned && !slip) return { tier: 'held', holders: turned };
    }
    const stripped = stripFiller(key);
    const again = stripped ? lookupKey(stripped, stripped, veto) : null;
    // A name held once its generic words are dropped beats a typo of the whole text ("AS Vellmora" is Vellmora).
    if (again?.tier === 'held') return again;
    if (found?.tier === 'near' && found.near.size > 0) return found;
    if (!stripped) return found;
    // A lone letter ("vellmora b") is a team of its own: never a typo of the team without it.
    if (again?.tier === 'near' && stripped.split(' ').some((word) => word.length === 1)) return found;
    return again ?? found;
  };

  /**
   * The identity, the holders of the name (namesakes), and for a typo near several entities all of them (best known
   * first): one lookup, cached together.
   */
  type Reading = { identity: Identity; held: readonly string[]; nearby: readonly string[]; veto: TypoVeto | undefined };
  const readUncached = (text: string, veto: TypoVeto | undefined): Reading => {
    const key = normalizeName(text);
    const isGiven = given.has(key) || given.has(key.replace(/ი$/u, ''));
    // A surname or a country too short for a typo may still be written just as it sounds ("ბაკო").
    const found = lookup(text, veto) ?? (kind !== 'club' && isGeorgian(key) && key.length >= MIN_WORD && !isGiven ? { tier: 'near' as const, near: new Set<number>() } : null);
    if (!found) return { identity: { kind: 'unknown' }, held: [], nearby: [], veto };
    const near = found.tier === 'near' ? men(found.near) : [];
    if (found.tier === 'near' && near.length !== 1) {
      // Nobody is spelt so in Georgian: whoever the text sounds like, unless it is somebody else's own name.
      const heard = ear.hear(key).filter((man) => man.cost === 0 || typoBudget(compact(key).length) > 0);
      const nearest = heard.filter((man) => man.cost === heard[0].cost && !veto?.(text, all[man.i])).map((man) => man.i);
      const surnames = new Set(nearest.map((i) => surnameOf(all[i].name)));
      const others = kind === 'player' && tailHolders(text).some((eid) => !surnames.has(surnameOf(all[byEid.get(eid)!].name)));
      if (nearest.length > 0 && !others) {
        const identity = decide(nearest);
        // By a name his namesakes have too: a listed one of them counts, as in Latin.
        const forms = new Set(heard.filter((man) => (identity.kind === 'entity' ? all[man.i].eid === identity.eid : nearest.includes(man.i))).map((man) => man.form));
        const form = identity.kind === 'entity' || (forms.size === 1 && !isGiven) ? [...forms][0] : '';
        return { identity, held: form ? men(words.get(form) ?? names.get(form) ?? []).map((i) => all[i].eid) : [], nearby: [], veto };
      }
    }
    if (found.tier === 'held') return { identity: decide(found.holders), held: men(found.holders).map((i) => all[i].eid), nearby: [], veto };
    // A typo is forgiven only towards exactly one entity: no fame tie-break between near spellings.
    if (near.length === 1) return { identity: { kind: 'entity', eid: all[near[0]].eid }, held: [], nearby: [], veto };
    if (near.length === 0) return { identity: { kind: 'unknown' }, held: [], nearby: [], veto };
    const nearby = typoReadable(key) ? near.map((i) => all[i].eid) : [];
    return { identity: { kind: 'ambiguous' }, held: [], nearby, veto };
  };

  /** Diagnostics only: everyone the lookup holds for this text, best known first, at most 10. */
  const candidates = (text: string): string[] => {
    const found = lookup(text.slice(0, 80));
    if (!found) return [];
    return men(found.tier === 'held' ? found.holders : found.near).slice(0, 10).map((i) => all[i].eid);
  };

  const cache = new Map<string, Reading>();
  let lastVeto: TypoVeto | undefined;
  const read = (text: string): Reading => {
    const key = text.slice(0, 80);
    const veto = typoVeto?.();
    // Readings decided under another names index are dropped together, so no old index stays referenced.
    if (veto !== lastVeto) { cache.clear(); lastVeto = veto; }
    const hit = cache.get(key);
    if (hit && hit.veto === veto) {
      cache.delete(key);
      cache.set(key, hit);
      return hit;
    }
    if (hit) cache.delete(key);
    const found = readUncached(key, veto);
    cache.set(key, found);
    if (cache.size > IDENTITY_CACHE) cache.delete(cache.keys().next().value!);
    return found;
  };
  // Last words of every name, and every one-word name reversed and sorted (a word it ends with is a prefix there).
  let tails: { last: NameHolders; reversed: PackedTexts; owner: Int32Array } | undefined;
  function* buildTails() {
    const builder = eager ?? tailBuilder();
    if (!eager) {
      for (const [i, e] of all.entries()) {
        for (const name of [e.name, e.known, ...e.aliases]) builder.add(normalizeName(name), i);
      }
    }
    const { last, single } = builder;
    // Pushed in rising order of owner, which equal words keep.
    const sorted = yield* sortedByText(single, ([word]) => word);
    const reversed = new PackedTexts();
    const owner = new Int32Array(sorted.length);
    for (let i = 0; i < sorted.length; i++) {
      if (i && i % 4096 === 0) yield;
      reversed.push(sorted[i][0]);
      owner[i] = sorted[i][1];
    }
    single.length = 0;
    return { last: last.trim(), reversed: reversed.trim(), owner };
  }
  if (warmTails) tails = yield* buildTails();
  /** Everyone with a name whose last word is this word. */
  const tailHolders = (word: string): readonly string[] => {
    tails ??= finishIndex(buildTails());
    const key = normalizeName(word);
    return key ? (tails.last.get(key) ?? []).map((i) => all[i].eid) : [];
  };
  /** Everyone with a one-word name longer than this word (4+ letters) that ends with it. */
  const endingHolders = (word: string): readonly string[] => {
    tails ??= finishIndex(buildTails());
    const key = normalizeName(word);
    const found = new Set<number>();
    if ([...key].length >= 4 && !key.includes(' ')) {
      const prefix = reverse(key);
      const { reversed, owner } = tails;
      for (let i = reversed.firstFrom(prefix); i < reversed.size && reversed.startsWith(i, prefix); i += 1) if (!reversed.is(i, prefix)) found.add(owner[i]);
    }
    return [...found].sort((a, b) => a - b).map((i) => all[i].eid);
  };
  const identify = (text: string): Identity => read(text).identity;
  const nearby = (text: string): readonly string[] => read(text).nearby;
  const namesakes = (text: string): readonly string[] => read(text).held;

  // Prefix search: every key (whole names, compact forms, identifying words, shown-only words), sorted once.
  const keys: string[] = [];
  for (const [map, ...before] of [[names], [words, names], [shownOnly, words, names]]) {
    let count = 0;
    for (const key of map.keys()) {
      if (++count % 4096 === 0) yield;
      if (!before.some((earlier) => earlier.has(key))) keys.push(key);
    }
  }
  const prefixKeys = new PackedTexts();
  // Its number among each of the three, so that a common beginning is answered without making its thousands of keys anew.
  const kinds = [names, words, shownOnly].map((held) => ({ held, ids: new Int32Array(keys.length) }));
  for (const key of yield* sortedByText(keys, (text) => text)) {
    const at = prefixKeys.push(key);
    for (const { held, ids } of kinds) ids[at] = held.idOf(key);
    if (at % 4096 === 4095) yield;
  }
  prefixKeys.trim();
  keys.length = 0;
  const rank = (q: string, max: number): number[] => {
    const found = new Set<number>();
    for (let i = prefixKeys.firstFrom(q); i < prefixKeys.size && prefixKeys.startsWith(i, q); i += 1) {
      for (const { held, ids } of kinds) if (ids[i] >= 0) for (const h of held.at(ids[i])) found.add(h);
    }
    const first: number[] = [];
    const rest: number[] = [];
    for (const i of men(found)) {
      if (first.length >= max) break;
      const shown = [...visibleKeys([normalizeName(all[i].name), normalizeName(all[i].known)], particles)].some((k) => k.startsWith(q));
      if (shown) first.push(i);
      else if (rest.length < max) rest.push(i);
    }
    return [...first, ...rest].slice(0, max);
  };
  const suggest = (query: string, limit = SUGGEST_LIMIT): Suggestion[] => {
    const q = normalizeName(query.slice(0, SUGGEST_MAX));
    if (q.length < SUGGEST_MIN) return [];
    const max = Math.max(0, Math.min(limit, SUGGEST_LIMIT));
    const top = q.length <= SHORT_PREFIX ? (shortTops.get(q) ?? []).slice(0, max) : rank(q, max);
    return top.map((i) => ({ eid: all[i].eid, label: all[i].name, qualifier: all[i].qualifier }));
  };

  // Built on first use: only translated names (tenable.names.ts) ask it.
  let byName: Map<string, string[]> | null = null;
  const named = (text: string): readonly string[] => {
    if (!byName) {
      byName = new Map();
      for (const e of all) { const k = normalizeName(e.name); byName.set(k, [...(byName.get(k) ?? []), e.eid]); }
    }
    return byName.get(normalizeName(text)) ?? [];
  };

  return {
    kind,
    releaseId,
    size: all.length,
    entity: (eid) => { const i = byEid.get(eid); return i === undefined ? undefined : all[i]; },
    entities: () => all,
    identify,
    suggest,
    named,
    identifyingKeys: () => [...new Set([...names.keys(), ...words.keys()])],
    candidates,
    namesakes,
    nearby,
    tailHolders,
    endingHolders,
  };
}

/**
 * The release with its Russian names: a text written in Cyrillic is read (and suggested) with the Russian names, any
 * other text exactly as before. Ids are the same in both, so `entity` and a picked id stay the release's own.
 */
export function withRussian(latin: Directory, russian: Directory): Directory {
  if (russian.kind !== latin.kind || russian.releaseId !== latin.releaseId || russian.size !== latin.size) throw new Error('Russian names do not match the release');
  return {
    ...latin,
    identify: (text) => (isCyrillicText(text) ? russian.identify(text) : latin.identify(text)),
    suggest: (query, limit) => (isCyrillicText(query) ? russian.suggest(query, limit) : latin.suggest(query, limit)),
    identifyingKeys: () => [...new Set([...latin.identifyingKeys(), ...russian.identifyingKeys()])],
    candidates: (text) => (isCyrillicText(text) ? russian.candidates?.(text) ?? [] : latin.candidates?.(text) ?? []),
    namesakes: (text) => (isCyrillicText(text) ? russian.namesakes(text) : latin.namesakes(text)),
    nearby: (text) => (isCyrillicText(text) ? russian.nearby(text) : latin.nearby(text)),
    tailHolders: (word) => (isCyrillicText(word) ? russian.tailHolders?.(word) ?? [] : latin.tailHolders?.(word) ?? []),
    endingHolders: (word) => (isCyrillicText(word) ? russian.endingHolders?.(word) ?? [] : latin.endingHolders?.(word) ?? []),
    russian,
  };
}

/**
 * The release with its Greek names, on top of the release as it reads every other text (Latin, and Cyrillic when it has
 * Russian names): a text written in Greek is read, suggested and told apart from its namesakes with the Greek names.
 * Every reading a judge asks for goes the same way, so a shared Greek name keeps the board-first rule.
 */
export function withGreek(base: Directory, greek: Directory): Directory {
  if (greek.kind !== base.kind || greek.releaseId !== base.releaseId || greek.size !== base.size) throw new Error('Greek names do not match the release');
  return {
    ...base,
    identify: (text) => (isGreekText(text) ? greek.identify(text) : base.identify(text)),
    suggest: (query, limit) => (isGreekText(query) ? greek.suggest(query, limit) : base.suggest(query, limit)),
    named: (text) => (isGreekText(text) ? greek.named(text) : base.named(text)),
    identifyingKeys: () => [...new Set([...base.identifyingKeys(), ...greek.identifyingKeys()])],
    candidates: (text) => (isGreekText(text) ? greek.candidates?.(text) ?? [] : base.candidates?.(text) ?? []),
    namesakes: (text) => (isGreekText(text) ? greek.namesakes(text) : base.namesakes(text)),
    nearby: (text) => (isGreekText(text) ? greek.nearby(text) : base.nearby(text)),
    tailHolders: (word) => (isGreekText(word) ? greek.tailHolders?.(word) ?? [] : base.tailHolders?.(word) ?? []),
    endingHolders: (word) => (isGreekText(word) ? greek.endingHolders?.(word) ?? [] : base.endingHolders?.(word) ?? []),
    greek,
  };
}

export function withArabic(base: Directory, arabic: Directory): Directory {
  if (arabic.kind !== base.kind || arabic.releaseId !== base.releaseId || arabic.size !== base.size) throw new Error('Arabic names do not match the release');
  return {
    ...base,
    identify: (text) => (isArabicText(text) ? arabic.identify(text) : base.identify(text)),
    suggest: (query, limit) => (isArabicText(query) ? arabic.suggest(query, limit) : base.suggest(query, limit)),
    named: (text) => (isArabicText(text) ? arabic.named(text) : base.named(text)),
    identifyingKeys: () => [...new Set([...base.identifyingKeys(), ...arabic.identifyingKeys()])],
    candidates: (text) => (isArabicText(text) ? arabic.candidates?.(text) ?? [] : base.candidates?.(text) ?? []),
    namesakes: (text) => (isArabicText(text) ? arabic.namesakes(text) : base.namesakes(text)),
    nearby: (text) => (isArabicText(text) ? arabic.nearby(text) : base.nearby(text)),
    tailHolders: (word) => (isArabicText(word) ? arabic.tailHolders?.(word) ?? [] : base.tailHolders?.(word) ?? []),
    endingHolders: (word) => (isArabicText(word) ? arabic.endingHolders?.(word) ?? [] : base.endingHolders?.(word) ?? []),
    arabic,
  };
}

/** The name to show for an entity: its Russian name to a Russian player when the release has one. */
export function displayName(directory: Directory, eid: string, russian: boolean): string | null {
  return (russian ? directory.russian?.entity(eid)?.name : undefined) ?? directory.entity(eid)?.name ?? null;
}

/**
 * The board's holder of a typed name, when the release reads the name as someone else and that reading would cost the
 * player (a life, a dart): exactly one other holder of that very name is on the board ("Alvo" on a list holding
 * Alvo Carrel, not the better-known Alvo Bressan). Null otherwise, and the release's reading stands. Only a costly reading is ever replaced,
 * so a failed rescue costs what it always did: no verdict becomes a free probe of the board, and a text the release
 * cannot decide stays undecided (a vague surname never becomes a free guess).
 */
export function boardNamesake(directory: Directory, text: string, released: string, onBoard: (eid: string) => boolean): string | null {
  if (onBoard(released)) return null;
  const there = boardableNamesakes(directory, text).map((eid) => recordThat(directory, eid, onBoard)).filter((eid) => eid !== released && onBoard(eid));
  return there.length === 1 ? there[0] : null;
}

/**
 * The namesakes a board may choose between. A name in another script is one only when its holders share a Latin surname:
 * a transliteration can merge two ("Herrano" and "Herrana" are spelt alike in Georgian), and a board reading would then
 * score a player for another one's name. A holder's surnames are the last words of its own Latin name and known name
 * ("Remo Herrano" and "Herrano" share one; a shared first name, nickname or alias tag does not count). Decided from the
 * release only.
 */
function boardableNamesakes(directory: Directory, text: string): readonly string[] {
  const holders = directory.namesakes(text);
  if (holders.length < 2 || LATIN_TEXT.test(text)) return holders;
  const [first, ...rest] = holders.map((eid) => latinSurnames(directory, eid));
  return [...first].some((surname) => rest.every((others) => others.has(surname))) ? holders : [];
}

/** An entity's Latin surnames: the last words of its own Latin name and known name (no particle, no suffix), under every record. */
export function latinSurnames(directory: Directory, eid: string): Set<string> {
  const records = directory.entity(eid)?.records ?? [eid];
  return new Set(records.flatMap((id) => { const entity = directory.entity(id); return [entity?.name ?? id, entity?.known ?? '']; })
    .filter((name) => LATIN_TEXT.test(name))
    .map(surnameOfLatin)
    .filter((surname) => surname.length >= 2 && LATIN_WORD.test(surname) && !PARTICLES.has(surname) && !NAME_SUFFIXES.has(surname)));
}

/** Latin letters only (digits and punctuation aside). */
export const isLatinText = (text: string): boolean => LATIN_TEXT.test(text);
const LATIN_WORD = /^[a-z]+$/;
const NAME_SUFFIXES = new Set(['junior', 'jr', 'filho', 'neto', 'ii', 'iii']);
/** Latin letters only (digits and punctuation aside). */
const LATIN_TEXT = /^[\p{Script=Latin}\P{L}]*$/u;

const TYPO_MIN_WORD = 5;
/**
 * The well-known name of the list that a text misspells by one letter, when all the text is as typed is the name of
 * people hardly anybody knows. Like boardNamesake it only ever replaces a reading that costs a life.
 */
function misspeltStar(directory: Directory, text: string, slots: readonly string[]): string | null {
  const fame = (eid: string) => directory.entity(eid)?.fame ?? 0;
  const key = normalizeLatin(text);
  const holders = directory.namesakes(text);
  // (One letter between two countries or clubs is another country or club.)
  if (TEAM_KINDS.has(directory.kind) || key.length < TYPO_MIN_WORD || holders.length === 0) return null;
  const stars = slots.filter((eid) => {
    const star = directory.entity(eid);
    return star && star.fame >= DOMINANT_MIN_FAME && holders.every((holder) => fame(holder) <= star.fame * DOMINANT_RATIO && fame(holder) < MISSPELT_MIN_FAME)
      && [star.name, star.known, surnameOfLatin(star.name), ...star.aliases].some((form) => { const k = normalizeLatin(form); return k.length >= TYPO_MIN_WORD && withinOneEdit(key, k); });
  });
  return stars.length === 1 ? stars[0] : null;
}

/** The directory and normaliser a text is read with: the same script priority as the composite directory. */
export function directoryOf(directory: Directory, text: string): [Directory, (raw: string) => string] {
  if (directory.arabic && isArabicText(text)) return [directory.arabic, normalizeNameArabic];
  if (directory.greek && isGreekText(text)) return [directory.greek, normalizeNameGreek];
  if (directory.russian && isCyrillicText(text)) return [directory.russian, normalizeNameCyrillic];
  return [directory, normalizeLatin];
}

const lastWord = (name: string): string => name.slice(name.lastIndexOf(' ') + 1);

/**
 * A name typed in Russian, Greek or Arabic letters that the release would refuse or leave open, read against the list as
 * the Latin name is. Transliterations write several Latin surnames alike, so a holder off the list never blocks the one
 * on it by a surname of his own, unless he is as much better known as a name's dominant holder: then, and with two of
 * them on the list, it stays "which one?". A one-word name only hardly known people hold, one letter from a star of the
 * list, is the star's when they all have his Latin surname, else "which one?". Null when the list has nobody open for it.
 */
function readInScript(directory: Directory, slots: readonly string[], own: (eid: string) => string, isOpen: (eid: string) => boolean, text: string): string | 'ask' | null {
  const [script, normalize] = directoryOf(directory, text);
  if (script === directory || directory.kind !== 'player') return null;
  const key = normalize(text);
  const holders = directory.namesakes(text);
  if (holders.length === 0) return null;
  const fame = (eid: string) => directory.entity(eid)?.fame ?? 0;
  const forms = (eid: string) => { const e = script.entity(eid); return e ? [e.name, e.known, ...e.aliases].map(normalize).filter(Boolean) : []; };
  // The Latin words the typed text stands for in a man's names: a shared first or known name he was not called by is no kinship.
  // Of two records of one man, the one that is written so says which Latin word it is.
  const standsFor = (eid: string, is: (form: string) => boolean): string[] => {
    const matches = (name: string) => { const form = normalize(name); return is(form) || is(lastWord(form)); };
    const records = directory.entity(eid)?.records ?? [eid];
    const words = records.flatMap((record) => {
      const [e, latin] = [script.entity(record), directory.entity(record)];
      if (!e || !latin) return [];
      const others = new Set(records.flatMap((id) => { const other = id === record ? undefined : script.entity(id); return other ? [other.name, other.known].map(normalize) : []; }));
      const full = matches(e.name) || e.aliases.some((alias) => matches(alias) && !others.has(normalize(alias)));
      return [...(full ? [latin.name] : []), ...(matches(e.known) ? [latin.known] : [])];
    });
    // (Typed surname first or without spaces it matches nothing: the surname of the full name then.)
    return (words.length > 0 ? words : [directory.entity(eid)?.name ?? '']).map(surnameOfLatin).filter(Boolean);
  };
  const exact = (form: string) => form === key;
  const near = (form: string) => form.length >= TYPO_MIN_WORD && withinOneEdit(key, form);
  const kin = (holder: string, man: string, as: (form: string) => boolean) => { const his = standsFor(man, as); return standsFor(holder, exact).some((word) => his.includes(word)); };
  const there = [...new Set(holders.map(own))].filter((eid) => slots.includes(eid));
  if (there.length > 0) {
    if (!there.some(isOpen)) return null;
    if (there.length > 1 || slots.some((eid) => own(eid) !== there[0] && forms(eid).some((name) => ` ${name}`.endsWith(` ${key}`)))) return 'ask';
    const his = holders.filter((eid) => own(eid) === there[0]);
    const best = Math.max(...his.map(fame));
    const another = holders.some((eid) => !his.includes(eid) && fame(eid) >= DOMINANT_MIN_FAME && best <= fame(eid) * DOMINANT_RATIO && !his.some((mine) => kin(eid, mine, exact)));
    return another ? 'ask' : there[0];
  }
  if (key.includes(' ') || key.length < TYPO_MIN_WORD) return null;
  const stars = [...new Set(slots.map(own))].filter((eid) => fame(eid) >= DOMINANT_MIN_FAME && holders.every((holder) => fame(holder) <= fame(eid) * DOMINANT_RATIO && fame(holder) < MISSPELT_MIN_FAME)
    && forms(eid).some((name) => near(name) || near(lastWord(name))));
  if (!stars.some(isOpen)) return null;
  return stars.length === 1 && holders.every((holder) => kin(holder, stars[0], near)) ? stars[0] : 'ask';
}

/** Every ending of a name's words as written, with and without a last "Junior": "de Valen", "Valen". */
const endingsOf = (words: readonly string[]): string[][] => {
  const bare = words.length > 2 && NAME_SUFFIXES.has(normalizeLatin(words.at(-1)!)) ? words.slice(0, -1) : words;
  return [words, bare].flatMap((all) => all.map((_, i) => all.slice(i)));
};

/**
 * Whom a name means on a board that holds several of its footballers: a well-known one whose own name or surname it is
 * comes before one who is only also written like that ("Alvo" is Alvo, not the better-known Allvo). A first name gives
 * way to a surname only when its man is not more than twice as well known. `released` otherwise, and whenever any part
 * of his surname reads like it. Ask only for a `released` that is itself open, or a free repeat tells what the list holds.
 */
export function ownNameFirst(directory: Directory, text: string, released: string, open: (eid: string) => boolean): string {
  const key = normalizeLatin(text);
  if (directory.kind !== 'player' || !key || !LATIN_TEXT.test(text)) return released;
  const names = (eid: string) => (directory.entity(eid)?.records ?? [eid])
    .flatMap((id) => { const e = directory.entity(id); return e ? [e.name, e.known].map((name) => name.trim().split(/\s+/)) : []; });
  const compact = (name: string) => normalizeLatin(name).replaceAll(' ', '');
  const surname = (eid: string) => names(eid).some((words) => endingsOf(words).some((ending) => ending.length < words.length && normalizeLatin(ending.join(' ')) === key));
  const owns = (eid: string) => names(eid).some((words) => normalizeLatin(words.join(' ')) === key) || surname(eid);
  const reads = (eid: string) => names(eid).some((words) => endingsOf(words).some((ending) => compact(ending.join('')) === compact(text))
    || words.slice(1).some((word) => normalizeLatin(word).split(' ').includes(key)));
  const fame = (eid: string) => directory.entity(eid)?.fame ?? 0;
  if (reads(released)) return released;
  const first = names(released).some((words) => words.length > 1 && normalizeLatin(words[0]) === key);
  return directory.namesakes(text).map((eid) => recordThat(directory, eid, open)).find((eid) => eid !== released && open(eid) && fame(eid) >= MISSPELT_MIN_FAME
    && (first ? surname(eid) && fame(eid) >= fame(released) * DOMINANT_RATIO : owns(eid))) ?? released;
}

/** One slot of a list as the judge reads it: its entity, and the others that are the same answer there. */
export type ListedSlot = string | { eid: string; also?: readonly string[] };

export type Verdict =
  | { kind: 'right'; slot: number; eid: string }
  | { kind: 'repeat'; slot: number; eid: string }
  | { kind: 'wrong'; eid: string }
  | { kind: 'ambiguous' }
  | { kind: 'unknown' };

/**
 * Judges one answer; the list is looked at only after the identity is settled. `picked` is a chosen suggestion's id:
 * sending any id of the directory is the same as typing that entity's full name (a wrong one costs a life), so it
 * reveals nothing a typed name would not.
 */
/**
 * The people a text the release cannot pin on one person may mean: the holders of the name, word or compact form, or,
 * for a typo, every entity it is near. Best known first.
 */
export function sharedReadings(directory: Directory, text: string): readonly string[] {
  return directory.namesakes(text).length > 0 ? boardableNamesakes(directory, text) : directory.nearby(text);
}

/** True when the shared readings of a text are a typo's near spellings, not holders of the name itself. */
export const isTypoReading = (directory: Directory, text: string): boolean => directory.namesakes(text).length === 0;

/** Of a footballer's records, the one that `fits` (stands on the board, say); else the best known, so he is one answer whichever was named. */
export const recordThat = (directory: Directory, eid: string, fits: (eid: string) => boolean): string =>
  (fits(eid) ? eid : directory.entity(eid)?.records?.find(fits) ?? directory.entity(eid)?.records?.[0] ?? eid);

/** A typo is right only when exactly one of its near spellings is on the board; two is still a guess. */
export const onlyOne = (onBoard: readonly string[]): readonly string[] => (onBoard.length === 1 ? onBoard : []);

/**
 * A name (or typo) the release cannot pin on one person, read against the list: its best-known reading still open on the
 * list is right; otherwise it is a wrong that costs like any other, named by its best-known reading (so the daily's
 * repeatWrong keeps a second try free). Either way the verdict is right or a costly wrong, whatever else the list holds:
 * no free answer tells what is on it.
 */
function judgeShared(directory: Directory, slots: readonly string[], own: (eid: string) => string, found: ReadonlySet<number>, text: string, paid?: ReadonlySet<string>): Verdict | null {
  const read = sharedReadings(directory, text);
  if (read.length < 2) return null;
  const holders = [...new Set(read.map(own))];
  // All of them are one slot of the list (a country and its earlier name): nobody is left to mistake it for.
  if (holders.length === 1) return verdictOn(slots, found, holders[0]);
  // Already paid for its best-known holder: the same wrong again (the daily's free repeatWrong), whatever the list holds.
  if (paid?.has(holders[0])) return { kind: 'wrong', eid: holders[0] };
  const listed = isTypoReading(directory, text) ? onlyOne(holders.filter((eid) => slots.includes(eid))) : holders;
  const isOpen = (eid: string) => { const slot = slots.indexOf(own(eid)); return slot >= 0 && !found.has(slot); };
  const best = listed.find(isOpen);
  const open = best && own(ownNameFirst(directory, text, best, isOpen));
  return open ? { kind: 'right', slot: slots.indexOf(open), eid: open } : { kind: 'wrong', eid: holders[0] };
}

/** Every name a footballer of the board has, in every script the release holds. */
function nameEntry(directory: Directory, eid: string): NameEntry {
  const held = [directory, directory.russian, directory.greek, directory.arabic].flatMap((d) => d?.entity(eid) ?? []);
  return { names: held.map((e) => e.name), aliases: held.flatMap((e) => [e.known, ...e.aliases]), pid: eid };
}

/** A board can hold hundreds of names: a shorter text is near too many of them. */
const BOARD_READ_MIN_LETTERS = 5;
interface HeldBoard { eids: readonly string[]; list: NameList; byName?: NameList }
/** By directory too: while a new one is taking over, runs are still judged with the old one. */
const boardLists = new WeakMap<object, WeakMap<Directory, HeldBoard>>();
const heldBoard = (directory: Directory, board: object): HeldBoard | undefined => boardLists.get(board)?.get(directory);
function holdBoard(directory: Directory, board: object, eids: readonly string[], list: NameList): HeldBoard {
  const held = { eids, list };
  const lists = boardLists.get(board);
  if (lists) lists.set(directory, held);
  else boardLists.set(board, new WeakMap([[directory, held]]));
  return held;
}

/** `unread`: called instead of reading the board's names here when that is still to do (`prepareBoard`). */
function boardList(directory: Directory, board: object, eids: () => readonly string[], unread?: () => never): HeldBoard {
  if (unread && !boardReady(directory, board)) unread();
  const held = heldBoard(directory, board);
  if (held) return held;
  const all = eachOnce(eids(), directory.entity);
  return holdBoard(directory, board, all, nameList(all.map((eid) => nameEntry(directory, eid)), { people: true }));
}

/**
 * The footballer of a board a text means there though not everywhere (`namedInPlace`), found already or not. Ask it for a text
 * the game takes for nobody on the board. `takes`: whom of the board the game would take a text for with nobody found yet.
 * Another holder of the name on the board stops it, by the directory's own books too.
 */
export function ownOfBoard(directory: Directory, board: object, eids: () => readonly string[], text: string, takes: (text: string) => string | null, unread?: () => never): string | null {
  const names = currentFootballerNames();
  if (!names?.inPlace?.(text).length || TEAM_KINDS.has(directory.kind)) return null;
  const held = boardList(directory, board, eids, unread);
  const { eids: all } = held;
  // The ids of coaches are not the release's: they are found by their names.
  if (directory.kind !== 'player') held.byName ??= nameList(all.map((eid) => ({ ...nameEntry(directory, eid), pid: undefined })), { people: true });
  const placeOf = (eid: string): number[] => { const his = new Set(directory.entity(eid)?.records ?? [eid]); return all.flatMap((other, i) => (his.has(other) ? [i] : [])); };
  const [at] = namedInPlace(held.byName ?? held.list, text, names, { takes: (typed) => [takes(typed) ?? [], directory.namesakes(typed)].flat().flatMap(placeOf) });
  if (at === undefined) return null;
  // Found by his name, he is the one footballer called so, and the text is that one's.
  if (held.byName) {
    const called = names.holders(directory.entity(all[at]!)?.name ?? '');
    const his = new Set(called.slice(0, 1).flatMap((pid) => names.player?.(pid)?.records ?? [pid]));
    if (called.some((pid) => !his.has(pid)) || !names.inPlace(text).some((pid) => his.has(pid))) return null;
  }
  return all[at]!;
}

/** The text is, as typed, the whole name or the surname of this entity, in the script it is typed in. */
function isOwnName(directory: Directory, eid: string, text: string): boolean {
  const key = normalizeTyped(text);
  const { names, aliases } = nameEntry(directory, eid);
  return key !== '' && [...names, ...(aliases ?? [])].some((name) => {
    const own = normalizeTyped(name);
    return own === key || own.endsWith(` ${key}`) || compact(own) === compact(key);
  });
}

/** `readOnBoard` has the board's names at hand. */
export function boardReady(directory: Directory, board: object): boolean {
  const held = heldBoard(directory, board);
  return held !== undefined && namesReady(held.list);
}

/** A text is read against this board without building anything first; not before the footballers and the clubs are loaded. */
export function boardPrepared(directory: Directory, board: object): boolean {
  const names = currentFootballerNames();
  const held = heldBoard(directory, board);
  return names !== null && held !== undefined && spellingsReady(held.list, names) && isTeamName(NOBODY_TYPED) !== null;
}
const NOBODY_TYPED = 'zzorgo qwelt';
/** Builds what `boardPrepared` asks for, with pauses. Nothing to do yet while the footballers or the clubs are not loaded. */
export async function prepareBoardFully(directory: Directory, board: object, eids: () => readonly string[]): Promise<void> {
  const names = currentFootballerNames();
  if (!names?.rivals || isTeamName(NOBODY_TYPED) === null || boardPrepared(directory, board)) return;
  await prepareBoard(directory, board, eids);
  const held = heldBoard(directory, board);
  if (held) await prepareSpellings(held.list, names);
}

const boardsBeingRead = new WeakMap<object, WeakMap<Directory, Promise<void>>>();
/**
 * Reads the names of a long board ahead, with pauses, once for everybody who asks: the first text `readOnBoard` was
 * asked about a category of thousands held every player of the server up for a second.
 */
export function prepareBoard(directory: Directory, board: object, eids: () => readonly string[]): Promise<void> {
  if (boardReady(directory, board)) return Promise.resolve();
  const reading = boardsBeingRead.get(board) ?? new WeakMap<Directory, Promise<void>>();
  boardsBeingRead.set(board, reading);
  let work = reading.get(directory);
  if (!work) {
    work = readBoardNames(directory, board, eids).finally(() => { reading.delete(directory); });
    reading.set(directory, work);
  }
  return work;
}

async function readBoardNames(directory: Directory, board: object, eids: () => readonly string[]): Promise<void> {
  const all = eachOnce(eids(), directory.entity);
  const entries: NameEntry[] = [];
  await inSlices(all, (eid) => { entries.push(nameEntry(directory, eid)); });
  // Somebody may have read it meanwhile.
  await prepareNames((heldBoard(directory, board) ?? holdBoard(directory, board, all, nameList(entries, { people: true }))).list);
}

/**
 * The one footballer of a board the reader every game shares (name-reader.ts) takes a text for, null when that is not
 * sure: it is another known footballer's name, or two are as near. `board` keeps its identity: the list is cached on it.
 * `unread`: called instead of reading the board's names here when that is still to do (`prepareBoard`).
 */
export function readOnBoard(directory: Directory, board: object, eids: () => readonly string[], text: string, unread?: () => never): string | null {
  const names = currentFootballerNames();
  if (!names || TEAM_KINDS.has(directory.kind) || text.replace(/\P{L}/gu, '').length < BOARD_READ_MIN_LETTERS) return null;
  // As typed it is somebody's own name or surname, however little known he is (one on the board was already found by the
  // directory), or it sounds like the name of a known one.
  if (directory.namesakes(text).some((eid) => (directory.entity(eid)?.fame ?? 0) >= MISSPELT_MIN_FAME || isOwnName(directory, eid, text))) return null;
  const held = boardList(directory, board, eids, unread);
  const read = readName(held.list, text, names);
  if (read.kind !== 'one') return null;
  const eid = held.eids[read.index]!;
  // Coaches are no footballers of the release: a footballer called just this is somebody else, unless he became the coach
  // or it is the coach's own surname too.
  const player = directory.kind === 'player' || isOwnName(directory, eid, text) ? [] : [...names.holders(text), ...(names.surnamed?.(text) ?? [])].map((pid) => names.player?.(pid)?.name ?? '');
  return player.every((name) => isOwnName(directory, eid, name)) ? eid : null;
}

/**
 * Last, for a text that is nobody's or was read as somebody off the board: the one of the board it is clearly nearest to
 * by how people mistype (`nearestListed`), unless it is somebody else people have heard of.
 */
export function nearestOnBoard(directory: Directory, board: object, eids: () => readonly string[], text: string, unread?: () => never): string | null {
  const names = currentFootballerNames();
  if (!names || TEAM_KINDS.has(directory.kind)) return null;
  const held = boardList(directory, board, eids, unread);
  const at = nearestListed(held.list, text, names);
  return at === null ? null : held.eids[at]!;
}

/** What a word is worth beside the team that goes by it: nearly as well known ("Dalvia" is Real or Atlético Dalvia). */
const AS_KNOWN_RATIO = 0.95;
const NAMES_A_STEP = 256;
/** Every key once, by its length. */
type Key = { key: string; letters: ReturnType<typeof lettersOf> };
function* keysByLength(maps: ReadonlyArray<ReadonlyMap<string, unknown>>): Generator<void, Map<number, Key[]>> {
  const out = new Map<number, Key[]>();
  let read = 0;
  for (const key of new Set(maps.flatMap((map) => [...map.keys()]))) {
    if (++read % NAMES_A_STEP === 0) yield;
    const same = out.get(key.length);
    const made = { key, letters: lettersOf(key) };
    if (same) same.push(made);
    else out.set(key.length, [made]);
  }
  return out;
}

function* teamNamesSteps(directory: Directory): Generator<void, TeamNames> {
  const names = new Map<string, string[]>();
  const aliases = new Map<string, string[]>();
  // An alias without its article, only for `near`: a text is compared without one.
  const bare = new Map<string, string[]>();
  const words = new Map<string, Set<string>>();
  const nearest = config.NAME_NEAREST_LISTED === 'on';
  const scripts = new Set<string>();
  // Which well known ones have a word in their own name, for `sharing`. In Georgian there are only aliases.
  const famous = new Map<string, Set<string>>();
  let read = 0;
  for (const side of [directory, directory.russian, directory.greek, directory.arabic]) {
    for (const { eid, name, known, aliases: others } of side?.entities?.() ?? []) {
      for (const [map, forms] of [[names, [name, known]], [aliases, others]] as const) {
        for (const form of forms) {
          if (++read % NAMES_A_STEP === 0) yield;
          if (map === names) scripts.add(scriptOf(form));
          const key = map === names ? nameKey(form) : aliasKey(form);
          if ((directory.entity(eid)?.fame ?? 0) >= DOMINANT_MIN_FAME && (map === names || isGeorgian(form))) for (const word of teamWords(form)) famous.set(word, (famous.get(word) ?? new Set()).add(eid));
          if (nearest && map === names) for (const word of teamWords(form)) words.set(word, (words.get(word) ?? new Set()).add(eid));
          const held = map.get(key);
          if (!held) map.set(key, [eid]);
          else if (!held.includes(eid)) held.push(eid);
          const plain = nearest && map === aliases ? nameKey(form) : key;
          if (plain && plain !== key) bare.set(plain, [...(bare.get(plain) ?? []), eid]);
        }
      }
    }
  }
  names.delete('');
  aliases.delete('');
  const fame = (eid: string): number => directory.entity(eid)?.fame ?? 0;
  const sides = (eid: string): TenableEntity[] => [directory, directory.russian, directory.greek, directory.arabic].flatMap((d) => d?.entity(eid) ?? []);
  const ownNames = (eid: string): string[] => sides(eid).flatMap((e) => [e.name, e.known]);
  const called = (eid: string, text: string): boolean => { const key = normalizeAnswer(text); return ownNames(eid).some((name) => normalizeAnswer(name) === key); };
  const length = (eid: string): number => { const e = directory.entity(eid)!; return Math.min(...[e.name, e.known].map((name) => teamWords(name).length)); };
  const spoken = (eid: string): number => { const e = directory.entity(eid)!; return Math.min(spokenWords(e.name), spokenWords(e.known)); };
  const wordOf = (eid: string, words: readonly string[]): boolean => ownNames(eid).some((name) => ` ${teamWords(name).join(' ')} `.includes(` ${words.join(' ')} `));
  const known = (text: string): readonly string[] => aliases.get(aliasKey(text)) ?? aliases.get(nameKey(text)) ?? [];
  const named = (text: string): readonly string[] => {
    const held = names.get(nameKey(text)) ?? [];
    const exact = held.filter((eid) => called(eid, text));
    return exact.length > 0 ? exact : held;
  };
  const byLength = nearest ? yield* keysByLength([names, aliases, bare]) : new Map<number, Key[]>();
  return {
    holds: (text) => directory.namesakes(text).length > 0,
    all: (text) => [...(names.get(nameKey(text)) ?? []), ...(aliases.get(aliasKey(text)) ?? []), ...(aliases.get(nameKey(text)) ?? [])],
    of: (text) => { const held = named(text); return held.length > 0 ? held : known(text); },
    named,
    fame,
    whole: (text, leastFame) => { const typed = teamWords(text).length; return [...(names.get(nameKey(text)) ?? []), ...known(text)].some((eid) => fame(eid) >= leastFame && spoken(eid) <= typed); },
    sharing: (text, leastFame) => {
      const words = teamWords(text);
      const held = words.map((word) => famous.get(word));
      // All of the words first, then side by side.
      return [...(held[0] ?? [])].filter((eid) => fame(eid) >= leastFame && held.every((eids) => eids?.has(eid))
        && (words.length === 1 || sides(eid).some((e) => [e.name, e.known, ...e.aliases.filter(isGeorgian)].some((form) => ` ${teamWords(form).join(' ')} `.includes(` ${words.join(' ')} `)))));
    },
    near: (key, limit) => {
      const letters = lettersOf(key);
      const found = new Map<string, number>();
      for (let n = key.length - limit; n <= key.length + limit; n += 1) {
        for (const { key: other, letters: theirs } of byLength.get(n) ?? []) {
          if (farApart(letters, theirs, limit * 2)) continue;
          const distance = boundedTypoDistance(key, other, limit);
          if (distance > limit) continue;
          for (const eid of [...(names.get(other) ?? []), ...(aliases.get(other) ?? []), ...(bare.get(other) ?? [])]) if (distance < (found.get(eid) ?? Infinity)) found.set(eid, distance);
        }
      }
      return [...found].map(([eid, distance]) => ({ eid, distance, fame: fame(eid) }));
    },
    withWord: (word) => [...(words.get(word) ?? [])].map((eid) => ({ eid, fame: fame(eid) })),
    startingWith: (key) => {
      const found = new Set<string>();
      for (const [length, keys] of byLength) if (length > key.length) for (const { key: other } of keys) {
        if (other.startsWith(key)) for (const eid of [...(names.get(other) ?? []), ...(aliases.get(other) ?? []), ...(bare.get(other) ?? [])]) found.add(eid);
      }
      return [...found].map((eid) => ({ eid, fame: fame(eid) }));
    },
    another: (text, own) => {
      const typed = teamWords(text);
      // Typed with the article of an alias ("La Dalvia") it is that team, not a word of any other.
      const withArticle = aliasKey(text) === typed.join('') ? [] : aliases.get(aliasKey(text)) ?? [];
      if (withArticle.length > 0 && !withArticle.some((eid) => own.has(eid))) return true;
      const ownFame = Math.max(0, ...[...own].map(fame));
      const held = names.get(typed.join('')) ?? [];
      const namesakes = held.filter((eid) => !own.has(eid));
      // Its own whole name too: only a namesake that somebody means by it, or that is written just so.
      if (namesakes.some((eid) => namesakes.length === held.length || fame(eid) > ownFame * DOMINANT_RATIO || called(eid, text))) return true;
      const holders = known(text);
      if (!scripts.has(scriptOf(text))) {
        // Only aliases in this script: one as long as the team's own name is that name, a shorter one is a word of it.
        const read = directory.identify(text);
        const whole = [...holders, ...directory.namesakes(text), ...(read.kind === 'entity' ? [read.eid] : [])];
        if (whole.some((eid) => !own.has(eid) && fame(eid) >= DOMINANT_MIN_FAME && length(eid) <= typed.length)) return true;
      }
      const others = holders.filter((eid) => !own.has(eid) && fame(eid) >= DOMINANT_MIN_FAME);
      if (others.length === 0) return false;
      const best = Math.max(...others.map(fame));
      // One of several that go by it: a word of them all, unless it is said of one of the others alone.
      if (holders.some((eid) => own.has(eid))) return holders.filter((eid) => fame(eid) > best * DOMINANT_RATIO).length === 1;
      // A nickname is nobody else's word, however well known.
      return ownFame < best * AS_KNOWN_RATIO || (scripts.has(scriptOf(text)) && others.some((eid) => !wordOf(eid, typed)));
    },
  };
}

const teamNames = new WeakMap<Directory, readonly TeamNames[]>();
/** The clubs or national teams of a release, for the shared reader. The loader makes them in steps before the first use. */
export function teamNamesOf(directory: Directory): readonly TeamNames[] {
  const known = teamNames.get(directory);
  if (known) return known;
  const made = [finishIndex(teamNamesSteps(directory))];
  teamNames.set(directory, made);
  return made;
}
export async function loadTeamNames(directory: Directory): Promise<TeamNames> {
  const names = await loadIndex(teamNamesSteps(directory));
  teamNames.set(directory, [names]);
  return names;
}

/** The one open slot of a list of clubs or national teams that a word of its name is enough for. */
function partOfOpenSlot(directory: Directory, slots: readonly ListedSlot[], found: ReadonlySet<number>, text: string): number | null {
  let held = heldBoard(directory, slots);
  if (!held) {
    const all = slots.map((slot) => (typeof slot === 'string' ? slot : slot.eid));
    const entries = slots.map((slot): NameEntry => {
      const teams = (typeof slot === 'string' ? [slot] : [slot.eid, ...(slot.also ?? [])]).map((eid) => ({ ...nameEntry(directory, eid), known: directory.entity(eid)?.known ?? '' }));
      return { names: teams.flatMap((team) => [...team.names, team.known]), aliases: teams.flatMap((team) => team.aliases ?? []), teams: teams.map((team) => team.pid!) };
    });
    held = holdBoard(directory, slots, all, nameList(entries, { people: false }));
  }
  const teams = teamNamesOf(directory);
  // (A country is no word of a club's name either.)
  const all = [...teams, ...currentTeamNames()];
  const part = readPartOfOne(held.list, text, (slot) => !found.has(slot), teams, all);
  if (part !== null) return part;
  const far = farTeam(held.list, text, teams, all) ?? nearestListed(held.list, text, currentFootballerNames(), teams, all);
  return far !== null && !found.has(far) ? far : null;
}

/**
 * The list's own judge, and for a text it cannot place, or takes for somebody not on the list, the shared reader: it can
 * only turn that into an open slot, never a costly answer into a free one. Then a text listed for a man of the list only
 * where he is an answer (`ownOfBoard`): it is him, whoever off the list it was taken for, and said again it is "already said".
 */
export function judge(directory: Directory, list: readonly ListedSlot[], found: ReadonlySet<number>, text: string, picked?: string | null, paid?: ReadonlySet<string>): Verdict {
  const own = judgeByDirectory(directory, list, found, text, picked, paid);
  // "Dostrova B" is another side than Dostrova, whoever is on the list.
  if (!picked && config.NAME_NEAREST_LISTED === 'on' && TEAM_KINDS.has(directory.kind)) {
    const read = own.kind === 'right' || own.kind === 'repeat' ? [directory, directory.russian, directory.greek, directory.arabic].flatMap((side) => side?.entity(own.eid) ?? []) : [];
    if (isOtherSide(text, read.flatMap((team) => [team.name, team.known, ...team.aliases]))) return read.length > 0 ? { kind: 'unknown' } : own;
  }
  if (picked || own.kind === 'right') return own;
  const slots = eidsOf(list);
  const inPlace = (): Verdict | null => {
    const eid = ownOfBoard(directory, list, () => slots, text, (typed) => {
      const said = judgeByDirectory(directory, list, new Set(), typed);
      return said.kind === 'right' ? said.eid : readOnBoard(directory, list, () => slots, typed);
    });
    const slot = eid === null ? -1 : slots.indexOf(slotReader(directory, list, found)(eid));
    return slot < 0 ? null : { kind: found.has(slot) ? 'repeat' : 'right', slot, eid: slots[slot]! };
  };
  if (own.kind === 'wrong' && paid?.has(own.eid)) return inPlace() ?? own;
  if (TEAM_KINDS.has(directory.kind)) {
    const slot = partOfOpenSlot(directory, list, found, text);
    return slot === null ? own : { kind: 'right', slot, eid: slots[slot] };
  }
  if (own.kind === 'repeat') return own;
  const again = saidAgain(directory, list, found, text);
  if (again) return again;
  const eid = readOnBoard(directory, list, () => slots, text);
  const slot = eid === null ? -1 : slots.indexOf(slotReader(directory, list, found)(eid));
  if (slot >= 0 && !found.has(slot)) return { kind: 'right', slot, eid: slots[slot] };
  const his = inPlace();
  if (his) return his;
  const before = own.kind === 'wrong' ? foundByName(directory, list, found, text, own.eid) : null;
  if (before) return before;
  const near = nearestOnBoard(directory, list, () => slots, text);
  const nearSlot = near === null ? -1 : slots.indexOf(slotReader(directory, list, found)(near));
  return nearSlot >= 0 && !found.has(nearSlot) ? { kind: 'right', slot: nearSlot, eid: slots[nearSlot]! } : own;
}

/**
 * The slot this very name found already, when nobody still open on the list has the name: the player says the same man
 * again, and that costs nothing, however many namesakes the release holds. A typo only when the man it is read as has
 * two records.
 */
function foundByName(directory: Directory, list: readonly ListedSlot[], found: ReadonlySet<number>, text: string, eid: string): Verdict | null {
  if (isTypoReading(directory, text) && directory.entity(eid)?.records === undefined) return null;
  const slots = eidsOf(list);
  const listed = sharedReadings(directory, text).map((other) => slots.indexOf(slotReader(directory, list, found)(other))).filter((i) => i >= 0);
  const slot = listed.find((i) => found.has(i));
  return slot === undefined || (!isTypoReading(directory, text) && listed.some((i) => !found.has(i))) ? null : { kind: 'repeat', slot, eid: slots[slot]! };
}

/**
 * The slot the very same name was right for on the list as it was before anybody was found, when it is found now and nobody
 * still open has the name. For the names `foundByName` leaves out: one that asks "which one?" now, or that is spelt alike
 * for two Latin surnames. `found` holds slots of the list only (wrong answers are `paid`), so a wrong is never what it repeats.
 */
function saidAgain(directory: Directory, list: readonly ListedSlot[], found: ReadonlySet<number>, text: string): Verdict | null {
  if (found.size === 0 || isTypoReading(directory, text)) return null;
  const first = judgeByDirectory(directory, list, new Set(), text);
  if (first.kind !== 'right' || !found.has(first.slot)) return null;
  const slots = eidsOf(list);
  const own = slotReader(directory, list, found);
  const holders = directory.namesakes(text).map((eid) => slots.indexOf(own(eid))).filter((slot) => slot >= 0);
  // (A star a letter away from somebody nobody knows is a typo: he does not hold the name.)
  return holders.includes(first.slot) && holders.every((slot) => found.has(slot)) ? { ...first, kind: 'repeat' } : null;
}

const eidsOf = (list: readonly ListedSlot[]): string[] => list.map((slot) => (typeof slot === 'string' ? slot : slot.eid));

/**
 * Who an entity is on this list. Whoever a slot also stands for is that slot: shown, counted and repeated as the slot's
 * own entity. So is a footballer's other record; a list that names both pays for one man once, so with either of them
 * found every name of his is the found one.
 */
function slotReader(directory: Directory, list: readonly ListedSlot[], found: ReadonlySet<number>): (eid: string) => string {
  const slots = eidsOf(list);
  const standsFor = new Map(list.flatMap((slot) => (typeof slot === 'string' ? [] : (slot.also ?? []).map((eid) => [eid, slot.eid] as const))));
  return (eid) => {
    const his = (directory.entity(eid)?.records ?? [eid]).map((record) => standsFor.get(record) ?? record);
    const listed = his.filter((record) => slots.includes(record));
    return listed.find((record) => found.has(slots.indexOf(record))) ?? listed[0] ?? his[0];
  };
}

/** Nobody is left to name: every slot is found, or is a second record of a man who is. */
export function allNamed(directory: Directory, list: readonly ListedSlot[], found: ReadonlySet<number>): boolean {
  const named = everyRecord(list.flatMap((slot, i) => (!found.has(i) ? [] : typeof slot === 'string' ? [slot] : [slot.eid, ...(slot.also ?? [])])), directory.entity);
  return eidsOf(list).every((eid) => named.has(eid));
}

function judgeByDirectory(directory: Directory, list: readonly ListedSlot[], found: ReadonlySet<number>, text: string, picked?: string | null, paid?: ReadonlySet<string>): Verdict {
  const slots = eidsOf(list);
  const own = slotReader(directory, list, found);
  const byPick = Boolean(picked && directory.entity(picked));
  const identity: Identity = byPick ? { kind: 'entity', eid: picked! } : directory.identify(text);
  const isOpen = (e: string) => { const slot = slots.indexOf(own(e)); return slot >= 0 && !found.has(slot); };
  if (identity.kind === 'ambiguous') {
    const shared = judgeShared(directory, slots, own, found, text, paid);
    const star = shared?.kind === 'wrong' && !paid?.has(shared.eid) ? misspeltStar(directory, text, slots) : null;
    if (star && !found.has(slots.indexOf(star))) return verdictOn(slots, found, star);
    if (shared && (shared.kind !== 'wrong' || paid?.has(shared.eid))) return shared;
    const read = readInScript(directory, slots, own, isOpen, text);
    return read === null ? shared ?? identity : read === 'ask' ? { kind: 'ambiguous' } : verdictOn(slots, found, read);
  }
  if (identity.kind !== 'entity') return identity;
  let eid = own(identity.eid);
  // Only a costly wrong is rescued, and only to an open slot: a wrong already paid for (the daily's repeatWrong) or a
  // namesake already found keeps the costly reading, so no rescue ever turns into a free verdict.
  if (!byPick && isOpen(eid)) eid = own(ownNameFirst(directory, text, identity.eid, isOpen));
  if (!byPick && !slots.includes(eid) && !paid?.has(eid)) {
    const read = readInScript(directory, slots, own, isOpen, text);
    if (read === 'ask') return { kind: 'ambiguous' };
    const there = read ?? boardNamesake(directory, text, eid, (e) => slots.includes(own(e))) ?? misspeltStar(directory, text, slots);
    if (there && !found.has(slots.indexOf(own(there)))) eid = own(there);
  }
  return verdictOn(slots, found, eid);
}

function verdictOn(slots: readonly string[], found: ReadonlySet<number>, eid: string): Verdict {
  const slot = slots.indexOf(eid);
  if (slot < 0) return { kind: 'wrong', eid };
  return found.has(slot) ? { kind: 'repeat', slot, eid } : { kind: 'right', slot, eid };
}
