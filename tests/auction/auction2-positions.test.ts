import { describe, expect, it } from 'vitest';
import type { AuctionFootballer } from '../../src/modules/auction/auction.types.js';
import {
  arrangeLine,
  fieldLineup,
  slotPenalty,
  lineRatings,
  playsSlot,
  slotsOf,
  type Auction2Position,
} from '../../src/modules/auction/v2/auction2.positions.js';

const card = (
  id: string,
  positionGroup: AuctionFootballer['positionGroup'],
  position: Auction2Position | null,
  altPositions: Auction2Position[] = [],
  rating = 85
): AuctionFootballer => ({ id, name: id, positionGroup, position, altPositions, rating, trueValue: 0, startingPrice: 0 });

describe('auction 2.0 exact positions', () => {
  it('puts a back four in its own slots whatever order it was bought in', () => {
    const line = [card('cb1', 'DEF', 'CB'), card('rb', 'DEF', 'RB'), card('lb', 'DEF', 'LB'), card('cb2', 'DEF', 'CB')];
    const placed = arrangeLine(line, slotsOf('4-3-3', 'DEF', 4))!;
    expect(placed.map((entry) => entry.slot)).toEqual(['CB', 'RB', 'LB', 'CB']);
    expect(placed.every((entry) => !entry.outOfPosition)).toBe(true);
    expect(new Set(placed.map((entry) => entry.slotIndex)).size).toBe(4);
  });

  it('uses an alternate position to keep everyone at home', () => {
    // A centre-back who also plays left-back frees the centre for the pure centre-backs.
    const line = [card('maldini', 'DEF', 'CB', ['LB']), card('cb1', 'DEF', 'CB'), card('cb2', 'DEF', 'CB'), card('rb', 'DEF', 'RB')];
    const placed = arrangeLine(line, slotsOf('4-4-2', 'DEF', 4))!;
    expect(placed[0].slot).toBe('LB');
    expect(placed.some((entry) => entry.outOfPosition)).toBe(false);
  });

  it('marks the player with no slot of his own, and only him', () => {
    // Two strikers and a left winger in a front three: one striker has to play on the right.
    const line = [card('st1', 'FWD', 'ST'), card('st2', 'FWD', 'ST'), card('lw', 'FWD', 'LW')];
    const placed = arrangeLine(line, slotsOf('4-3-3', 'FWD', 3))!;
    expect(placed.filter((entry) => entry.outOfPosition)).toHaveLength(1);
    expect(placed[2]).toMatchObject({ slot: 'LW', outOfPosition: false });
    // The earlier signing keeps the striker's slot.
    expect(placed[0]).toMatchObject({ slot: 'ST', outOfPosition: false });
    expect(placed[1]).toMatchObject({ slot: 'RW', outOfPosition: true });
  });

  it('keeps the earlier signing at home when only one of two can be', () => {
    const two = arrangeLine([card('st1', 'FWD', 'ST'), card('st2', 'FWD', 'ST')], slotsOf('4-3-3', 'FWD', 3))!;
    expect(two[0]).toMatchObject({ slot: 'ST', outOfPosition: false });
    expect(two[1]).toMatchObject({ slot: 'LW', outOfPosition: true });
    const three = arrangeLine([card('a', 'FWD', 'ST'), card('b', 'FWD', 'RW'), card('c', 'FWD', 'ST')], slotsOf('4-3-3', 'FWD', 3))!;
    expect(three.map((entry) => entry.outOfPosition)).toEqual([false, false, true]);
  });

  it('takes a rating point off a player out of position, and nothing else', () => {
    const line = [card('st1', 'FWD', 'ST', [], 90), card('st2', 'FWD', 'ST', [], 88), card('lw', 'FWD', 'LW', [], 86)];
    expect(lineRatings(line, '4-3-3', 'FWD', 3, (footballer) => footballer.rating ?? 0)).toEqual([90, 87, 86]);
    // Two up front: both strikers at home, the same players lose nothing.
    expect(lineRatings(line.slice(0, 2), '4-4-2', 'FWD', 2, (footballer) => footballer.rating ?? 0)).toEqual([90, 88]);
  });

  it('never judges a card with no position on file, or one filed outside its line', () => {
    expect(playsSlot(card('unknown', 'DEF', null), 'LB')).toBe(true);
    // An attacking midfielder filed as a forward has no forward position to be judged on.
    expect(playsSlot(card('ten', 'FWD', 'CAM'), 'ST')).toBe(true);
    // With a forward position among his alternates, that is the one that counts.
    expect(playsSlot(card('ten', 'FWD', 'CAM', ['ST']), 'LW')).toBe(false);
  });

  it('treats midfield roles as central, and a winger as a wide midfielder on his side', () => {
    expect(playsSlot(card('six', 'MID', 'CDM'), 'CM')).toBe(true);
    expect(playsSlot(card('ten', 'MID', 'CAM'), 'CM')).toBe(true);
    expect(playsSlot(card('lw', 'MID', 'LW'), 'LM')).toBe(true);
    expect(playsSlot(card('lw', 'MID', 'LW'), 'RM')).toBe(false);
    expect(playsSlot(card('cm', 'MID', 'CM'), 'LM')).toBe(false);
  });

  it('places a part-built line too, and leaves a formation without named slots alone', () => {
    const placed = arrangeLine([card('rb', 'DEF', 'RB')], slotsOf('4-3-3', 'DEF', 4))!;
    expect(placed).toEqual([{ slotIndex: 3, slot: 'RB', outOfPosition: false }]);
    expect(arrangeLine([card('a', 'DEF', 'CB')], slotsOf('2-2-2', 'DEF', 2))).toBeNull();
  });

  it('charges a hand-placed player by how far the slot is from what he plays', () => {
    expect(slotPenalty(card('st', 'FWD', 'ST'), 'ST', 'FWD')).toBe(0);
    expect(slotPenalty(card('st', 'FWD', 'ST'), 'LW', 'FWD')).toBe(1);
    expect(slotPenalty(card('st', 'FWD', 'ST'), 'CAM', 'MID')).toBe(3);
    expect(slotPenalty(card('st', 'FWD', 'ST'), 'CB', 'DEF')).toBe(6);
    expect(slotPenalty(card('cb', 'DEF', 'CB'), 'CDM', 'MID')).toBe(3);
    // An alternate position in another line is still his position.
    expect(slotPenalty(card('cb', 'DEF', 'CB', ['CDM']), 'CDM', 'MID')).toBe(0);
    // A winger is at home in wide midfield on his side, whichever line the slot is in.
    expect(slotPenalty(card('lw', 'FWD', 'LW'), 'LM', 'MID')).toBe(0);
    expect(slotPenalty(card('lw', 'FWD', 'LW'), 'RM', 'MID')).toBe(3);
    expect(slotPenalty(card('gk', 'GK', 'GK'), 'ST', 'FWD')).toBe(15);
    expect(slotPenalty(card('cm', 'MID', 'CM'), 'GK', 'GK')).toBe(15);
    // No position on file: at home anywhere in his own line, not outside it.
    expect(slotPenalty(card('mid', 'MID', null), 'LM', 'MID')).toBe(0);
    expect(slotPenalty(card('mid', 'MID', null), 'ST', 'FWD')).toBe(3);
  });

  it('fields a lineup as the manager set it and counts it that way', () => {
    const shape = (name: '4-3-3' | '5-4-1', def: number, mid: number, fwd: number) => ({ name, required: { GK: 1, DEF: def, MID: mid, FWD: fwd }, rows: [] });
    const team = {
      formation: shape('4-3-3', 4, 3, 3),
      slots: {
        GK: [card('gk', 'GK', 'GK')],
        DEF: [card('lb', 'DEF', 'LB'), card('cb1', 'DEF', 'CB'), card('cb2', 'DEF', 'CB'), card('rb', 'DEF', 'RB')],
        MID: [card('cdm', 'MID', 'CDM'), card('cm', 'MID', 'CM'), card('cam', 'MID', 'CAM')],
        FWD: [card('lw', 'FWD', 'LW'), card('st', 'FWD', 'ST', [], 90), card('rw', 'FWD', 'RW')],
      },
    };
    // 5-4-1: the holding midfielder drops between the centre-backs, the wingers play wide midfield.
    const order = ['gk', 'lb', 'cb1', 'cdm', 'cb2', 'rb', 'lw', 'cm', 'cam', 'rw', 'st'];
    const fielded = fieldLineup(team, shape('5-4-1', 5, 4, 1), order)!;
    expect(fielded.slots.DEF.map((footballer) => [footballer.id, footballer.placed?.penalty])).toEqual([['lb', 0], ['cb1', 0], ['cdm', 3], ['cb2', 0], ['rb', 0]]);
    expect(fielded.slots.MID.map((footballer) => [footballer.id, footballer.placed?.slot, footballer.placed?.penalty])).toEqual([['lw', 'LM', 0], ['cm', 'CM', 0], ['cam', 'CM', 0], ['rw', 'RM', 0]]);
    expect(lineRatings(fielded.slots.DEF, '5-4-1', 'DEF', 5, (footballer) => footballer.rating ?? 0)).toEqual([85, 85, 82, 85, 85]);
    expect(lineRatings(fielded.slots.FWD, '5-4-1', 'FWD', 1, (footballer) => footballer.rating ?? 0)).toEqual([90]);
    expect(fieldLineup(team, shape('5-4-1', 5, 4, 1), order.slice(1))).toBeNull();
    expect(fieldLineup(team, shape('5-4-1', 5, 4, 1), [...order.slice(0, 10), 'gk'])).toBeNull();
  });

  it('lays out every line as trying all the layouts does', () => {
    const kinds: Auction2Position[] = ['CB', 'LB', 'RB', 'CDM', 'CM', 'CAM', 'LM', 'RM', 'LW', 'RW', 'ST'];
    let seed = 11;
    const next = (below: number) => { seed = (seed * 48271) % 2147483647; return seed % below; };
    /** The rule itself: most players at home, then the earliest signings at home, then the leftmost slots. */
    const tryAll = (line: AuctionFootballer[], slots: readonly Auction2Position[]) => {
      let best: { layout: number[]; home: boolean[] } | null = null;
      const better = (home: boolean[]) => {
        if (!best) return true;
        const count = (list: boolean[]) => list.filter(Boolean).length;
        if (count(home) !== count(best.home)) return count(home) > count(best.home);
        const at = home.findIndex((value, index) => value !== best!.home[index]);
        return at >= 0 && home[at];
      };
      const go = (layout: number[]) => {
        if (layout.length === line.length) {
          const home = layout.map((slot, at) => playsSlot(line[at], slots[slot]));
          if (better(home)) best = { layout, home };
          return;
        }
        slots.forEach((_, slot) => { if (!layout.includes(slot)) go([...layout, slot]); });
      };
      go([]);
      return best!.layout.map((slotIndex, at) => ({ slotIndex, slot: slots[slotIndex], outOfPosition: !best!.home[at] }));
    };
    const lines = [['4-3-3', 'DEF', 4], ['3-5-2', 'MID', 5], ['5-3-2', 'DEF', 5], ['4-3-3', 'FWD', 3], ['4-2-3-1', 'MID', 5]] as const;
    for (let round = 0; round < 1500; round++) {
      const [formation, group, count] = lines[next(lines.length)];
      const slots = slotsOf(formation, group, count)!;
      const line = Array.from({ length: next(count + 1) }, (_, at) => card(`p${at}`, group, next(9) === 0 ? null : kinds[next(kinds.length)], Array.from({ length: next(3) }, () => kinds[next(kinds.length)])));
      expect(arrangeLine(line, slots)).toEqual(tryAll(line, slots));
    }
  });
});
