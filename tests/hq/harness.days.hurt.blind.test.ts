import { describe, expect, it } from 'vitest';
import '../setup.js';

const { blindLooks } = await import('../../src/modules/harness/harness.days.hurt.js');
const { alarmsOf } = await import('../../src/modules/harness/harness.output.js');

const at = new Date('2099-03-10T12:00:00Z');
const tonight = '2099-03-10T01:30:00Z';
const lastNight = '2099-03-09T01:30:00Z';

describe('stored days nothing could be held against', () => {
  it('names a game only when tonight most of its days had no word from the football database', () => {
    expect(blindLooks({ darts501: { at: tonight, days: 35, unread: 35 } }, at)).toEqual([{ game: 'darts501', label: expect.any(String), unread: 35, days: 35 }]);
    expect(blindLooks({ darts501: { at: tonight, days: 35, unread: 17 } }, at)).toEqual([]);
    expect(blindLooks({ darts501: { at: tonight, days: 35, unread: 18 } }, at)).toHaveLength(1);
    expect(blindLooks({ darts501: { at: lastNight, days: 35, unread: 35 } }, at)).toEqual([]);
    expect(blindLooks({ darts501: { at: tonight, days: 0, unread: 0 } }, at)).toEqual([]);
    expect(blindLooks({ tenable: { at: tonight, days: 33, unread: 0 } }, at)).toEqual([]);
  });

  it('is one orange alarm a game, under a key of its own', () => {
    const said = alarmsOf({ paused: false, outputs: [], seats: [], queues: [], lists: { games: [], unfinished: null, lacks: null }, blindDays: [{ game: 'moon', label: 'Moon Darts', unread: 12, days: 12 }] }, [], at);
    expect(said).toEqual([{ key: 'hurt-days:unread:moon', name: 'Moon Darts', level: 'orange', text: expect.stringContaining('said nothing about 12 of its 12 stored days'), plain: expect.stringContaining('fact-days') }]);
  });
});
