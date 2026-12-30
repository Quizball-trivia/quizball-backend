import type postgres from 'postgres';
import { LANGS, seeded, type Clue, type Text12 } from '../../src/modules/harness/harness.days.facts.js';

// Invented football for the daily makers: clubs, footballers and careers that exist nowhere.

export const text = (s: string): Text12 => Object.fromEntries(LANGS.map((l) => [l, `${s} ${l === 'en' ? '' : l}`.trim()])) as Text12;
const SYL = ['Zor', 'Quib', 'Vlem', 'Trax', 'Plon', 'Dref', 'Skiv', 'Murn', 'Bolt', 'Yeld', 'Crast', 'Fumb'];
export const word = (i: number): string => `${SYL[i % 12]}${SYL[Math.floor(i / 12) % 12]!.toLowerCase()}`;
export const uuid = (i: number): string => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;

const PLACES = ['gb-eng', 'es', 'it'] as const;
const PLACE = new Map(Array.from({ length: 144 }, (_, i) => [word(i).toLowerCase(), PLACES[i % 3]!]));
/** Where the invented clubs play: put into harness.days.places.js by every test that needs it (`vi.mock`). */
export const inventedPlaces = <T extends { countryOf(ref: string): string | null; countryOfName(name: string): string | null }>(real: T): T => ({
  ...real,
  countryOf: (ref: string) => PLACE.get(ref.replace(/^club:(?:wl-)?|-fc$/g, '')) ?? real.countryOf(ref),
  countryOfName: (name: string) => PLACE.get(name.split(' | ')[0]!) ?? real.countryOfName(name),
});
const placeOf = (ref: string): string => PLACE.get(ref.slice('club:'.length, -'-fc'.length))!;

export interface Club { ref: string; key: string; name: string }
export interface Player { id: string; name: string; fame: number; clubs: string[] }

/** `clubs` invented clubs and `players` footballers, best known first, each at `least` to `least + 2` of the clubs. */
export function universe(clubs: number, players: number, seed = 7, least = 2): { clubs: Club[]; players: Player[] } {
  const random = seeded(seed);
  const all = Array.from({ length: clubs }, (_, i) => ({ ref: `club:${word(i).toLowerCase()}-fc`, key: `${word(i).toLowerCase()}-fc`, name: `${word(i)} FC` }));
  return {
    clubs: all,
    players: Array.from({ length: players }, (_, i) => {
      const at = new Set<string>();
      const spells = least + Math.floor(random() * 3);
      while (at.size < spells) at.add(all[Math.floor(random() * clubs)]!.ref);
      return { id: uuid(i + 1), name: `${word(i + 5)} ${word(i * 7 + 3)}son`, fame: Math.max(1, Math.round(100 * (1 - i / players) ** 1.4)), clubs: [...at] };
    }),
  };
}

export const listsOf = (u: { clubs: Club[]; players: Player[] }, minFame = 12): Clue[] =>
  u.clubs.map((c) => ({ ref: c.ref, family: 'club', how: 'invented', label: text(c.name), players: new Set(u.players.filter((p) => p.fame >= minFame && p.clubs.includes(c.ref)).map((p) => p.id)) }));

export const RELEASE = '2026-01-01-invented';
export const VERSION = uuid(900_001);

