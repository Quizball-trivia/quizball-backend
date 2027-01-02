import { addDays } from '../daily/daily.calendar.js';
import { FAULT_KINDS, type Fault, type FaultKind } from './daily-player.sheet.js';
import type { Outcome } from './daily-player.run.js';

const georgia = (at: Date) => at.toLocaleString('en-GB', { timeZone: 'Asia/Tbilisi', dateStyle: 'medium', timeStyle: 'short' });
const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** One of the parts a day is played in, as it left itself on disk. `done` false: it was stopped before its end. */
export interface Part { games: ReadonlyArray<{ id: string; name: string }>; done: boolean; outcome: Outcome }
/** The parts as one run, and the games of a stopped part that nobody can speak for: not one of them counts as without faults. */
export function together(parts: readonly Part[]): { outcome: Outcome; missing: string[] } {
  const all = <K extends 'lines' | 'faults' | 'known' | 'once'>(key: K) => parts.flatMap((p) => p.outcome[key] as unknown[]) as Outcome[K];
  const missing = parts.flatMap((p) => {
    if (p.done) return [];
    // Its last game may have been half way: it counts as not played too.
    const reached = p.games.findIndex((g) => g.id === p.outcome.lines.at(-1)?.game);
    return p.games.slice(Math.max(reached, 0)).map((g) => g.name);
  });
  // A part stopped before its first game knows no day.
  const { today, until } = (parts.find((p) => p.outcome.today) ?? parts[0]!).outcome;
  return { outcome: { today, until, lines: all('lines'), faults: all('faults'), known: all('known'), once: all('once') }, missing };
}

/** What people read: one line per game and day, then every fault. `says`: the one line HQ shows. */
export function report(outcome: Outcome, now = new Date(), missing: readonly string[] = []): { text: string; says: string } {
  const { lines, faults, known, once, today } = outcome;
  const games = [...new Set(lines.map((l) => l.game))];
  const played = lines.reduce((n, l) => n + l.played, 0);
  // The run is shortly before the next day opens: that one counts too.
  const next = today && addDays(today, 1);
  const soon = faults.filter((f) => f.day === null || f.day <= next).length;
  const worst = games.map((g) => ({ name: lines.find((l) => l.game === g)!.name, n: faults.filter((f) => f.game === g).length })).filter((g) => g.n).sort((a, b) => b.n - a.n);
  const unplayed = missing.length ? `Not finished: ${missing.slice(0, 6).join(', ')}${missing.length > 6 ? ` and ${missing.length - 6} more` : ''} not played to the end. ` : '';
  const says = unplayed + (faults.length === 0
    ? `Played ${count(games.length, 'game')} (${count(played, 'answer and text', 'answers and texts')}). Nothing${missing.length ? ' else' : ''} wrong.`
    : `${count(faults.length, 'fault')} in ${count(worst.length, 'game')}, ${soon} of them players can meet today or tomorrow: ${worst.slice(0, 5).map((w) => `${w.name} ${w.n}`).join(', ')}.`)
    + (once.length ? ` ${once.length} went wrong in one try only.` : '');
  const byKind = Object.keys(FAULT_KINDS).map((k) => [k, faults.filter((f) => f.kind === k)] as [FaultKind, Fault[]]).filter(([, f]) => f.length);
  const stock = lines.filter((l) => l.stock);
  const undecided = lines.flatMap((l) => (l.undecided ?? []).map((u) => `${l.day ?? l.unit}: ${u}`));
  const text = [
    `# Daily player, ${georgia(now)} (Georgia)`, '', says, '',
    '| Game | Day | Played | Right | Faults | Known |', '|---|---|---:|---:|---:|---:|',
    ...lines.map((l) => `| ${l.name} | ${l.day ?? l.unit} | ${l.played} | ${l.right} | ${l.faults} | ${l.known} |`), '',
    ...(stock.length ? ['## What the online games can deal', '', '| Game | In stock | Really dealt | Left out by its rules | Matches that could not start |', '|---|---:|---:|---:|---:|',
      ...stock.map((l) => `| ${l.unit} | ${l.stock!.items} | ${l.stock!.dealable}${l.stock!.untried ? ` (${l.stock!.untried} not tried)` : ''} | ${l.stock!.onPurpose} | ${l.stock!.failed} of ${l.stock!.tries} |`), ''] : []),
    ...byKind.flatMap(([kind, list]) => [`## ${FAULT_KINDS[kind]} (${list.length})`, '', ...list.map((f) => `- **${lines.find((l) => l.game === f.game)?.name ?? f.game}${f.day ? `, ${f.day}` : ''}**${f.unit === 'day' ? '' : ` (${f.unit})`}: ${f.piece}${f.locales ? ` [${f.locales.join(', ')}]` : ''}. ${f.detail}`), '']),
    ...(undecided.length ? [`## Women's side, not decided yet and no fault (${undecided.length})`, '', ...undecided.map((u) => `- ${u}`), ''] : []),
    ...(known.length ? [`Known and accepted for now: ${known.length}.`] : []), ...(once.length ? [`Went wrong in one try only, not counted: ${once.length}.`] : []), '',
  ].join('\n');
  return { text, says };
}
