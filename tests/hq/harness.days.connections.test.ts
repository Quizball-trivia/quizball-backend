import { describe, expect, it, vi } from 'vitest';
import '../setup.js';
import { inventedPlaces, bornOf, honoursOf, landsOf, LANDS, linkTexts, listsOf, managersOf, pageOf, text, universe, type Player } from './daily-makers.fixtures.js';
import type { Career } from '../../src/modules/harness/harness.days.careers.js';
import type { Link, Shown } from '../../src/modules/harness/harness.days.connections.js';

vi.mock('../../src/modules/harness/harness.days.places.js', async (real) => inventedPlaces(await real<typeof import('../../src/modules/harness/harness.days.places.js')>()));
const { managedOf, nationsOf, spellsOf, withoutNamesakes } = await import('../../src/modules/harness/harness.days.careers.js');
const { connectionsBoard, linksOf, standsAnyMove } = await import('../../src/modules/harness/harness.days.connections.js');
const { LANGS } = await import('../../src/modules/harness/harness.days.facts.js');
const { dayBoardSchema } = await import('../../src/modules/conexiones/conexiones.rules.js');
const { countPartitions } = await import('../../src/modules/room/games/conexiones/conexiones.rules.js');

const u = universe(20, 400, 7, 4);
const honours = honoursOf(u);
const managers = managersOf(u);
const lists = [...listsOf(u, 0), ...honours, ...landsOf(u), ...managers];
const refs = lists.map((c) => c.ref);
const fame = new Map(u.players.map((p) => [p.id, p.fame]));
const careerOf = (p: Player): Career => {
  const page = pageOf(p, u, honours);
  return { spells: spellsOf(page), whole: true, born: bornOf(p), nations: nationsOf(page), honours: page.honours as string[], never: new Set(lists.filter((c) => !c.players.has(p.id)).map((c) => c.ref)), asked: new Set(refs), portrait: true, name: text(p.name) };
};
const people = u.players.filter((p) => p.fame >= 20).map((p) => ({ p: { id: p.id, pid: p.id, name: p.name, fame: p.fame }, career: careerOf(p), name: p.name.toLowerCase() }));
const links = linksOf(linkTexts(u), lists, new Map(managers.map((m) => [m.ref, managedOf(m.managed)])), fame);
const linkOf = (key: string): Link => links.find((l) => l.key === key)!;
const DAY = '2027-03-01';
/** A search to the end takes its time, longer on a busy machine. */
const SEARCHED = 30_000;
const star = u.players[0]!;
const his = careerOf(star);
const playing: Career = { ...his, spells: his.spells.map((s, i) => (i === his.spells.length - 1 ? { ...s, now: true, to: 9999 } : s)) };
const board = (seed: number, shown: Shown[] = [], rooms: Shown[] = [], among = people, day = DAY) => connectionsBoard(day, day, links, among, shown, rooms, seed);

