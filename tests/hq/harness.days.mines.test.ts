import { describe, expect, it, vi } from 'vitest';
import '../setup.js';
import { inventedPlaces, askedClaims, bornOf, honoursOf, LANDS, landsOf, linkTexts, listsOf, managersOf, mateListOf, pageOf, text, universe, type Player } from './daily-makers.fixtures.js';
import { answerHash, type SeedDay } from '../../src/modules/buscaminas/buscaminas.seed.js';
import type { Career } from '../../src/modules/harness/harness.days.careers.js';
import type { Card, Claim, ShownRound } from '../../src/modules/harness/harness.days.mines.js';

vi.mock('../../src/modules/harness/harness.days.places.js', async (real) => inventedPlaces(await real<typeof import('../../src/modules/harness/harness.days.places.js')>()));
const { countryOf } = await import('../../src/modules/harness/harness.days.places.js');
const { careerOver, managedOf, nationsOf, spellsOf } = await import('../../src/modules/harness/harness.days.careers.js');
const { linksOf } = await import('../../src/modules/harness/harness.days.connections.js');
const { claimsOf, isOver, kindOf, minesweeperDay, temptingMines } = await import('../../src/modules/harness/harness.days.mines.js');

const u = universe(12, 400, 7, 4);
const honours = honoursOf(u);
const managers = managersOf(u);
const mates = u.players.slice(0, 6).map((p) => mateListOf(p, u.players));
const lists = [...listsOf(u, 0), ...honours, ...landsOf(u), ...managers, ...mates];
const refs = lists.map((c) => c.ref);
const people = u.players.slice(0, 260);
const DAY = '2027-03-01';
const careerOf = (p: Player): Career => {
  const page = pageOf(p, u, honours);
  return { spells: spellsOf(page), whole: true, born: bornOf(p), nations: nationsOf(page), honours: page.honours as string[], never: new Set(lists.filter((c) => !c.players.has(p.id)).map((c) => c.ref)), asked: new Set(refs), portrait: true, name: text(p.name) };
};
const playing = (c: Career): Career => ({ ...c, spells: c.spells.map((s, i) => (i === c.spells.length - 1 ? { ...s, now: true, to: 9999 } : s)) });
/** `active`: which footballers still play. */
const cardsOf = (active: (i: number) => boolean = () => false): Card[] => people.map((p, i) => {
  const career = active(i) ? playing(careerOf(p)) : careerOf(p);
  return { id: `c${i}`, name: p.name, img: `/buscaminas/v1/p/${i}.webp`, fame: p.fame, pid: p.id, career, countries: new Set<string>(), over: careerOver(career, DAY) };
});
const cards = cardsOf();
const claimed = askedClaims(u);
const asked = claimed.map((c) => {
  const fit = (yes: boolean) => people.flatMap((p, i) => (c.fits(p) === yes ? [`c${i}`] : []));
  return { text: c.text, yes: fit(true).slice(0, 40), no: fit(false).filter((_, i) => i % 9 === 0) };
});
const links = linksOf(linkTexts(u), lists, new Map(managers.map((m) => [m.ref, managedOf(m.managed)])), new Map(u.players.map((p) => [p.id, p.fame])));
const claims = await claimsOf(DAY, DAY, cards, asked, lists, links);
const claim = (en: string, from: Claim[] = claims): Claim => from.find((c) => c.text.en === en)!;
const playerOf = (id: string): Player => people[Number(id.slice(1))]!;

