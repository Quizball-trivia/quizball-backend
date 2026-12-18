import { addDays, releaseDay } from './grid-daily.days.js';

interface WarmDeps {
  version: () => string | null;
  days: () => Promise<ReadonlyMap<string, { boardId: string }>>;
  load: (boardId: string, version: string) => Promise<unknown>;
  failed: (error: unknown) => void;
}

// A version's names are shared, but each replica also needs the intersections
// for each board. Warm the live board and three recent archive days serially.
// No pins or run state are written. Real guesses still check the rollout,
// certification and version status through the normal judge path.
export function dailyBoardWarmer(deps: WarmDeps) {
  let busy = false;
  let loaded = new Set<string>();
  return async (now = new Date()) => {
    if (busy) return;
    busy = true;
    try {
      const version = deps.version();
      if (!version) return;
      const today = releaseDay(now);
      const days = await deps.days();
      const next = new Set<string>();
      for (let i = 0; i < 4; i++) {
        const board = days.get(addDays(today, -i));
        if (!board || deps.version() !== version) continue;
        const key = version + ':' + board.boardId;
        if (!loaded.has(key) && !next.has(key)) {
          try {
            await deps.load(board.boardId, version);
          } catch (error) {
            deps.failed(error);
            continue;
          }
        }
        next.add(key);
      }
      loaded = next;
    } catch (error) {
      deps.failed(error);
    } finally {
      busy = false;
    }
  };
}
