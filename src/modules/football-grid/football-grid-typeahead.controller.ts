import { createHash, type Hash } from 'node:crypto';
import type { Request, Response } from 'express';
import { logger } from '../../core/logger.js';
import { AppError } from '../../core/errors.js';
import { loadIndex, sortedRuns } from '../../core/index-build.js';
import { footballGridEligibilityRepo } from './football-grid-eligibility.repo.js';
import { setFootballGridRosterNames } from './football-grid-roster-names.js';
import { footballGridRosterRepo, type RosterFactsRow } from './football-grid-roster.repo.js';
import { fillSuggestions, GRID_SUGGEST_LIMIT, GridSuggestIndex, namesakeFame } from './football-grid-suggest.js';

export interface FootballGridTypeaheadPlayer {
  id: string;
  nameEn: string;
  nameKa: string | null;
  nameRu: string | null;
  nameEl: string | null; nameAr?: string | null;
}

/**
 * What tells one footballer from another of the same name in the suggestions: his year of birth, country, position
 * and photo. Kept beside the roster, not in it: the roster download stays as it was.
 */
export interface FootballGridTypeaheadFacts {
  born?: number;
  /** The country's name in English, and its code as the players table holds it. */
  nat?: string;
  natCode?: string;
  pos?: 'GK' | 'DEF' | 'MID' | 'FWD';
  img?: string;
}

interface TypeaheadPayload {
  releaseId: string;
  /** Every published release that contributed players; the cache key, since any of them can change the roster. */
  releaseKey: string;
  /** The key of the search index alone: the roster, and who is well known among men of one name. Never sent. */
  searchKey: string;
  players: FootballGridTypeaheadPlayer[];
  facts: ReadonlyMap<string, FootballGridTypeaheadFacts>;
  /** Only for the order of men of one name; never sent. */
  fame: ReadonlyMap<string, number>;
}

function factsOf(row: RosterFactsRow): FootballGridTypeaheadFacts | null {
  const born = Number(row.born);
  const pos = row.position_group?.trim().toUpperCase();
  const facts: FootballGridTypeaheadFacts = {
    ...(Number.isInteger(born) && born > 1850 && born < 2100 ? { born } : {}),
    ...(row.nationality?.trim() ? { nat: row.nationality.trim() } : {}),
    ...(row.nationality_code?.trim() ? { natCode: row.nationality_code.trim() } : {}),
    ...(pos === 'GK' || pos === 'DEF' || pos === 'MID' || pos === 'FWD' ? { pos } : {}),
    ...(row.image_url?.trim() ? { img: row.image_url.trim() } : {}),
  };
  return Object.keys(facts).length > 0 ? facts : null;
}

/** The search index of the roster in use. The one before it answers until the new one is built. */
let search: { searchKey: string; index: GridSuggestIndex } | null = null;
let building: { searchKey: string; index: Promise<GridSuggestIndex> } | null = null;

/** The little-known footballers of the answers in use. An answer list never changes, so each is read once per process. */
const LITTLE_KNOWN_PAGE = 5_000;
let littleKnown: { versionId: string | null; index: GridSuggestIndex } | null = null;
let littleKnownLoading: Promise<void> | null = null;

// One payload per release, refreshed before expiry: the roster only changes when a
// new content release is published, so a short in-process TTL just bounds how
// long a freshly published release takes to reach clients.
const CACHE_TTL_MS = 5 * 60 * 1000;
let refreshTimer: ReturnType<typeof setTimeout> | undefined;
let cached: { payload: TypeaheadPayload; expiresAt: number; fingerprint: string } | null = null;

let pending: Promise<TypeaheadPayload | null> | null = null;

/** Admin renames drop this replica's roster at once; others refresh within the TTL. */
export function resetFootballGridTypeaheadCache(): void {
  clearTimeout(refreshTimer);
  refreshTimer = undefined;
  cached = null;
  pending = null;
  search = null;
  building = null;
}

async function loadTypeaheadPayload(): Promise<TypeaheadPayload | null> {
  const rows = await footballGridRosterRepo.published();
  if (rows.length === 0) return null;
  const usable = await footballGridEligibilityRepo.getUsableRosterPlayers();
  return loadIndex(buildPayload(rows, usable));
}

const SLICE = 2_000;
const collator = new Intl.Collator();