/** Fills an isolated local database with the invented football. The connection must skip foreign keys (`session_replication_role`). */
export async function storeUniverse(sql: postgres.Sql, u: { clubs: Club[]; players: Player[] }, more: Clue[] = []): Promise<void> {
  await sql`DELETE FROM football_grid_criterion_players`;
  await sql`DELETE FROM football_grid_criterion_bindings`;
  await sql`DELETE FROM football_grid_criteria`;
  await sql`DELETE FROM football_grid_criterion_definitions`;
  await sql`DELETE FROM football_grid_judge_players`;
  await sql`DELETE FROM football_grid_judge_versions`;
  await sql`DELETE FROM football_grid_content_releases`;
  await sql`DELETE FROM football_grid_ruled_out`;
  await sql`DELETE FROM football_grid_ruled_out_clues`;
  await sql`DELETE FROM football_grid_sheets`;
  await sql`DELETE FROM football_grid_ar_names`;
  await sql`DELETE FROM wordgame_players`;
  await sql`DELETE FROM wordgame_releases`;
  await sql`INSERT INTO wordgame_releases (id, fingerprint, matcher_version, players) VALUES (${RELEASE}, 'invented-fingerprint', 1, ${u.players.length})`;
  await sql`INSERT INTO wordgame_players ${sql(u.players.map((p) => ({ release_id: RELEASE, pid: p.id, name: p.name, game_name: p.name.toLowerCase(), fame: p.fame, aliases: [] as string[] })))}`;
  await sql`INSERT INTO football_grid_judge_versions (id, label, status, source, checksums, counts, ready_at, activated_at) VALUES (${VERSION}, 'invented', 'active', '{}', '{}', '{}', now(), now())`;
  await sql`INSERT INTO football_grid_judge_players ${sql(u.players.map((p) => ({ judge_version_id: VERSION, football_player_id: p.id, name_en: p.name, name_ka: `${p.name} ka`, name_ru: `${p.name} ru`, name_el: `${p.name} el` })))}`;
  await sql`INSERT INTO football_grid_content_releases (id, version, status, alias_version, resolver_policy_version, manifest_checksum, approved_by, approved_at, published_at) VALUES (${uuid(900_002)}, 1, 'published', 1, 1, ${'invented'.repeat(5)}, 'test', now(), now())`;
  const all = [...listsOf(u, 0), ...more];
  for (const [i, c] of all.entries()) {
    const definition = uuid(800_000 + i);
    await sql`INSERT INTO football_grid_criterion_definitions (id, definition_key, family, subtype, entity_ref, semantic_version, predicate) VALUES (${definition}, ${`def:${c.ref}:${c.how}`}, ${c.family}, 'invented', ${c.ref}, 1, ${c.how})`;
    const l = c.label!;
    await sql`INSERT INTO football_grid_criteria ${sql([{ id: uuid(700_000 + i), release_id: uuid(900_002), criterion_key: c.ref, family: c.family, subtype: 'invented', difficulty: 'easy', familiarity_score: 50, ...Object.fromEntries(LANGS.map((x) => [`label_${x}`, l[x]])) }] as never[])}`;
    await sql`INSERT INTO football_grid_criterion_bindings (judge_version_id, criterion_id, definition_id, status, reason) VALUES (${VERSION}, ${uuid(700_000 + i)}, ${definition}, 'bound', 'invented')`;
    if (c.players.size) await sql`INSERT INTO football_grid_criterion_players ${sql([...c.players].map((id) => ({ judge_version_id: VERSION, definition_id: definition, football_player_id: id, proof_ref: 'invented' })))}`;
  }
}

/** The trophies and the country of each; '' for Europe. */
const TROPHIES = { 'trophy:premier-league-title': ['Premier League', 'gb-eng'], 'trophy:fa-cup': ['FA Cup', 'gb-eng'], 'trophy:la-liga-title': ['La Liga', 'es'], 'trophy:copa-del-rey': ['Copa del Rey', 'es'],
  'trophy:serie-a-title': ['Serie A', 'it'], 'trophy:coppa-italia': ['Coppa Italia', 'it'], 'trophy:uefa-champions-league': ['UEFA Champions League', ''], 'trophy:uefa-europa-league': ['UEFA Europa League', ''] } as const;
type Trophy = keyof typeof TROPHIES;
/** The first of his clubs that can have won it. */
const wonWith = (p: Player, t: Trophy): number => p.clubs.findIndex((c) => TROPHIES[t][1] === '' || placeOf(c) === TROPHIES[t][1]);

const LEAGUES = { 'league:premier-league': ['England', 'gb-eng'], 'league:la-liga': ['Spain', 'es'], 'league:serie-a': ['Italy', 'it'] } as const;
/** The countries of those leagues, as the stored cards show them. */
export const COUNTRIES = [['gb-eng', 'England'], ['es', 'Spain'], ['it', 'Italy']] as const;

/** Up to six trophies for every footballer, each won with a club of its country, the leagues he played in, and the decade everyone was born in. */
export function honoursOf(u: { players: Player[] }, seed = 21): Clue[] {
  const random = seeded(seed);
  const won = new Map((Object.keys(TROPHIES) as Trophy[]).map((t) => [t, new Set<string>()]));
  for (const p of u.players) for (const t of [...won.keys()].filter((t) => wonWith(p, t) >= 0).map((t) => ({ t, at: random() })).sort((a, b) => a.at - b.at).slice(0, 4 + Math.floor(random() * 3))) won.get(t.t)!.add(p.id);
  return [
    ...[...won].map(([ref, players]) => ({ ref, family: 'trophy_award', how: 'winning-campaign-appearance', label: text(TROPHIES[ref][0]), players })),
    ...Object.entries(LEAGUES).map(([ref, [name, place]]) => ({ ref, family: 'league', how: 'invented', label: text(name), players: new Set(u.players.filter((p) => p.clubs.some((c) => placeOf(c) === place)).map((p) => p.id)) })),
    { ref: 'wildcard:born-1980s', family: 'wildcard', how: 'invented', label: text('Born in the 1980s'), players: new Set(u.players.map((p) => p.id)) },
  ];
}