describe('Connections links', () => {
  it('takes the stored wording of every link, and writes a birth year and a manager from a stored pattern', () => {
    expect(links.filter((l) => l.kind === 'club')).toHaveLength(20);
    expect(links.filter((l) => l.kind === 'nation').map((l) => l.key)).toEqual(LANDS.map((l) => `nation:${l.toLowerCase()}`).sort());
    expect(linkOf('born:1990').text.en).toBe('Born in 1990');
    const boss = links.find((l) => l.kind === 'manager')!;
    expect(LANGS.every((l) => boss.text[l].includes('Boss'))).toBe(true);
    expect(linksOf([], lists, new Map(), fame)).toEqual([]);
  });

  it('counts a club as his only when the page has games for it, and as not his only when his career rules it out', () => {
    const mine = linkOf(star.clubs[0]!);
    const other = linkOf(u.clubs.find((c) => !star.clubs.includes(c.ref))!.ref);
    expect(mine.cell(star.id, his, DAY, DAY)).toBe('yes');
    expect(mine.cell(star.id, { ...his, spells: his.spells.map((s) => ({ ...s, games: 0 })) }, DAY, DAY)).toBe('maybe');
    expect(other.cell(star.id, his, DAY, DAY)).toBe('no');
    expect(other.cell(star.id, { ...his, whole: false }, DAY, DAY)).toBe('maybe');
    expect(other.cell(star.id, { ...his, never: new Set() }, DAY, DAY)).toBe('maybe');
  });

  it('leaves a "no" open while it may still change before the day is played', () => {
    const club = linkOf(u.clubs.find((c) => !star.clubs.includes(c.ref))!.ref);
    expect(club.cell(star.id, playing, '2027-03-01', '2027-03-20')).toBe('no');
    expect(club.cell(star.id, playing, '2027-06-01', '2027-06-20')).toBe('open');
    expect(club.cell(star.id, his, '2027-06-01', '2027-06-20')).toBe('no');
    const boss = links.find((l) => l.kind === 'manager' && l.cell(star.id, his, DAY, DAY) === 'no')!;
    expect(boss.cell(star.id, playing, DAY, DAY)).toBe('open');
    const land = links.find((l) => l.kind === 'nation' && l.cell(star.id, his, DAY, DAY) === 'no')!;
    expect(land.cell(star.id, playing, DAY, DAY)).toBe('no');
    expect(land.cell(star.id, { ...playing, nations: [] }, DAY, DAY)).toBe('open');
  });

  it('says "played under" only when both pages have the two at one club in the same season', () => {
    const [led] = managers;
    const p = u.players.find((x) => led!.players.has(x.id))!;
    const link = (managed: string[]) => linksOf(linkTexts(u), lists, new Map([[led!.ref, managedOf(managed)]]), fame).find((l) => l.kind === 'manager')!;
    expect(link(led!.managed).cell(p.id, careerOf(p), DAY, DAY)).toBe('yes');
    expect(link([led!.managed[0]!.replace('2003-2016', '1990-1995')]).cell(p.id, careerOf(p), DAY, DAY)).toBe('maybe');
    expect(managedOf(['2016-2018 Zorquib', '2009 Zorquib (caretaker)', '2001-2003 Vlemquib (assistant)', '1999-2001 Quibquib U19 (youth)']).map((s) => [s.from, s.to])).toEqual([[2016, 2018], [2009, 2009]]);
  });

  it('drops a star whose career is that of a namesake', () => {
    const p = { id: star.id, pid: star.id, name: star.name, fame: 100 };
    const small: Career = { ...his, nations: [] };
    const nobody = listsOf(u, 0).map((c) => ({ ...c, players: new Set([star.id]) }));
    expect(withoutNamesakes(new Map([[star.id, small]]), [p], nobody).size).toBe(0);
    expect(withoutNamesakes(new Map([[star.id, his]]), [p], nobody).size).toBe(1);
    expect(withoutNamesakes(new Map([[star.id, small]]), [{ ...p, fame: 40 }], nobody).size).toBe(1);
  });
});