/** In slices: tens of thousands of footballers in one go held every game on the process up for up to a second. */
function* buildPayload(
  rows: Awaited<ReturnType<typeof footballGridRosterRepo.published>>,
  usable: Awaited<ReturnType<typeof footballGridEligibilityRepo.getUsableRosterPlayers>>,
): Generator<void, TypeaheadPayload> {
  const byId = new Map<string, FootballGridTypeaheadPlayer>();
  // Footballers a shared judge version can credit, whether or not any release lists them (a player added by a fact,
  // or one the generator dropped for lacking a Georgian name). Still a general roster: nothing per cell.
  const facts = new Map<string, FootballGridTypeaheadFacts>();
  const fame = new Map<string, number>();
  const remember = (id: string, row: RosterFactsRow) => { const n = namesakeFame(Number(row.peak_value_eur) || null, Number(row.born) || null); if (n > 0) fame.set(id, n); };
  let done = 0;
  for (const row of rows) {
    if (++done % SLICE === 0) yield;
    byId.set(row.id, { id: row.id, nameEn: row.name_en, nameKa: row.name_ka, nameRu: row.name_ru, nameEl: row.name_el, nameAr: row.name_ar });
    const known = factsOf(row);
    if (known) facts.set(row.id, known);
    remember(row.id, row);
  }
  for (const { facts: known, ...player } of usable) {
    if (++done % SLICE === 0) yield;
    const listed = byId.get(player.id);
    if (!listed) byId.set(player.id, player);
    else byId.set(player.id, { ...listed, nameKa: listed.nameKa ?? player.nameKa, nameRu: listed.nameRu ?? player.nameRu, nameEl: listed.nameEl ?? player.nameEl, nameAr: listed.nameAr ?? player.nameAr });
    const own = factsOf(known);
    if (own && !facts.has(player.id)) facts.set(player.id, own);
    if (!fame.has(player.id)) remember(player.id, known);
  }
  const players = yield* sortedRuns([...byId.values()], (a, b) => collator.compare(a.nameEn, b.nameEn));
  // Names can be added to a release in place (Russian and Greek aliases), so the key also covers the roster itself,
  // and what the suggestions say about each footballer.
  const hash = createHash('sha1');
  yield* hashList(hash, players);
  yield* hashList(hash, yield* sortedRuns([...facts], ([a], [b]) => (a < b ? -1 : 1)));
  const releaseKey = `${rows[0].release_key}:${hash.digest('hex').slice(0, 16)}`;
  const fameHash = createHash('sha1');
  yield* hashList(fameHash, yield* sortedRuns([...fame], ([a], [b]) => (a < b ? -1 : 1)));
  return { releaseId: rows[0].release_id, releaseKey, searchKey: `${releaseKey}:${fameHash.digest('hex').slice(0, 16)}`, players, facts, fame };
}

/** The same bytes as `JSON.stringify(list)`, a slice at a time. */
function* hashList(hash: Hash, list: readonly unknown[]): Generator<void, void> {
  hash.update('[');
  for (let i = 0; i < list.length; i += SLICE) {
    hash.update((i > 0 ? ',' : '') + JSON.stringify(list.slice(i, i + SLICE)).slice(1, -1));
    yield;
  }
  hash.update(']');
}

// One query per replica, even when the first players arrive during warm-up.
// An admin rename detaches the old promise so it cannot repopulate the cache.
export function loadGridRoster(): Promise<TypeaheadPayload | null> {
  if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.payload);
  return refreshRoster();
}

function refreshRoster(): Promise<TypeaheadPayload | null> {
  if (pending) return pending;
  const inUse = cached;
  const loading: Promise<TypeaheadPayload | null> = (async () => {
    // Taken before the names are read: a change in between shows as another fingerprint at the next refresh.
    const fingerprint = await footballGridRosterRepo.fingerprint();
    const payload = inUse && inUse.fingerprint === fingerprint ? inUse.payload : await loadTypeaheadPayload();
    return { payload, fingerprint };
  })().then(({ payload, fingerprint }) => {
    if (pending !== loading) return payload;
    clearTimeout(refreshTimer);
    cached = payload ? { payload, expiresAt: Date.now() + CACHE_TTL_MS, fingerprint } : null;
    if (payload) {
      if (payload !== inUse?.payload) setFootballGridRosterNames(payload.players);
      // Leave at least 30s for the query. Jitter spreads replicas after a deploy.
      // On failure the original expiry stands and the next cold read retries.
      refreshTimer = setTimeout(() => {
        void refreshRoster().catch((err: unknown) => logger.warn({ err }, 'Grid roster refresh failed'));
      }, CACHE_TTL_MS - 30_000 - Math.random() * 15_000);
      refreshTimer.unref();
      void refreshLittleKnown();
    }
    return payload;
  }).finally(() => {
    if (pending === loading) pending = null;
  });
  pending = loading;
  return loading;
}