describe('Minesweeper claims', () => {
  it('knows only claims that stay as they are, and never deals another', async () => {
    expect(['Played for Zorquib', 'Played for Zorquib in 2010/11', 'Played in the 2010/11 Invented League', 'Played for Zorland at the 2010 World Cup', "Were in Zorquib's matchday squad for the 2010 Invented Cup final",
      "Were Someone's teammates at a club", 'Born before 1990', 'Born in the 1980s', 'Born in Zorland', 'Are goalkeepers', 'Are 1.90 m or taller'].map(kindOf))
      .toEqual(['club', 'season', 'league', 'cup', 'final', 'mates', 'year', 'year', 'born', 'body', 'body']);
    expect(['Play for Zorquib', 'Have more than 100 caps', 'Are still playing', 'Never won the Invented Cup', 'Have not played since 2020'].map(kindOf)).toEqual([null, null, null, null, null]);
    expect(await claimsOf(DAY, DAY, cards, [{ ...asked[0]!, text: text('Have more than 100 caps') }], [], [])).toEqual([]);
  });

  it('is right about every card it can deal, on both sides', () => {
    expect(new Set(claims.map((c) => c.kind))).toEqual(new Set(['club', 'season', 'league', 'cup', 'final', 'mates', 'year', 'born', 'body', 'nation', 'trophy', 'manager']));
    const known = new Map(claimed.map((c) => [c.text.en, c.fits]));
    for (const c of claims) {
      expect([...c.no].filter((id) => c.yes.has(id))).toEqual([]);
      const fits = known.get(c.text.en) ?? (c.kind === 'nation' ? ((p: Player) => landsOf(u).some((l) => c.text.en.startsWith(l.label!.en) && l.players.has(p.id))) : c.kind === 'manager' ? (p: Player) => managers.some((m) => c.text.en.includes(m.label!.en) && m.players.has(p.id))
        : (p: Player) => honours.some((h) => c.text.en === `Won the ${h.label!.en}` && h.players.has(p.id)));
      expect({ claim: c.text.en, wrong: [...c.yes].filter((id) => !fits!(playerOf(id))) }).toEqual({ claim: c.text.en, wrong: [] });
      expect({ claim: c.text.en, wrong: [...c.no].filter((id) => fits!(playerOf(id))) }).toEqual({ claim: c.text.en, wrong: [] });
    }
  });

  it('finds more mines than the loaded round had: whoever was at the club only in other years', () => {
    const club = u.clubs[0]!;
    const season = claim(`Played for ${club.name} in 2008/09`);
    const before = asked.find((a) => a.text.en === season.text.en)!;
    expect(season.no.size).toBeGreaterThan(before.no.length * 2);
    expect(season.near.size).toBeGreaterThan(3);
    for (const id of season.near) if (!before.no.includes(id)) expect(playerOf(id).clubs).toContain(club.ref);
    // The page has whole years: one who left in 2008 or came in 2009 may have been there, so he is no mine.
    const close = people.findIndex((p, i) => p.clubs[1] === club.ref && !before.no.includes(`c${i}`));
    expect(season.no.has(`c${close}`)).toBe(false);
  });

  it('takes no mine whose "never" could end before the day is played, except about something that is over', async () => {
    const club = u.clubs[3]!;
    const other = people.findIndex((p) => !p.clubs.includes(club.ref));
    const active = cardsOf((i) => i === other);
    const winter = await claimsOf('2027-03-01', '2027-03-20', active, asked, lists, links);
    const summer = await claimsOf('2027-06-01', '2027-06-20', active, asked, lists, links);
    const name = `Played for ${club.name}`;
    expect(claim(name, winter).no.has(`c${other}`)).toBe(true);
    expect(claim(name, summer).no.has(`c${other}`)).toBe(false);
    expect(claim(`${name} in 2008/09`, summer).no.has(`c${other}`)).toBe(true);
  });

  it('deals a season, a tournament or a final only once it is over', async () => {
    const at = (made: string) => [`Played for Zorquib in 2026/27`, 'Played in the 2026/27 Invented League', 'Played for Zorland at the 2026 World Cup', "Were in Zorquib's matchday squad for the 2027 Invented Cup final"].map((t) => isOver(t, made));
    expect(at('2026-12-24')).toEqual([false, false, false, false]);
    expect(at('2027-03-01')).toEqual([false, false, true, false]);
    expect(at('2027-07-01')).toEqual([true, true, true, false]);
    expect(at('2028-01-01')).toEqual([true, true, true, true]);
    expect(isOver('Played for Zorquib', '2026-12-24')).toBe(true);
    // The same players and mines, asked about a season still being played.
    const club = u.clubs[0]!;
    const loaded = asked.find((a) => a.text.en === `Played for ${club.name} in 2008/09`)!;
    const running = { ...loaded, text: text(`Played for ${club.name} in 2026/27`) };
    const dealt = async (made: string) => (await claimsOf(made, made, cards, [loaded, running], lists, links)).filter((c) => c.kind === 'season').map((c) => c.text.en);
    expect(await dealt(DAY)).toEqual([loaded.text.en]);
    expect(await dealt('2027-07-01')).toEqual([loaded.text.en, running.text.en]);
  });

  it('keeps generator eligibility identical to main (every=false), and flags corrected birth years when hurt-checking (every=true)', async () => {
    const loaded = asked.find((a) => /^Born (before|in \d{4} or later)/.test(a.text.en))!;
    const claims = await claimsOf(DAY, DAY, cards, [loaded], [], []);
    const one = [...claims[0]!.yes].find((id) => loaded.yes.includes(id) && cards.find((c) => c.id === id)!.career?.born)!;
    const moved = cards.map((c) => (c.id === one ? { ...c, career: { ...c.career!, born: loaded.text.en.includes('before') ? '2001-01-01' : '1931-01-01' } } : c));
    // Default generator (every=false) matches origin/main exactly: no denied filtering.
    const [gen] = await claimsOf(DAY, DAY, moved, [loaded], [], []);
    expect([gen!.yes.has(one), gen!.no.has(one), gen!.against]).toEqual([true, false, undefined]);
    // Hurt-day check (every=true) flags the corrected birth year in against.
    const [hurt] = await claimsOf(DAY, DAY, moved, [loaded], [], [], true);
    expect([hurt!.yes.has(one), hurt!.no.has(one), hurt!.against!.has(one)]).toEqual([false, false, true]);
  });

  it('asks "Born in" only where some who play for the country were born elsewhere', async () => {
    const name = `Born in ${LANDS[1]}`;
    const own = (id: string) => landsOf(u)[1]!.players.has(playerOf(id).id);
    const born = claim(name);
    expect(born.near.size).toBeGreaterThan(1);
    expect([...born.no].filter(own).sort()).toEqual([...born.near].sort());
    // With foreigners only it asks nothing but who is from there.
    const loaded = asked.find((a) => a.text.en === name)!;
    expect(await claimsOf(DAY, DAY, cards, [{ ...loaded, no: loaded.no.filter((id) => !own(id)) }], [], [])).toEqual([]);
  });

  it('takes the mines of a tournament or a final from the same country in other years', async () => {
    // Everybody's years with his national team are 2006 to 2012.
    const mines = async (en: string) => {
      const loaded = { text: text(en), yes: asked.find((a) => a.text.en === `Played for ${LANDS[0]} at the 2010 World Cup`)!.yes, no: cards.filter((c) => !landsOf(u)[0]!.players.has(c.pid!)).slice(0, 5).map((c) => c.id) };
      const [made] = await claimsOf(DAY, DAY, cards, [loaded], [], []);
      const own = (ids: Iterable<string>) => [...ids].filter((id) => landsOf(u)[0]!.players.has(playerOf(id).id)).length;
      return made ? { own: own(made.no), near: own(made.near) } : { own: 0, near: 0 };
    };
    const cup = await mines(`Played for ${LANDS[0]} at the 2014 World Cup`);
    expect(cup.own).toBeGreaterThan(20);
    expect(cup.near).toBe(cup.own);
    // Another generation: true, but no temptation.
    expect(await mines(`Played for ${LANDS[0]} at the 2018 World Cup`)).toEqual({ own: cup.own, near: 0 });
    expect(await mines(`Were in ${LANDS[0]}'s matchday squad for the 2015 Invented Cup final`)).toEqual(cup);
    expect(await mines(`Were in ${LANDS[0]}'s matchday squad for the 2019 Invented Cup final`)).toEqual({ own: cup.own, near: 0 });
    // He may have sat on the bench a year after his last cap.
    expect(await mines(`Were in ${LANDS[0]}'s matchday squad for the 2013 Invented Cup final`)).toEqual({ own: 0, near: 0 });
    expect(await mines(`Played for ${LANDS[0]} at the 2010 World Cup`)).toEqual({ own: 0, near: 0 });
    // A boy at the time is a mine, but he tempts nobody.
    const en = `Played for ${LANDS[0]} at the 2014 World Cup`;
    const loaded = { text: text(en), yes: asked.find((a) => a.text.en === `Played for ${LANDS[0]} at the 2010 World Cup`)!.yes, no: [] };
    const boy = [...(await claimsOf(DAY, DAY, cards, [loaded], [], []))[0]!.near][0]!;
    const [now] = await claimsOf(DAY, DAY, cards.map((c) => (c.id === boy ? { ...c, career: { ...c.career!, born: '2000-05-05' } } : c)), [loaded], [], []);
    expect({ mine: now!.no.has(boy), tempting: now!.near.has(boy) }).toEqual({ mine: true, tempting: false });
  });

  it('tempts with men of the country in a season, but in a final only with men who were at the club', async () => {
    const club = u.clubs[0]!;
    const here = cards.map((c) => ({ ...c, countries: new Set([countryOf(club.ref)!]) }));
    const now = await claimsOf(DAY, DAY, here, asked, lists, links);
    const strangers = (en: string) => [...claim(en, now).near].filter((id) => !playerOf(id).clubs.includes(club.ref)).length;
    const final = `Were in ${club.name}'s matchday squad for the 2007 Invented Cup final`;
    expect(strangers(`Played for ${club.name} in 2008/09`)).toBeGreaterThan(20);
    expect(claim(final, now).near.size).toBeGreaterThan(3);
    expect(strangers(final)).toBe(0);
  });

  it('proves nothing with a page it could not read in full', async () => {
    const torn = cards.map((c) => ({ ...c, career: { ...c.career!, whole: false } }));
    const now = await claimsOf(DAY, DAY, torn, asked, lists, links);
    const club = u.clubs[0]!;
    const name = `Played for ${club.name} in 2008/09`;
    const loaded = asked.find((a) => a.text.en === name)!;
    // Whoever was there only in other years was a mine; now that needs the loaded round's word.
    const more = (c: Claim) => [...c.no].filter((id) => !loaded.no.includes(id) && playerOf(id).clubs.includes(club.ref));
    expect(more(claim(name)).length).toBeGreaterThan(3);
    expect(more(claim(name, now))).toEqual([]);
    for (const c of now.filter((x) => x.kind === 'league' || x.kind === 'cup')) expect([...c.no].filter((id) => !asked.find((a) => a.text.en === c.text.en)!.no.includes(id))).toEqual([]);
  });

  it('never takes one the list or the page is unsure about', async () => {
    const club = u.clubs[3]!;
    const other = people.findIndex((p) => !p.clubs.includes(club.ref));
    const unsure = cards.map((c, i) => (i === other ? { ...c, career: { ...c.career!, never: new Set<string>() } } : c));
    const now = await claimsOf(DAY, DAY, unsure, asked.map((a) => ({ ...a, no: a.no.filter((id) => id !== `c${other}`) })), lists, links);
    expect(now.filter((c) => ['club', 'trophy', 'manager', 'mates'].includes(c.kind) && c.no.has(`c${other}`))).toEqual([]);
  });
});

