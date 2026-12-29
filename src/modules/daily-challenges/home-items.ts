import { logger } from '../../core/logger.js';
import { countryDailySwitches } from '../daily/daily.countries.settings.js';
import { playerMarkets } from '../markets/markets.service.js';
import { homeItemsRepo, type HomeItem, type HomeServed } from './home-items.repo.js';
import type { QuestionContentRow } from './daily-challenges.types.js';

// Fixed home places: of a day's set so many items are about the player's own country, the rest is drawn as before.
// Whatever goes wrong here, the member gets the usual draw.

const STOCK_TTL_MS = 5 * 60_000;
/** An item comes back to a member after this many days at the earliest: with less stock, not every day has a home item. */
export const HOME_CYCLE_DAYS = 30;
/** More than are placed: one may share its answer with another, or not fit the day's difficulties. */
const SPARE = 6;

export interface HomeDraw {
  places: number;
  /** In the order they should be taken. */
  rows: QuestionContentRow[];
  /** Hard home items: the open draw leaves them alone, or it would bring them on days that should have none. */
  onlyByPlace: ReadonlySet<string>;
  /** Hears the whole set: a home item that came up in the open draw was seen as well. */
  served(selectedIds: string[]): Promise<void>;
}

/** Of every three days at most one has a hard home item; the others have easy and medium ones. */
export const HARD_EVERY = 3;

/** Pure. What the day's home places are filled from; empty on a day without. A small stock is spread evenly: with half of what 30 days need, every second day has its home items. */
export function homeStockOf(stock: readonly HomeItem[], places: number, day: string, cycle = HOME_CYCLE_DAYS): HomeItem[] {
  const hard = stock.filter((item) => item.difficulty === 'hard');
  const rest = stock.filter((item) => item.difficulty !== 'hard');
  const n = Math.floor(Date.parse(`${day}T00:00:00Z`) / 86_400_000);
  const share = (items: number, days: number) => Math.min(1, items / (days * places));
  const hardShare = share(hard.length, cycle / HARD_EVERY);
  const hardDaysBefore = (on: number) => Math.floor(Math.ceil(on / HARD_EVERY) * hardShare);
  if (hardDaysBefore(n + 1) > hardDaysBefore(n)) return hard;
  const nth = n - hardDaysBefore(n);
  const restShare = share(rest.length, cycle * (1 - hardShare / HARD_EVERY));
  return Math.floor((nth + 1) * restShare) > Math.floor(nth * restShare) ? rest : [];
}

/** Pure. Today's own first (a daily opened again), then what the member had least often, then longest ago. */
export function homeOrder(stock: readonly HomeItem[], served: readonly HomeServed[], day: string, lately: ReadonlySet<string>, random: () => number): string[] {
  const had = new Map(served.map((s) => [s.question_id, s]));
  return stock
    .map(({ id }) => {
      const s = had.get(id);
      const today = s?.day === day;
      return { id, today, lately: !today && lately.has(id), times: s?.times ?? 0, day: s?.day ?? '', r: random() };
    })
    .sort((a, b) => Number(b.today) - Number(a.today) || Number(a.lately) - Number(b.lately) || a.times - b.times || a.day.localeCompare(b.day) || a.r - b.r)
    .map((x) => x.id);
}

const stocks = new Map<string, { items: HomeItem[]; until: number }>();
async function stockOf(challengeType: string, market: string, questionType: string): Promise<HomeItem[]> {
  const key = `${challengeType}:${market}`;
  const known = stocks.get(key);
  if (known && known.until > Date.now()) return known.items;
  const items = await homeItemsRepo.listStock(challengeType, market, questionType);
  stocks.set(key, { items, until: Date.now() + STOCK_TTL_MS });
  return items;
}

export const homeItems = {
  /** `fits`: the difficulties the day has a place for; left out, any. */
  async draw(input: { userId: string; challengeType: string; questionType: string; day: string; lately: ReadonlySet<string>; fits?: readonly string[] }): Promise<HomeDraw | null> {
    const { userId, challengeType, day } = input;
    try {
      const switches = await countryDailySwitches.get();
      const places = switches.places.get(challengeType) ?? 0;
      if (places === 0 || switches.markets.size === 0) return null;
      const [market] = await playerMarkets([userId]);
      if (!market || !switches.markets.has(market)) return null;
      const all = await stockOf(challengeType, market, input.questionType);
      const stock = input.fits ? all.filter((item) => input.fits!.includes(item.difficulty)) : all;
      if (stock.length === 0) return null;
      const ids = new Set(stock.map((item) => item.id));
      const served = async (selected: string[]) => {
        const home = selected.filter((id) => ids.has(id));
        if (home.length === 0) return;
        await homeItemsRepo.recordServed(userId, challengeType, home, day).catch((error) => {
          logger.warn({ err: error, userId, challengeType }, 'Home items of a daily could not be noted; one may come back early');
        });
      };
      const onlyByPlace = new Set(all.filter((item) => item.difficulty === 'hard').map((item) => item.id));
      const today = homeStockOf(stock, places, day);
      if (today.length === 0) return { places: 0, rows: [], onlyByPlace, served };
      const order = homeOrder(today, await homeItemsRepo.listServed(userId, challengeType), day, input.lately, Math.random).slice(0, places + SPARE);
      const rows = new Map((await homeItemsRepo.listRows(order)).map((row) => [row.id, row]));
      return { places, rows: order.flatMap((id) => rows.get(id) ?? []), onlyByPlace, served };
    } catch (error) {
      logger.warn({ err: error, userId, challengeType }, 'Home items of a daily could not be read; the member gets the usual draw');
      return null;
    }
  },
  forget(): void { stocks.clear(); },
};