/** Invented countries, managers and the wordings of the Connections links the stored boards would carry. */
export const LANDS = ['Zorland', 'Quibia', 'Vlemark', 'Traxonia'] as const;
const landOf = (p: Player): string => LANDS[Number(p.id.slice(-3)) % LANDS.length]!;
export const bornOf = (p: Player): string => `${1984 + (Number(p.id.slice(-3)) % 5)}-03-04`;
export const landsOf = (u: { players: Player[] }): Clue[] =>
  LANDS.map((name) => ({ ref: `country:${name.toLowerCase()}`, family: 'country', how: 'invented', label: text(name), players: new Set(u.players.filter((p) => landOf(p) === name).map((p) => p.id)) }));
/** Each manager led one club all those years; the page he has says so. */
export const managersOf = (u: { clubs: Club[]; players: Player[] }, n = 6): Array<Clue & { managed: string[] }> =>
  u.clubs.slice(0, n).map((c, i) => ({ ref: `manager:invented-${i}`, family: 'manager', how: 'invented', label: text(`Boss ${word(i + 60)}`), managed: [`2003-2016 ${c.name}`], players: new Set(u.players.filter((p) => p.clubs.includes(c.ref)).map((p) => p.id)) }));
export const linkTexts = (u: { clubs: Club[] }): Array<{ key: string; text: Text12 }> => [
  ...u.clubs.map((c) => ({ key: c.ref, text: text(`Played for ${c.name}`) })),
  ...LANDS.map((l) => ({ key: `nation:${l.toLowerCase()}`, text: text(`${l} internationals`) })),
  ...Object.entries(TROPHIES).map(([ref, [name]]) => ({ key: ref.replace(':uefa-', ':').replace(/-title$/, ''), text: text(`Won the ${name}`) })),
  { key: 'born:1986', text: text('Born in 1986') },
];

/** The career page of an invented footballer whose career is over, and the bits of the clues it rules out. */
export function pageOf(p: Player, u: { clubs: Club[] }, more: readonly Clue[]): Record<string, unknown> {
  const names = new Map(u.clubs.map((c) => [c.ref, c.name]));
  return {
    page: p.name, born: bornOf(p), 'national teams': [`2006-2012 ${landOf(p)} [20 caps]`],
    clubs: p.clubs.map((c, i) => `${2004 + i * 2}-${2006 + i * 2} ${names.get(c)} [${20 + i} league games]`),
    honours: more.filter((c) => c.family === 'trophy_award' && c.players.has(p.id)).map((c) => { const i = wonWith(p, c.ref as Trophy); return `${names.get(p.clubs[i]!)}: ${TROPHIES[c.ref as Trophy][0]} ${2004 + i * 2}\u2013${String(5 + i * 2).padStart(2, '0')}`; }),
  };
}

/** Career pages, ruled-out clues, portraits and Arabic names for everyone. */
export async function storeCareers(sql: postgres.Sql, u: { clubs: Club[]; players: Player[] }, more: Clue[]): Promise<void> {
  await sql`CREATE SCHEMA IF NOT EXISTS storage`;
  await sql`CREATE TABLE IF NOT EXISTS storage.objects (bucket_id text, name text)`;
  await sql`DELETE FROM storage.objects`;
  await sql`DELETE FROM football_players WHERE id = ANY(${u.players.map((p) => p.id)})`;
  const refs = [...u.clubs.map((c) => c.ref), ...more.map((c) => c.ref)];
  const lists = new Map([...listsOf(u, 0), ...more].map((c) => [c.ref, c.players]));
  await sql`INSERT INTO football_grid_ruled_out_clues ${sql(refs.map((clue_key, bit) => ({ clue_key, bit })))}`;
  await sql`INSERT INTO football_players ${sql(u.players.map((p, i) => ({ id: p.id, transfermarkt_id: String(5_000_000 + i), name: p.name, date_of_birth: bornOf(p), data_quality_status: 'usable' })))}`;
  for (const [i, p] of u.players.entries()) {
    const bits = refs.map((r) => (lists.get(r)!.has(p.id) ? '0' : '1')).join('');
    await sql`INSERT INTO football_grid_ruled_out (player_id, source_id, dob, release, clues, expires_at) VALUES (${p.id}, ${String(5_000_000 + i)}, ${bornOf(p)}, 'invented', ${bits}::text::varbit, now() + interval '1 day')`;
    await sql`INSERT INTO football_grid_sheets (key, page_url, observed_at, digest, sheet, expires_at)
      VALUES (${`player:${p.id}`}, 'https://en.wikipedia.org/wiki/Invented', now(), 'invented', ${sql.json(pageOf(p, u, more) as never)}, now() + interval '1 day')`;
  }
  for (const m of managersOf(u)) await sql`INSERT INTO football_grid_sheets (key, page_url, observed_at, digest, sheet, expires_at)
    VALUES (${m.ref}, 'https://en.wikipedia.org/wiki/Invented', now(), 'invented', ${sql.json({ managed: m.managed })}, now() + interval '1 day')`;
  await sql`INSERT INTO football_grid_ar_names ${sql(u.players.map((p) => ({ football_player_id: p.id, name_ar: `${p.name} ar` })))}`;
  await sql`INSERT INTO storage.objects ${sql(u.players.map((p) => ({ bucket_id: 'imgs', name: `football-grid/v1/players/${p.id}.webp` })))}`;
}

