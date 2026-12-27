import { everyRecord } from '../footballers/footballers.universe.js';
import { rejected } from '../daily/daily.errors.js';
import type { DailyStartContext } from '../daily/daily.service.js';
import type { TenableList } from '../tenable/tenable.content.js';
import { allNamed, judge, sharedReadings, type Directory, type Verdict } from '../tenable/tenable.identify.js';
import { isNameLocale, shownName, type NameLocale } from '../tenable/tenable.names.js';
import { withTranslatedText } from '../tenable/tenable.text.js';

/**
 * Football Tenable's solo daily, pure: one hidden top-10 list, 3 lives, no clock. A right answer takes its slot; a
 * wrong one (a real entity that is not on the list) costs a life; everything else is free. Done at 10/10, at 0 lives
 * or on giving up. Score = slots found; the board's tie-break is lives left.
 */
export const LIVES = 3;

export type EndReason = 'complete' | 'lives' | 'gaveUp';
export type LastKind = Verdict['kind'] | 'repeatWrong';

/**
 * tenable_runs.state: f = entity ids found, in the order found; w = wrong entity ids, in order; l = lives left;
 * end = why the run finished; last = the latest answer's verdict; k = answers judged (any kind); ru = started in
 * Russian, el = started in Greek (shown the release's Greek names when it has them; a Greek run from before has lc = 'el'
 * and keeps the names it started with), lc = started in a locale with translated display names (names are shown in that language;
 * what is accepted does not depend on it).
 */
export interface RunState {
  v: 1;
  f: string[];
  w: string[];
  l: number;
  done: boolean;
  end: EndReason | null;
  last: { kind: LastKind; text: string; eid: string | null } | null;
  k: number;
  ru?: true;
  el?: true;
  lc?: NameLocale;
}

export const newState = (context?: DailyStartContext): RunState => ({
  v: 1, f: [], w: [], l: LIVES, done: false, end: null, last: null, k: 0,
  ...(context?.locale === 'ru' ? { ru: true as const } : context?.locale === 'el' ? { el: true as const } : isNameLocale(context?.locale) ? { lc: context.locale } : {}),
});
/** No clock: nothing ever settles by itself. */
export const project = (s: RunState): RunState => s;
/**
 * A corrected list: an unfinished run starts again on it (its finds may not be on the new list), in its language and with
 * its own flags (a Greek run from before Greek names, lc = 'el' without el, keeps the names it started with).
 */
export const rebase = (s: RunState): RunState => ({ ...newState(), ...(s.ru ? { ru: true as const } : {}), ...(s.el ? { el: true as const } : {}), ...(s.lc ? { lc: s.lc } : {}) });
export const completion = (s: RunState): { score: number; stat: number } | null => (s.done ? { score: s.f.length, stat: s.l } : null);

/**
 * The text already cost a life as a namesake's. A footballer who stands in the release twice is as well known as his
 * better-known record, so a name may mean him now that meant the other man when a saved run paid for it.
 */
const paidByName = (s: RunState, directory: Directory, text: string, eid: string): boolean => {
  if (directory.entity(eid)?.records === undefined) return false;
  const paid = everyRecord(s.w, directory.entity);
  return sharedReadings(directory, text).some((other) => paid.has(other));
};

export function say(s: RunState, list: TenableList, directory: Directory, text: string, pick: string | null): RunState {
  // A finished run is never saved again (that would rewrite its completion time, the board's tiebreak).
  if (s.done) throw rejected('run_done');
  const eids = list.slots.map((slot) => slot.eid);
  const found = new Set(s.f.map((eid) => eids.indexOf(eid)).filter((i) => i >= 0));
  const verdict = judge(directory, list.slots, found, text, pick, new Set(s.w));
  const k = s.k + 1;
  const trimmed = text.trim().slice(0, 60);
  // Only second records of men already found are left (a run saved before they were one man): nothing more can be named.
  if (allNamed(directory, list.slots, found)) {
    return { ...s, k, done: true, end: 'complete', last: { kind: verdict.kind === 'wrong' ? 'unknown' : verdict.kind, text: trimmed, eid: verdict.kind === 'repeat' ? verdict.eid : null } };
  }
  if (verdict.kind === 'right') {
    const f = [...s.f, verdict.eid];
    const complete = allNamed(directory, list.slots, new Set([...found, verdict.slot]));
    return { ...s, f, k, done: complete, end: complete ? 'complete' : null, last: { kind: 'right', text: trimmed, eid: verdict.eid } };
  }
  if (verdict.kind === 'wrong') {
    // The same wrong entity twice costs nothing: the player already paid for it, whichever of his records the run kept.
    if (everyRecord(s.w, directory.entity).has(verdict.eid) || (!pick && paidByName(s, directory, text, verdict.eid))) return { ...s, k, last: { kind: 'repeatWrong', text: trimmed, eid: verdict.eid } };
    const l = s.l - 1;
    return { ...s, w: [...s.w, verdict.eid], l, k, done: l <= 0, end: l <= 0 ? 'lives' : null, last: { kind: 'wrong', text: trimmed, eid: verdict.eid } };
  }
  return { ...s, k, last: { kind: verdict.kind, text: trimmed, eid: verdict.kind === 'repeat' ? verdict.eid : null } };
}