/** Built for the roster in use only: a request that began before a rename must not bring the old names back. */
function buildSearch(payload: TypeaheadPayload): Promise<GridSuggestIndex> {
  if (search?.searchKey === payload.searchKey) return Promise.resolve(search.index);
  if (building?.searchKey === payload.searchKey) return building.index;
  const own = { searchKey: payload.searchKey, index: GridSuggestIndex.build(payload.players, payload.facts, payload.fame) };
  building = own;
  void own.index.then((index) => { if (building === own) search = { searchKey: own.searchKey, index }; }, () => undefined)
    .finally(() => { if (building === own) building = null; });
  return own.index;
}

/** Follows the answers in use; the index before the newest list keeps answering, and a failed read is tried at the next refresh. */
function refreshLittleKnown(): Promise<void> {
  if (littleKnownLoading) return littleKnownLoading;
  littleKnownLoading = (async () => {
    const versionId = await footballGridEligibilityRepo.getActiveVersion();
    if (littleKnown?.versionId === versionId) return;
    const players: FootballGridTypeaheadPlayer[] = [];
    for (let after: string | null = null; versionId !== null;) {
      const page = await footballGridEligibilityRepo.getLittleKnownPage(versionId, after, LITTLE_KNOWN_PAGE);
      for (const player of page) players.push(player);
      if (page.length < LITTLE_KNOWN_PAGE) break;
      after = page[page.length - 1].id;
    }
    players.sort((a, b) => (a.nameEn < b.nameEn ? -1 : a.nameEn > b.nameEn ? 1 : 0));
    littleKnown = { versionId, index: await GridSuggestIndex.build(players) };
    logger.info({ versionId, players: players.length }, 'Football Grid little-known names ready');
  })().catch((err: unknown) => { logger.warn({ err }, 'Football Grid little-known names could not be loaded'); })
    .finally(() => { littleKnownLoading = null; });
  return littleKnownLoading;
}

/** `current` is false while the index before the newest roster still answers. */
async function gridSearch(): Promise<{ index: GridSuggestIndex; current: boolean } | null> {
  const loaded = await loadGridRoster();
  const payload = cached?.payload ?? loaded;
  if (!payload) return null;
  const fresh = buildSearch(payload);
  if (search) return { index: search.index, current: search.searchKey === payload.searchKey };
  return { index: await fresh, current: true };
}

export async function warmGridRoster(): Promise<void> {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const roster = await loadGridRoster();
      if (roster) void buildSearch(roster).catch((err: unknown) => logger.warn({ err }, 'Grid name search could not be built'));
      logger.info({ players: roster?.players.length ?? 0, attempt }, 'Football Grid search roster warmed');
      return;
    } catch (err) {
      logger.warn({ err, attempt }, 'Football Grid search roster could not be loaded at boot');
      if (attempt === 1) await new Promise<void>(resolve => setTimeout(resolve, 5000).unref());
    }
  }
}

export const footballGridTypeaheadController = {
  /**
   * The full searchable roster for the active content release: every player
   * that appears as an answer on any published board, with bilingual display
   * names. Clients download it once per release and filter locally as the
   * user types — suggestions carry no information about which players are
   * valid for a given cell, so the list leaks nothing about the live board.
   */
  async getPlayers(req: Request, res: Response): Promise<void> {
    const payload = await loadGridRoster();
    if (!payload) {
      res.json({ releaseId: null, players: [] });
      return;
    }
    const etag = `"grid-typeahead-${createHash('sha1').update(payload.releaseKey).digest('hex').slice(0, 16)}"`;
    if (req.headers['if-none-match'] === etag) {
      res.status(304).end();
      return;
    }
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.json({ releaseId: payload.releaseId, releaseKey: payload.releaseKey, players: payload.players });
  },

  /**
   * Six names for the typed letters, each with what tells him from a namesake (year of birth, country, position,
   * photo). Depends on the letters and the language alone, so any cache may keep it.
   */
  async suggest(req: Request, res: Response): Promise<void> {
    const { q, locale } = req.validated.query as { q: string; locale: string };
    const names = await gridSearch();
    if (!names) throw new AppError('Suggestions are unavailable right now', 503);
    const known = names.index.search(q, locale);
    const short = known.length < GRID_SUGGEST_LIMIT;
    // An answer given while the little-known names are read is not the last word: no cache may keep it.
    res.setHeader('Cache-Control', names.current && (!short || (littleKnown && !littleKnownLoading)) ? 'public, max-age=600' : 'no-store');
    // Twice as many are asked for: some of them may be shown already.
    res.json({ items: short && littleKnown ? fillSuggestions(known, littleKnown.index.search(q, locale, 2 * GRID_SUGGEST_LIMIT)) : known });
  },
};
