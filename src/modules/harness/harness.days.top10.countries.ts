import { randomInt } from 'node:crypto';
import { sql } from '../../db/index.js';
import { TENABLE_GAME } from '../tenable-daily/tenable-daily.service.js';
import type { TenableList } from '../tenable/tenable.content.js';
import { freeAbout, isAboutPlace, spoiltDays, TOP_TEN, topRows } from './harness.days.top10.js';
import { turnedDown } from './harness.days.judge.js';
import { createWeekFiller, weekReadingOf } from './harness.days.week.js';
import { PLACES } from './harness.wishes.days.js';

// Top 10 with a list about the country's own league or footballers, on Wednesdays (daily_country_days). It comes out of the same lists
// that wait in HQ for the world's days, by the same rules, and is used up like them: no day and no room ever has it again. It is as
// hard as the world's list of that day.

/** A country with fewer lists than for so many weeks, those already on its days included, has none: a habit that ends after a week is no habit. */
export const LEAST_WEEKS = 4;
const WEDNESDAY = 3;
const markets = Object.keys(PLACES).filter((m) => PLACES[m]!.lists.length > 0);
/** Only for tests. */
export const seeds = { next: (): number => randomInt(0, 2 ** 32) };

const filler = createWeekFiller({
  game: TENABLE_GAME, maker: TOP_TEN, weekday: WEDNESDAY, judged: true, markets,
  world: (tx, from, to) => tx<Array<{ day: string; level: string }>>`SELECT day::text AS day, list->>'tier' AS level FROM tenable_days WHERE day BETWEEN ${from}::date AND ${to}::date ORDER BY day`,
  fits: (content, world) => (content as TenableList).tier === world.level,
  // Without what was turned down, for the world's days or for the country's own.
  enough: async (db, market, ahead) => ahead + (await freeAbout(db, PLACES[market]!, new Set([...await turnedDown(db, TENABLE_GAME, TOP_TEN), ...await turnedDown(db, weekReadingOf(TENABLE_GAME, market), TOP_TEN)]))) >= LEAST_WEEKS,
  async rows(market, days, { today, avoid, kept }) {
    const place = PLACES[market]!;
    const level = new Map(days.map((w) => [w.day, w.level]));
    return topRows(sql, days.map((w) => w.day), today, seeds.next, avoid, kept, new Map(), (day, o) => isAboutPlace(o, place) && o.list.tier === level.get(day));
  },
  spoilt: spoiltDays,
  // Without a day: that column is the world's, and moves with its days.
  stored: async (tx, _market, row) => {
    const list = row.content as TenableList;
    await tx`INSERT INTO tenable_content_ledger (side, list_id, topic_key, kind, eids) VALUES ('day', ${list.id}, ${list.topicKey}, ${list.kind}, ${tx.array(list.slots.map((s) => s.eid))})`;
  },
});
export const buildCountryTop10 = filler.build;
export const HELD_TOP10 = filler.held;
export const forgetTop10Rests = filler.forgetRests;
