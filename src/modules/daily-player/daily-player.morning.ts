import { addDays } from '../daily/daily.calendar.js';
import type { Outcome } from './daily-player.run.js';
import type { Fault, FaultKind } from './daily-player.sheet.js';
import { LOCALES, type Locale } from './daily-player.texts.js';

const LANGUAGES: Record<Locale, string> = { en: 'English', ka: 'Georgian', es: 'Spanish', tr: 'Turkish', ru: 'Russian', pt: 'Portuguese', de: 'German', fr: 'French', el: 'Greek', it: 'Italian', id: 'Indonesian', ar: 'Arabic' };
const inWords = (locales: Iterable<string>): string => {
  const set = new Set(locales);
  return set.size === LOCALES.length ? `all ${LOCALES.length} languages` : and(LOCALES.filter((l) => set.has(l)).map((l) => LANGUAGES[l]));
};
const and = (words: readonly string[]): string => (words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`);
const dayInWords = (day: string): string => new Date(`${day}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long' });

/** What a player would have seen, and the one thing a person does about it. */
const IN_WORDS: Record<FaultKind, { seen: string; todo: (f: Fault) => string }> = {
  missing: { seen: 'something is missing', todo: (f) => (f.game === 'play-page' ? 'Teach the daily player this game.' : f.day ? `Make and store it before ${dayInWords(f.day)} opens.` : 'Add it to the stock. If no match can start, keep the game off the page until then.') },
  refused: { seen: 'a right answer was refused', todo: () => 'Add each spelling here to the names of its answer.' },
  wrong_accepted: { seen: 'a wrong answer was accepted', todo: () => 'Look up each answer: take it off the list, or, if it is right after all, write it into the known cases.' },
  lists_disagree: { seen: 'two games disagree about a footballer', todo: () => 'Look up whether each man really played for both clubs, then correct the list that is wrong.' },
  text_missing: { seen: 'a text is missing', todo: (f) => `Write the text${f.locales ? ` in ${inWords(f.locales)}` : ''}.` },
  text_english: { seen: 'a text is still English', todo: (f) => `Translate the text${f.locales ? ` into ${inWords(f.locales)}` : ''}.` },
  text_broken: { seen: 'a text shows signs instead of words', todo: (f) => `Write the text again${f.locales ? ` in ${inWords(f.locales)}` : ''}.` },
  unfillable: { seen: 'a place nobody can fill', todo: () => 'Change this board or round for another one.' },
  cannot_finish: { seen: 'it cannot be played to the end', todo: () => 'Take this piece out of play, then have it repaired.' },
  bad_numbers: { seen: 'numbers or options are wrong', todo: () => 'Correct this piece, or take it out of play.' },
  broken: { seen: 'the game showed an error', todo: () => 'Give the full report to whoever repairs the code.' },
};
const sentence = (text: string): string => { const t = text.trim().replace(/[.:]$/, ''); return `${t[0]?.toUpperCase() ?? ''}${t.slice(1)}.`; };
/** One fault as a person says it: no language codes, no counts per language, and of a text only the text. */
function told(f: Fault): string {
  const day = f.day ? `${dayInWords(f.day)}, ` : '';
  const words = (text: string) => text.replace(/\b(the|playing in|session in|board in|day in) ([a-z]{2})(?= board|[,.:]|$)/g, (all, before: string, l: string) => (l in LANGUAGES ? `${before} ${LANGUAGES[l as Locale]}` : all))
    .replace(/ \((?:[a-z]{2} \d+(?:, )?)+\)$/, '');
  const text = f.locales && /^"([^"]+)"/.exec(f.detail)?.[1];
  if (text) return sentence(`${day}"${text}" in ${inWords(f.locales!)}`) + ` (${words(f.piece)})`;
  return `${sentence(day + words(f.piece))} ${sentence(words(f.detail))}`;
}
/** Pieces named under one fault; the full report has them all. */
const SHOWN = 3;

/**
 * The one page a person reads in the morning. Nothing wrong: one line. The full report stays beside it.
 * Faults of one kind in one game are one point, because one thing is done about them.
 */
