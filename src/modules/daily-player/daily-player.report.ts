import { FAULT_KINDS, type Fault, type FaultKind } from './daily-player.sheet.js';
import type { Outcome } from './daily-player.run.js';

const georgia = (at: Date) => at.toLocaleString('en-GB', { timeZone: 'Asia/Tbilisi', dateStyle: 'medium', timeStyle: 'short' });
const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** What people read: one line per game and day, then every fault. `says`: the one line HQ shows. */
export function report(outcome: Outcome, now = new Date()): { text: string; says: string } {
  const { lines, faults, known, once, today } = outcome;
  const games = [...new Set(lines.map((l) => l.game))];
  const played = lines.reduce((n, l) => n + l.played, 0);
  const soon = faults.filter((f) => f.day === null || f.day <= today).length;
  const worst = games.map((g) => ({ name: lines.find((l) => l.game === g)!.name, n: faults.filter((f) => f.game === g).length })).filter((g) => g.n).sort((a, b) => b.n - a.n);
  const says = faults.length === 0
    ? `Played ${count(games.length, 'game')} (${count(played, 'answer and text', 'answers and texts')}). Nothing wrong.`
    : `${count(faults.length, 'fault')} in ${count(worst.length, 'game')}, ${soon} of them players can meet today: ${worst.slice(0, 5).map((w) => `${w.name} ${w.n}`).join(', ')}.`;
  const byKind = Object.keys(FAULT_KINDS).map((k) => [k, faults.filter((f) => f.kind === k)] as [FaultKind, Fault[]]).filter(([, f]) => f.length);
  const stock = lines.filter((l) => l.stock);
  const text = [
    `# Daily player, ${georgia(now)} (Georgia)`, '', says, '',
    '| Game | Day | Played | Right | Faults | Known |', '|---|---|---:|---:|---:|---:|',
    ...lines.map((l) => `| ${l.name} | ${l.day ?? l.unit} | ${l.played} | ${l.right} | ${l.faults} | ${l.known} |`), '',
    ...(stock.length ? ['## What the online games can deal', '', '| Game | In stock | Really dealt | Left out by its rules | Matches that could not start |', '|---|---:|---:|---:|---:|',
      ...stock.map((l) => `| ${l.unit} | ${l.stock!.items} | ${l.stock!.dealable}${l.stock!.untried ? ` (${l.stock!.untried} not tried)` : ''} | ${l.stock!.onPurpose} | ${l.stock!.failed} of ${l.stock!.tries} |`), ''] : []),
    ...byKind.flatMap(([kind, list]) => [`## ${FAULT_KINDS[kind]} (${list.length})`, '', ...list.map((f) => `- **${lines.find((l) => l.game === f.game)?.name ?? f.game}${f.day ? `, ${f.day}` : ''}**${f.unit === 'day' ? '' : ` (${f.unit})`}: ${f.piece}${f.locales ? ` [${f.locales.join(', ')}]` : ''}. ${f.detail}`), '']),
    ...(known.length ? [`Known and accepted for now: ${known.length}.`] : []), ...(once.length ? [`Went wrong once and right the second time: ${once.length}.`] : []), '',
  ].join('\n');
  return { text, says };
}