export function giveUp(s: RunState): RunState {
  if (s.done) throw rejected('run_done');
  return { ...s, done: true, end: 'gaveUp' };
}

/** How many practice towers are offered (the client opens the first one the player has not finished). */
export const PRACTICE_LIMIT = 8;
const TIER_ORDER: Record<TenableList['tier'], number> = { easy: 0, medium: 1, hard: 2 };

/**
 * The practice towers: closed days (unranked for everyone, guests included) whose list is approachable, easiest first,
 * then the most recent lists (an as-of date means current players), then the newest day. Hard lists are never offered
 * as a warm-up. Only day ids leave the server: a practice tower is played like any closed day.
 */
export function practiceDays(days: Iterable<{ day: string; list: Pick<TenableList, 'tier' | 'asOf'> }>, today: string, limit = PRACTICE_LIMIT): string[] {
  return [...days]
    .filter((d) => d.day < today && d.list.tier !== 'hard')
    .sort((a, b) => TIER_ORDER[a.list.tier] - TIER_ORDER[b.list.tier] || (b.list.asOf ?? '').localeCompare(a.list.asOf ?? '') || b.day.localeCompare(a.day))
    .slice(0, limit)
    .map((d) => d.day);
}

type Localized = { es: string; en: string; ka: string; tr: string; ru?: string; pt?: string; de?: string; id?: string; ar?: string; it?: string; fr?: string; el?: string };
export interface PublicSlot { rank: number; name: string | null; figure: TenableList['slots'][number]['figure'] | null; found: boolean }
export interface PublicRunState {
  day: string;
  list: { title: Localized; note: Localized | null; asOf: string | null; kind: TenableList['kind']; release: string };
  /** Every slot's rank; names and figures only of slots this run found, or of every slot once the run is over. */
  slots: PublicSlot[];
  lives: number;
  maxLives: number;
  /** Names the wrong answers were read as. */
  misses: string[];
  last: { kind: LastKind; text: string; name: string | null; rank: number | null; n: number } | null;
  done: boolean;
  end: EndReason | null;
  score: number;
  /** The rest of the list is shown as soon as the run is over (complete, out of lives or given up), today's included. */
  disclosed: boolean;
  /** The kit's daily-game wire contract: this game has no clock. */
  open: false;
  deadline: null;
  serverNow: string;
  ranked: boolean;
  rank?: number;
}

export function publicState(s: RunState, day: string, content: { list: TenableList; directory: Directory } | null, now: number, extra: { ranked: boolean; disclose: boolean; rank?: number }): PublicRunState {
  const list = content?.list;
  const nameOf = (eid: string | null) => (eid && content ? shownName(content.directory, eid, s.ru ? 'ru' : s.el ? 'el' : s.lc, { greekNames: s.el === true }) : null);
  const text = list ? withTranslatedText(list) : null;
  const eids = list ? list.slots.map((slot) => slot.eid) : [];
  const found = new Set(s.f);
  return {
    day,
    list: list
      ? { title: text!.title, note: text!.note, asOf: list.asOf, kind: list.kind, release: list.release }
      : { title: { es: '', en: '', ka: '', tr: '' }, note: null, asOf: null, kind: 'player', release: '' },
    slots: (list?.slots ?? []).map((slot, i) => {
      const mine = found.has(slot.eid);
      // The whole list is shown only at the end of the run (a loss teaches the rest): while it is played, its answers are
      // the game. `extra.disclose` (the day is closed) does not gate it.
      const shown = mine || s.done;
      return { rank: i + 1, name: shown ? nameOf(slot.eid) : null, figure: shown ? slot.figure : null, found: mine };
    }),
    lives: s.l,
    maxLives: LIVES,
    misses: s.w.map((eid) => nameOf(eid) ?? '?'),
    last: s.last && { kind: s.last.kind, text: s.last.text, name: nameOf(s.last.eid), rank: s.last.eid && eids.includes(s.last.eid) && found.has(s.last.eid) ? eids.indexOf(s.last.eid) + 1 : null, n: s.k },
    done: s.done,
    end: s.end,
    score: s.f.length,
    disclosed: s.done,
    open: false,
    deadline: null,
    serverNow: new Date(now).toISOString(),
    ranked: extra.ranked,
    ...(extra.rank !== undefined ? { rank: extra.rank } : {}),
  };
}