describe('Minesweeper days', () => {
  const day = (seed: number, shown: ShownRound[] = [], among = cards, from = claims) => minesweeperDay(DAY, from, among, shown, seed);

  it('has twenty rounds of twelve who fit and four mines, the famous in a ranked run that repeats nobody', async () => {
    for (let seed = 1; seed <= 20; seed += 1) {
      const made = (await day(seed))!;
      expect(made.rounds.map((r) => r.difficulty)).toEqual([...Array(10).fill('easy'), ...Array(10).fill('medium')]);
      const dealt = new Map<string, number>();
      for (const r of made.rounds) {
        expect(r.cards.filter((c) => c.ok)).toHaveLength(12);
        const c = claim(r.prompt.en);
        for (const x of r.cards) { expect((x.ok ? c.yes : c.no).has(x.id)).toBe(true); dealt.set(x.id, (dealt.get(x.id) ?? 0) + 1); }
      }
      const ranked = made.rounds.slice(0, 5).flatMap((r) => r.cards.map((c) => c.id));
      expect(new Set(ranked).size).toBe(80);
      expect(Math.max(...dealt.values())).toBeLessThanOrEqual(3);
      const about = made.rounds.flatMap((r) => claim(r.prompt.en).about);
      expect(new Set(about).size).toBe(about.length);
    }
    expect(await day(3)).toEqual(await day(3));
    expect(await day(3)).not.toEqual(await day(4));
  });

  it('lets a claim rest before it comes back', async () => {
    const first = (await day(1))!;
    const yesterday = first.rounds.map((r) => ({ day: '2027-02-28', key: r.prompt.en, cards: r.cards.map((c) => c.id) }));
    const asks = new Set(yesterday.map((s) => s.key));
    for (let seed = 1; seed <= 5; seed += 1) expect((await day(seed, yesterday))!.rounds.filter((r) => asks.has(r.prompt.en))).toEqual([]);
    const all = claims.map((c) => ({ day: '2027-02-28', key: c.key, cards: [] }));
    expect(await day(1, all)).toBeNull();
  });

  it('asks something a little early rather than something dull', async () => {
    const kindIn = (made: NonNullable<Awaited<ReturnType<typeof day>>>) => new Set(made.rounds.map((r) => claim(r.prompt.en).kind));
    // Twelve days ago everything was asked: leagues, tournaments, finals and managers still rest, and the clubs alone make no day.
    const few = claims.filter((c) => c.kind !== 'mates' && c.kind !== 'trophy');
    const all = few.map((c) => ({ day: '2027-02-17', key: c.key, cards: [] }));
    for (let seed = 1; seed <= 10; seed += 1) {
      expect([...kindIn((await day(seed))!)].filter((k) => ['nation', 'year', 'body'].includes(k))).toEqual([]);
      const kinds = kindIn((await day(seed, all, cards, few))!);
      expect([...kinds].filter((k) => ['nation', 'year', 'body'].includes(k))).toEqual([]);
      expect(['league', 'cup', 'final', 'manager'].some((k) => kinds.has(k as never))).toBe(true);
    }
  });

  it('never deals a claim about footballers hardly anybody knows', async () => {
    const about = (from: number): Claim => ({ ...claims.find((c) => c.kind === 'club')!, key: 'Played for Nobody', text: text('Played for Nobody'), about: ['nobody'], yes: new Set(cards.slice(from, from + 40).map((c) => c.id)), no: new Set(cards.slice(100, 180).map((c) => c.id)) });
    const dealt = async (from: number) => {
      let n = 0;
      for (let seed = 1; seed <= 15; seed += 1) if ((await day(seed, [], cards, [...claims, about(from)]))!.rounds.some((r) => r.prompt.en === 'Played for Nobody')) n += 1;
      return n;
    };
    expect(await dealt(0)).toBeGreaterThan(0);
    expect(await dealt(220)).toBe(0);
  });

  it('never lets "stopped playing" tell the mines from the rest', async () => {
    const mixed = cardsOf((i) => i % 5 !== 0);
    const over = new Set(mixed.filter((c) => c.over).map((c) => c.id));
    const made = await claimsOf('2027-06-01', '2027-06-20', mixed, asked, lists, links);
    let told = 0;
    for (let seed = 1; seed <= 10; seed += 1) {
      for (const r of (await minesweeperDay('2027-06-20', made, mixed, [], seed))!.rounds) {
        if (!r.cards.filter((c) => !c.ok).every((c) => over.has(c.id))) continue;
        told += 1;
        expect(r.cards.filter((c) => c.ok && over.has(c.id)).length).toBeGreaterThanOrEqual(3);
      }
    }
    expect(told).toBeGreaterThan(0);
  });

  it('leaves the rounds that stay in their places, and asks something else in the others', async () => {
    const first = (await day(1))!;
    const kept = new Map([...first.rounds.entries()].filter(([at]) => at !== 3 && at !== 12));
    const again = new Set([3, 12].map((at) => first.rounds[at]!.prompt.en));
    for (let seed = 2; seed <= 6; seed += 1) {
      const next = (await minesweeperDay(DAY, claims.filter((c) => !again.has(c.text.en)), cards, [], seed, kept))!;
      for (const [at, r] of kept) expect(next.rounds[at]).toEqual(r);
      expect(next.rounds.some((r) => again.has(r.prompt.en))).toBe(false);
      const about = next.rounds.flatMap((r) => claim(r.prompt.en).about);
      expect(new Set(about).size).toBe(about.length);
      expect(new Set(next.rounds.slice(0, 5).flatMap((r) => r.cards.map((c) => c.id))).size).toBe(80);
      expect(new Set(next.rounds.map((r) => r.id)).size).toBe(20);
    }
  });

  it('mends its own boards too: not the ones that stay, nobody a claim showed the time before, rather someone not dealt these days', async () => {
    // The tempting mines of a season are its four least known: the first draw hardly ever takes them, the mending does.
    const near = new Map(claims.filter((c) => c.kind === 'season').map((c) => [c.key, [...c.no].sort((a, b) => playerOf(a).fame - playerOf(b).fame).slice(0, 4)]));
    const from = claims.map((c) => (near.has(c.key) ? { ...c, near: new Set(near.get(c.key)) } : c));
    /** How often the first two and the last two of the four came. */
    const came = async (shown: ShownRound[], kept?: Parameters<typeof minesweeperDay>[5]) => {
      const n = [0, 0];
      for (let seed = 1; seed <= 25; seed += 1) for (const r of (await minesweeperDay(DAY, from, cards, shown, seed, kept))!.rounds) for (const c of r.cards) { const at = near.get(r.prompt.en)?.indexOf(c.id) ?? -1; if (at >= 0) n[at < 2 ? 0 : 1]! += 1; }
      return n as [number, number];
    };
    const fresh = await came([]);
    expect(Math.min(...fresh)).toBeGreaterThan(10);
    const before = await came([...near].map(([key, ids]) => ({ day: '2027-01-15', key, cards: ids.slice(0, 2) })));
    expect(before[0]).toBeLessThan(fresh[0] / 3);
    expect(before[1]).toBeGreaterThan(10);
    const lately = await came([...near].flatMap(([key, ids]) => Array.from({ length: 6 }, (_, i) => ({ day: '2027-02-28', key: `${key} ${i}`, cards: ids.slice(0, 2) }))));
    expect(lately[0]).toBeLessThan(fresh[0] / 2);
    const plain = (await day(1, [], cards, claims.map((c) => ({ ...c, near: new Set<string>() }))))!;
    const kept = new Map([...plain.rounds.entries()].filter(([, r]) => near.has(r.prompt.en)));
    expect(kept.size).toBeGreaterThan(1);
    const next = (await minesweeperDay(DAY, from, cards, [], 1, kept))!;
    for (const [at, r] of kept) expect(next.rounds[at]).toEqual(r);
  });

  it('makes no day out of too few claims', async () => {
    expect(await day(1, [], cards, claims.slice(0, 15))).toBeNull();
  });
});

