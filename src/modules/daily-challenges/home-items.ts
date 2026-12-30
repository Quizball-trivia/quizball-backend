// Pure helpers for counting how many days local home stock lasts under the "at most 1 hard item every 3 days" rule.
// Items of the question bank are not drawn for players yet: nothing enforces that a person approved them. The questions made
// at the local desk are (local-questions.ts).

export interface HomeItem {
  id: string;
  difficulty: string;
}

/** An item comes back to a member after this many days at the earliest: with less stock, not every day has a home item. */
export const HOME_CYCLE_DAYS = 30;

/** Of every three days at most one has a hard home item; the others have easy and medium ones. */
export const HARD_EVERY = 3;

/**
 * Pure. What the day's home places are filled from; empty on a day without. A small stock is spread evenly:
 * with half of what 30 days need, every second day has its home items.
 */
export function homeStockOf(
  stock: readonly HomeItem[],
  places: number,
  day: string,
  cycle = HOME_CYCLE_DAYS,
): HomeItem[] {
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