export function morning(outcome: Outcome, now = new Date(), missing: readonly string[] = []): string {
  const { lines, faults, today } = outcome;
  const date = now.toLocaleDateString('en-GB', { timeZone: 'Asia/Tbilisi', day: 'numeric', month: 'long' });
  const names = new Map(lines.map((l) => [l.game, l.name]));
  // Friends and strangers play the same game: "(online)" is no game of its own, nor is its stock.
  const plain = (name: string): string => name.replace(/ \(online[^)]*\)$/, '');
  const gameOf = (f: Fault): string => plain((f.game === 'room-stock' ? f.unit === 'zone_match' ? 'Kick Off' : names.get(`online-${f.unit.replace(/_/g, '-')}`) ?? names.get(f.unit) : undefined) ?? names.get(f.game) ?? f.game);
  const { all, some, read, once } = languagesOf(outcome, plain);
  const games = all.length + some.length + read.length + once.length;
  const quiet = [...(outcome.once.length ? [`${outcome.once.length} failed once and went right when tried again`] : []), ...(outcome.known.length ? [`${outcome.known.length} known and accepted`] : [])].join(', ');

  const group = womensSide(lines);

  if (!games) return `# Games this morning, ${date}\n\nNo game was played. **To do:** start the daily player again.\n`;
  if (!faults.length && !missing.length) {
    return `${date}: all is well. ${games} games were played, ${all.length} of them in all ${LOCALES.length} languages. Nothing to do.${quiet ? ` (${quiet}.)` : ''}\n${group.length ? `\n${group.join('\n')}` : ''}`;
  }

  const points = new Map<string, Fault[]>();
  for (const f of faults) { const key = `${gameOf(f)}|${f.kind}`; points.set(key, [...(points.get(key) ?? []), f]); }
  const next = today && addDays(today, 1);
  // Endless stock can come up at any moment.
  const first = (list: readonly Fault[]): string => list.map((f) => f.day ?? '').sort()[0]!;
  const sorted = [...points.values()].sort((a, b) => first(a).localeCompare(first(b)));
  const point = (list: readonly Fault[], n: number): string => {
    const byDay = [...list].sort((a, b) => (a.day ?? '').localeCompare(b.day ?? ''));
    const f = { ...byDay[0]!, locales: list.some((x) => !x.locales) ? undefined : [...new Set(list.flatMap((x) => x.locales!))] } as Fault;
    const { seen, todo } = IN_WORDS[f.kind];
    const what = [...new Set(byDay.map(told))];
    return [`${n}. **${gameOf(f)}: ${seen}${what.length > 1 ? `, ${what.length} times` : ''}.**`, ...what.slice(0, SHOWN).map((x) => `   - ${x}`),
      ...(what.length > SHOWN ? [`   - And ${what.length - SHOWN} more in the full report.`] : []), `   - **To do:** ${todo(f)}`].join('\n');
  };
  const soon = sorted.filter((list) => first(list) <= next);
  const later = sorted.filter((list) => first(list) > next);
  return [
    `# Games this morning, ${date}`, '',
    faults.length ? `**${sorted.length === 1 ? 'One thing' : `${sorted.length} things`} to do**, ${soon.length} of them ${soon.length === 1 ? 'is' : 'are'} for today or tomorrow.` : 'Nothing was found wrong, but not every game was played.', '',
    ...(missing.length ? ['## Not played to the end', '', `${and([...new Set(missing.map(plain))])}.`, '', '**To do:** start the daily player again. Until then nobody knows about these games.', ''] : []),
    ...(soon.length ? ['## Players can meet this today or tomorrow', '', ...soon.map((list, i) => point(list, i + 1)), ''] : []),
    ...(later.length ? ['## On a later day, there is still time', '', ...later.map((list, i) => point(list, soon.length + i + 1)), ''] : []),
    ...group,
    '## What was played', '',
    ...(all.length ? [`- **Played in all ${LOCALES.length} languages:** ${all.join(', ')}.`] : []),
    ...some.map(([name, locales]) => `- **${name}:** played in ${inWords(locales)}; other languages on other days.`),
    ...(read.length ? [`- **Played once, texts read in all ${LOCALES.length} languages:** ${read.join(', ')}.`] : []),
    ...(once.length ? [`- **Played once, texts not read:** ${once.join(', ')}.`] : []),
    ...(quiet ? ['', `Nothing to do about these: ${quiet}.`] : []),
    '',
  ].join('\n');
}

/** The coming days by name, endless stock as a number. */
function womensSide(lines: Outcome['lines']): string[] {
  const days = lines.flatMap((l) => (l.day ? (l.undecided ?? []).map((u) => `- ${dayInWords(l.day!)}, ${u}.`) : []));
  const online = lines.reduce((n, l) => n + (l.day ? 0 : l.undecided?.length ?? 0), 0);
  if (!days.length && !online) return [];
  return ["## Women's side", '', "Played for Both accepts these footballers under the men's club name. No fault, nothing to do: whether they count there is not decided yet.", '',
    ...days, ...(online ? [`- Friends and online: ${online} more, named in the full report.`] : []), ''];
}

/** Checks between games, not games of their own. */
const NOT_A_GAME: ReadonlySet<string> = new Set(['play-page', 'room-stock', 'two-lists']);

/** Every game by how it was played: in all languages, in some, or once, with its texts read or not. One where nothing at all went right was not played. */
function languagesOf({ lines }: Outcome, plain: (name: string) => string): { all: string[]; some: Array<[string, string[]]>; read: string[]; once: string[] } {
  const games = new Map<string, { played: Set<string>; read: Set<string> }>();
  for (const l of lines) {
    if (NOT_A_GAME.has(l.game) || l.right === 0) continue;
    const name = plain(l.name);
    const game = games.get(name) ?? { played: new Set(), read: new Set() };
    for (const locale of l.playedIn) game.played.add(locale);
    for (const locale of l.readIn) game.read.add(locale);
    games.set(name, game);
  }
  const every = [...games];
  const alone = every.filter(([, g]) => g.played.size === 0);
  return {
    all: every.filter(([, g]) => g.played.size === LOCALES.length).map(([n]) => n),
    some: every.filter(([, g]) => g.played.size > 0 && g.played.size < LOCALES.length).map(([n, g]) => [n, [...g.played]]),
    read: alone.filter(([, g]) => g.read.size === LOCALES.length).map(([n]) => n),
    once: alone.filter(([, g]) => g.read.size < LOCALES.length).map(([n]) => n),
  };
}
