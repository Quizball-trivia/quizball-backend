import { describe, expect, it } from 'vitest';
import type { AuctionFootballer } from '../../src/modules/auction/auction.types.js';
import {
  arrangeLine,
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
});