/** What the invented loaded Minesweeper days asked: a claim, everyone it is true of and a few it is not. */
export interface AskedClaim { text: Text12; fits: (p: Player) => boolean }
const clubIn = (p: Player, year: number): string | undefined => p.clubs[Math.floor((year - 2004) / 2)];
export const metAtClub = (a: Player, b: Player): boolean => a.id !== b.id && a.clubs.some((c, i) => b.clubs[i] === c);
export const mateListOf = (star: Player, players: Player[]): Clue =>
  ({ ref: `teammate:${star.id}`, family: 'teammate', how: 'same-club-season', label: text(star.name), players: new Set(players.filter((p) => metAtClub(star, p)).map((p) => p.id)) });
export function askedClaims(u: { clubs: Club[]; players: Player[] }): AskedClaim[] {
  const n = (p: Player) => Number(p.id.slice(-3));
  const born = (p: Player) => Number(bornOf(p).slice(0, 4));
  return [
    ...u.clubs.map((c) => ({ text: text(`Played for ${c.name}`), fits: (p: Player) => p.clubs.includes(c.ref) })),
    ...u.clubs.flatMap((c) => [2004, 2006, 2008, 2010].map((y) => ({ text: text(`Played for ${c.name} in ${y}/${String(y + 1).slice(2)}`), fits: (p: Player) => clubIn(p, y) === c.ref }))),
    ...u.clubs.slice(0, 5).map((c, i) => ({ text: text(`Were in ${c.name}'s matchday squad for the ${2007 + (i % 2) * 2} Invented Cup final`), fits: (p: Player) => clubIn(p, 2006 + (i % 2) * 2) === c.ref })),
    ...[0, 1, 2, 3].map((i) => ({ text: text(`Played in the ${2004 + i}/0${5 + i} Invented League ${'ABCD'[i]}`), fits: (p: Player) => n(p) % 4 !== i })),
    ...LANDS.flatMap((l, i) => [2006, 2010].map((y) => ({ text: text(`Played for ${l} at the ${y} World Cup`), fits: (p: Player) => n(p) % 3 === i }))),
    // Every second one who plays for a country was born elsewhere.
    ...LANDS.map((l, i) => ({ text: text(`Born in ${l}`), fits: (p: Player) => n(p) % 3 === i && n(p) % 2 === 0 })),
    ...u.players.slice(0, 6).map((star) => ({ text: text(`Were ${star.name}'s teammates at a club`), fits: (p: Player) => metAtClub(star, p) })),
    { text: text('Born before 1986'), fits: (p) => born(p) < 1986 },
    { text: text('Born in 1986 or later'), fits: (p) => born(p) >= 1986 },
    { text: text('Are goalkeepers'), fits: (p) => n(p) % 5 === 0 },
    { text: text('Are 1.85 m or taller'), fits: (p) => n(p) % 2 === 0 },
  ];
}

/** The facts were corrected: he never played for this club. The answer set, his page and what his career rules out all say so. */
export async function neverPlayedFor(sql: postgres.Sql, id: string, club: Club): Promise<void> {
  await sql`DELETE FROM football_grid_criterion_players cp USING football_grid_criterion_definitions d WHERE d.id = cp.definition_id AND d.entity_ref = ${club.ref} AND cp.football_player_id = ${id}`;
  await sql`UPDATE football_grid_ruled_out r SET clues = set_bit(r.clues::bit varying, c.bit, 1) FROM football_grid_ruled_out_clues c WHERE c.clue_key = ${club.ref} AND r.player_id = ${id}`;
  await sql`UPDATE football_grid_sheets SET sheet = jsonb_set(sheet, '{clubs}', (SELECT coalesce(jsonb_agg(l), '[]') FROM jsonb_array_elements_text(sheet->'clubs') l WHERE l NOT LIKE ${`%${club.name}%`})) WHERE key = ${`player:${id}`}`;
}