describe('Connections boards', () => {
  const cellsOf = (made: NonNullable<Awaited<ReturnType<typeof board>>>, day = DAY, among = people) => {
    const four = made.board.groups.map((g) => linkOf(g.key));
    return new Map(made.board.tiles.map((t) => { const x = among.find((p) => p.p.id === t.player)!; return [t.id, four.map((l) => l.cell(x.p.id, x.career, day, day))]; }));
  };

  it('has one solution, also after any one footballer comes to fit another group', async () => {
    const active = people.map((x) => ({ ...x, career: { ...x.career, spells: x.career.spells.map((s, i, all) => (i === all.length - 1 ? { ...s, now: true, to: 9999 } : s)) } }));
    let opened = 0;
    for (let seed = 1; seed <= 25; seed += 1) {
      const made = (await board(seed, [], [], active, '2027-07-10'))!;
      dayBoardSchema.parse(made);
      const cells = cellsOf(made, '2027-07-10', active);
      const ids = made.board.tiles.map((t) => t.id);
      const groups = made.board.groups.map((g) => g.id);
      const fits = (more?: { id: string; g: number }) => Object.fromEntries(ids.map((id) => [id, groups.filter((_, g) => cells.get(id)![g] === 'yes' || (more?.id === id && more.g === g))]));
      expect([...cells.values()].flat()).not.toContain('maybe');
      expect(countPartitions(ids, groups, fits())).toBe(1);
      for (const [id, row] of cells) for (const [g, cell] of row.entries()) if (cell === 'open') { opened += 1; expect(countPartitions(ids, groups, fits({ id, g }))).toBe(1); }
    }
    expect(opened).toBeGreaterThan(100);
  });

  it('asks what fans find: a national team on every board, no year of birth, and three men people know in every group', async () => {
    for (let seed = 1; seed <= 25; seed += 1) {
      const { groups, tiles } = (await board(seed))!.board;
      expect(groups.some((g) => g.key.startsWith('nation:'))).toBe(true);
      expect(groups.some((g) => g.key.startsWith('born:'))).toBe(false);
      for (const g of groups) expect(g.members.filter((m) => fame.get(tiles.find((t) => t.id === m)!.player)! >= 40).length).toBeGreaterThanOrEqual(3);
      expect(tiles.every((t) => t.name.el)).toBe(true);
    }
  });

  it('sees that two footballers could change places, and that one more fit could let them', () => {
    const seat = (group: number, fits: number[], open: number[] = []) => ({ group, fits, open });
    expect(standsAnyMove([seat(0, [0, 1]), seat(1, [1]), seat(2, [2]), seat(3, [3])])).toBe(true);
    expect(standsAnyMove([seat(0, [0, 1]), seat(1, [0, 1])])).toBe(false);
    expect(standsAnyMove([seat(0, [0, 1]), seat(1, [1, 2]), seat(2, [2, 0])])).toBe(false);
    expect(standsAnyMove([seat(0, [0, 1]), seat(1, [1], [0])])).toBe(false);
    expect(standsAnyMove([seat(0, [0], [1]), seat(1, [1], [0])])).toBe(true);
  });

  it('puts in a few footballers who fit two groups, and wrong options that are wrong', async () => {
    let traps = 0;
    for (let seed = 1; seed <= 25; seed += 1) {
      const made = (await board(seed))!;
      traps += [...cellsOf(made).values()].filter((row) => row.filter((c) => c === 'yes').length === 2).length;
      for (const g of made.board.groups) {
        for (const d of g.decoys) {
          const link = links.find((l) => l.text.en === d.en)!;
          const members = g.members.map((m) => people.find((x) => x.p.id === made.board.tiles.find((t) => t.id === m)!.player)!);
          expect(link.kind).toBe(linkOf(g.key).kind);
          expect(members.filter((x) => link.cell(x.p.id, x.career, DAY, DAY) === 'no').length).toBeGreaterThanOrEqual(2);
        }
      }
    }
    expect(traps).toBeGreaterThan(10);
    expect(traps).toBeLessThanOrEqual(75);
  });

  it('lets footballers and links rest, and keeps off what the rooms show', async () => {
    const groups = (await board(3))!.board;
    const rows = (day: string | null): Shown[] => groups.groups.flatMap((g) => g.members.map((m) => {
      const t = groups.tiles.find((x) => x.id === m)!;
      return { day, board: groups.id, group: g.id, link: g.key, pid: t.player, name: t.name.en.toLowerCase() };
    }));
    const usedPlayers = new Set(groups.tiles.map((t) => t.player));
    for (let seed = 1; seed <= 15; seed += 1) {
      const next = (await board(seed, rows('2027-02-27')))!.board;
      expect(next.tiles.some((t) => usedPlayers.has(t.player))).toBe(false);
      expect(next.groups.some((g) => groups.groups.some((x) => x.key === g.key))).toBe(false);
      const room = (await board(seed, [], rows(null)))!.board;
      for (const g of room.groups) {
        const under = new Set(rows(null).filter((r) => r.link === g.key).map((r) => r.pid));
        expect(g.members.some((m) => under.has(room.tiles.find((t) => t.id === m)!.player))).toBe(false);
      }
    }
  });

  it('never puts a footballer back under the link he was turned down with, but may under another', async () => {
    const seats = (made: NonNullable<Awaited<ReturnType<typeof board>>>) => made.board.groups.flatMap((g) => g.members.map((m) => `${g.key}|${made.board.tiles.find((t) => t.id === m)!.player}`));
    const avoid = new Set<string>();
    const who = new Set<string>();
    let elsewhere = 0;
    for (let seed = 1; seed <= 12; seed += 1) {
      const next = seats((await connectionsBoard(DAY, DAY, links, people, [], [], 5, avoid))!);
      expect(next.filter((s) => avoid.has(s))).toEqual([]);
      elsewhere += next.filter((s) => who.has(s.split('|')[1]!)).length;
      for (const s of next) { avoid.add(s); who.add(s.split('|')[1]!); }
    }
    expect(elsewhere).toBeGreaterThan(0);
  });

  it('goes on looking when few footballers are well known, so a day does not stay empty while a good board exists', async () => {
    const few = people.map((x, i) => (i % 20 < 3 ? x : { ...x, p: { ...x.p, fame: 30 } }));
    // With 60 combinations these four draws found nothing.
    for (const seed of [7, 9, 10, 14]) expect(await board(seed, [], [], few)).not.toBeNull();
  }, SEARCHED);

  it('gives no board rather than a poor one', async () => {
    expect(await board(1, [], [], people.slice(0, 20))).toBeNull();
    expect(await board(1, [], [], people.map((x) => ({ ...x, p: { ...x.p, fame: 30 } })))).toBeNull();
  }, SEARCHED);
});