describe('Mines of loaded days', () => {
  /** A made day whose rounds of these kinds got four mines that have nothing to do with the claim. */
  const loaded = async (seed: number) => {
    const made = (await minesweeperDay(DAY, claims, cards, [], seed))!;
    const used = new Set(made.rounds.flatMap((r) => r.cards.map((c) => c.id)));
    const spoilt: number[] = [];
    const rounds = made.rounds.map((r, at) => {
      const c = claim(r.prompt.en);
      const names = new Set(r.cards.map((x) => x.name));
      const far = [...c.no].filter((id) => { const { name } = cards.find((x) => x.id === id)!; return !c.near.has(id) && !used.has(id) && !names.has(name) && Boolean(names.add(name)); }).slice(0, 4);
      if (!['season', 'cup', 'final', 'born'].includes(c.kind) || far.length < 4) return r;
      spoilt.push(at);
      for (const id of far) used.add(id);
      return { ...r, cards: r.cards.map((x) => { if (x.ok) return x; const by = cards.find((k) => k.id === far[0])!; far.shift(); return { id: by.id, name: by.name, img: by.img, ok: false }; }) };
    });
    return { day: { ...made, contentVersion: answerHash(rounds), rounds } as SeedDay, spoilt };
  };
  const near = (r: SeedDay['rounds'][number]) => r.cards.filter((c) => !c.ok && claim(r.prompt.en).near.has(c.id)).length;

  it('swaps mines that have nothing to do with the claim for some who look right, and touches nothing else', async () => {
    let mended = 0;
    for (let seed = 1; seed <= 12; seed += 1) {
      const { day, spoilt } = await loaded(seed);
      const { row, swaps } = temptingMines(day, claims, cards, seed);
      mended += swaps.length;
      expect(swaps.every((s) => spoilt.includes(s.at))).toBe(true);
      for (const [at, r] of row.rounds.entries()) {
        const was = day.rounds[at]!;
        if (!swaps.some((s) => s.at === at)) { expect(r).toEqual(was); continue; }
        expect(near(was)).toBe(0);
        expect(near(r)).toBeGreaterThanOrEqual(2);
        for (const [i, c] of r.cards.entries()) { expect(c.ok).toBe(was.cards[i]!.ok); if (c.ok) expect(c).toEqual(was.cards[i]); else expect(claim(r.prompt.en).no.has(c.id)).toBe(true); }
        expect(r.cards.filter((c, i) => c.id !== was.cards[i]!.id)).toHaveLength(swaps.find((s) => s.at === at)!.in.length);
        expect(new Set(r.cards.map((c) => c.name)).size).toBe(16);
      }
      expect(new Set(row.rounds.slice(0, 5).flatMap((r) => r.cards.map((c) => c.id))).size).toBe(80);
      const dealt = new Map<string, number>();
      for (const r of row.rounds) for (const c of r.cards) dealt.set(c.id, (dealt.get(c.id) ?? 0) + 1);
      expect(Math.max(...dealt.values())).toBeLessThanOrEqual(3);
      expect(row.contentVersion).toBe(answerHash(row.rounds));
      expect(temptingMines(row, claims, cards, seed + 50).swaps).toEqual([]);
    }
    expect(mended).toBeGreaterThan(12);
  });

  it('leaves a round alone when its claim is not certain any more, when nobody looks right, or when a card of it is in doubt', async () => {
    const { day, spoilt } = await loaded(1);
    const about = new Set(spoilt.map((at) => day.rounds[at]!.prompt.en));
    expect(temptingMines(day, claims, cards, 1).swaps.length).toBeGreaterThan(0);
    expect(temptingMines(day, claims.filter((c) => !about.has(c.key)), cards, 1)).toEqual({ row: day, swaps: [] });
    expect(temptingMines(day, claims.map((c) => ({ ...c, near: new Set<string>() })), cards, 1)).toEqual({ row: day, swaps: [] });
    const doubt = claims.map((c) => { const r = day.rounds.find((x) => x.prompt.en === c.key); return r ? { ...c, no: new Set([...c.no, r.cards.find((x) => x.ok)!.id]) } : c; });
    expect(temptingMines(day, doubt, cards, 1)).toEqual({ row: day, swaps: [] });
  });

  it('takes no boy, nobody who shares a surname with one who fits, and rather someone not used on the days around', async () => {
    const { day, spoilt } = await loaded(1);
    const at = spoilt.find((i) => temptingMines(day, claims, cards, 1).swaps.some((x) => x.at === i))!;
    const c = claim(day.rounds[at]!.prompt.en);
    const ins = (from: readonly Card[], often?: ReadonlyMap<string, number>) => Array.from({ length: 40 }, (_, seed) => temptingMines(day, claims, from, seed, { often }).row.rounds[at]!.cards.filter((x, i) => x.id !== day.rounds[at]!.cards[i]!.id).map((x) => x.id)).flat();
    const first = ins(cards);
    const most = [...new Set(first)].sort((a, b) => first.filter((x) => x === b).length - first.filter((x) => x === a).length)[0]!;
    const fits = cards.find((x) => c.yes.has(x.id) && !day.rounds[at]!.cards.some((y) => y.id === x.id))!;
    const last = fits.name.split(' ').at(-1)!;
    // Bramo, while a Bramo-Lind fits.
    expect(ins(cards.map((x) => (x.id === most ? { ...x, name: `Somebody ${last}` } : x.id === fits.id ? { ...x, name: `${fits.name}-Lind` } : x)))).not.toContain(most);
    expect(ins(cards, new Map([[most, 12]])).filter((x) => x === most).length).toBeLessThan(first.filter((x) => x === most).length / 2);
    const club = u.clubs[0]!;
    const season = `Played for ${club.name} in 2008/09`;
    const boy = [...claim(season).near][0]!;
    const young = cards.map((x) => (x.id === boy ? { ...x, career: { ...x.career!, born: '1996-05-05' } } : x));
    const now = claim(season, await claimsOf(DAY, DAY, young, asked, lists, links));
    expect({ mine: now.no.has(boy), tempting: now.near.has(boy) }).toEqual({ mine: true, tempting: false });
  });

  it('puts nobody in again whom the claim showed the time before, and leaves some for the next time', async () => {
    const { day, spoilt } = await loaded(1);
    const at = spoilt.find((i) => temptingMines(day, claims, cards, 1).swaps.some((x) => x.at === i))!;
    const c = claim(day.rounds[at]!.prompt.en);
    const ins = (from: readonly Claim[], more: Parameters<typeof temptingMines>[4]) => Array.from({ length: 20 }, (_, seed) => temptingMines(day, from, cards, seed, more).row.rounds[at]!.cards.filter((x, i) => x.id !== day.rounds[at]!.cards[i]!.id).map((x) => x.id));
    const first = ins(claims, {})[0]!;
    expect(first.length).toBeGreaterThan(1);
    const again = ins(claims, { last: new Map([[c.key, new Set(first)]]) });
    expect(again.flat().length).toBeGreaterThan(0);
    expect(again.flat().filter((id) => first.includes(id))).toEqual([]);
    expect(ins(claims, { last: new Map([[c.key, c.near]]) }).flat()).toEqual([]);
    const few = claims.map((x) => (x.key === c.key ? { ...x, near: new Set(first.slice(0, 3)) } : x));
    expect(Math.max(...ins(few, {}).map((x) => x.length))).toBe(Math.ceil(Math.min(3, first.length) / 2));
  });

  it('keeps to the rounds it may change, to three deals a day, and to mines that do not all give themselves away', async () => {
    const { day, spoilt } = await loaded(1);
    expect(temptingMines(day, claims, cards, 1, { leave: new Set(spoilt) })).toEqual({ row: day, swaps: [] });
    const at = spoilt.find((i) => temptingMines(day, claims, cards, 1).swaps.some((x) => x.at === i))!;
    const came = (from: SeedDay, among: readonly Card[] = cards, asks: readonly Claim[] = claims) => new Set(Array.from({ length: 20 }, (_, seed) => { const { row, swaps } = temptingMines(from, asks, among, seed); return swaps.some((x) => x.at === at) ? row.rounds[at]!.cards.filter((x) => !x.ok).map((x) => x.id) : []; }).flat());
    const one = [...came(day)].find((id) => !day.rounds.some((r) => r.cards.some((x) => x.id === id)))!;
    const by = cards.find((x) => x.id === one)!;
    const thrice = [5, 6, 7, 8, 9].filter((i) => i !== at).slice(0, 3);
    const full = { ...day, rounds: day.rounds.map((r, i) => (thrice.includes(i) ? { ...r, cards: r.cards.map((x) => (x === r.cards.find((y) => !y.ok) ? { id: by.id, name: by.name, img: by.img, ok: false } : x)) } : r)) };
    const only = claims.map((c) => (c.key === day.rounds[at]!.prompt.en ? { ...c, near: new Set([one]) } : c));
    expect(came(day, cards, only).has(one)).toBe(true);
    expect(came(full, cards, only).size).toBe(0);
    const right = new Set(day.rounds[at]!.cards.filter((x) => x.ok).map((x) => x.id));
    expect(came(day, cards.map((x) => ({ ...x, over: !right.has(x.id) }))).size).toBe(0);
  });
});
