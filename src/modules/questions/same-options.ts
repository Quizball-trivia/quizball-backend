import { foldLatin } from '../../lib/latin-fold.js';

// Two answers a player of one language reads as the same: whoever knows the right one can still lose. Every place that
// writes options asks here, and the database refuses what gets past them (option_clashes() in the migration
// 20261230150000 is this file in SQL; its test runs both on the same texts). The agents have a copy: src/same-options.ts.

/** What stands before a name and says nothing. Words of one language, for "la" is an article in one and a note in another. */
const ARTICLES: Readonly<Record<string, string>> = {
  en: 'the|an|a', es: 'el|la|los|las|una|un', pt: 'os|as|o|a|uma|um', fr: 'les|le|la|l|une|un|des', it: 'il|lo|la|gli|le|i|l|una|uno|un',
  de: 'der|die|das|den|dem|eine|einen|ein', el: 'ο|η|το|οι|τα|τον|την|τη|τουσ|τισ|ενασ|εναν|μια|ενα', tr: 'bir',
};
const LEADING = new Map([...Object.entries(ARTICLES).map(([l, a]) => [l, new RegExp(`^(?:${a}) (?=\\S)`)] as const), ['ar', /^ال(?=\S{2})/] as const]);
const MARKS = /[\u00ad\ufeff\u0300-\u036f\u0640\u064b-\u065f\u0670]/g;
const SIGNS = /[\s!"&'()*,./:;?@[\\\]^_`{|}~\u00a1\u00a7\u00ab\u00b7\u00bb\u00bf\u060c\u061b\u061f\u066b\u066c\u2000-\u206f\u3000-\u303f-]+/g;

/** A text without case, accents, spaces, signs and a leading article. Between and before figures a sign counts: 1-0 is not 10. An initial is no article: "A. Moon". */
export function readsAs(text: string, lang: string): string {
  const said = foldLatin(text.normalize('NFKD').replace(MARKS, '').toLowerCase())
    .replace(/[\u0660-\u0669\u06f0-\u06f9]/g, (d) => String(d.charCodeAt(0) & 15))
    .replace(/(?<=[0-9])\s*[-\u2010-\u2015\u2212:]\s*(?=[0-9])/g, '¤').replace(/(?<=[0-9])\s*[.,\u066b\u066c]\s*(?=[0-9])/g, '¬').replace(/(?<=[0-9])\s*[/\u2044]\s*(?=[0-9])/g, '¦')
    .replace(/^\s*[-\u2010-\u2015\u2212]\s*(?=[0-9])/, '¬').replace(/(\s)[-\u2212](?=[0-9])/g, '$1¬')
    .trim().replace(/^(\S)\.\s*/, '$1').replace(SIGNS, ' ').trim().replace(/(?<=[0-9]) (?=[0-9])/g, '¸');
  // (Signs alone, "—", are read as they stand.)
  return said.replace(LEADING.get(lang) ?? /^$/, '').replace(/ /g, '') || text.normalize('NFKD').replace(/[\s\u00ad\u200b-\u200f\u2060\ufeff]/g, '');
}

type Text = Partial<Record<string, string>>;
export interface Clash { lang: string; /** What both read as: the same clash before and after a change of the words around it. */ key: string; size: number; said: string }
/** What the games show of an option: its English where the language is missing. */
const shown = (o: Text, lang: string): string => { const t = o?.[lang]; return (typeof t === 'string' && t.trim() ? t : typeof o?.en === 'string' ? o.en : '').trim(); };
/** Pure: the options that read the same, per language: `de: Die Krabben (The Crabs / The Lobsters)`. */
export function clashesOf(options: readonly Text[]): Clash[] {
  const out: Clash[] = [];
  for (const lang of new Set(options.flatMap((o) => Object.keys(o ?? {}).filter((k) => /^[a-z]{2}$/.test(k))))) {
    const alike = new Map<string, Text[]>();
    for (const o of options) {
      const key = readsAs(shown(o, lang), lang);
      if (key) alike.set(key, [...(alike.get(key) ?? []), o]);
    }
    for (const [reading, same] of alike) {
      if (same.length < 2) continue;
      const english = lang === 'en' ? [] : same.flatMap((o) => o.en?.trim() || []);
      out.push({ lang, key: `${lang}:${reading}`, size: same.length, said: `${lang}: ${shown(same[0]!, lang)}${english.length ? ` (${english.join(' / ')})` : ''}` });
    }
  }
  return out;
}
export const optionClashes = (options: readonly Text[]): string[] => clashesOf(options).map((c) => c.said);

/** For the person who saves: which language, which words, which answers. */
export function sameAnswers(clashes: readonly string[]): string {
  const names = new Intl.DisplayNames(['en'], { type: 'language' });
  return `Two answers read the same. ${clashes.map((c) => `${names.of(c.slice(0, 2)) ?? c.slice(0, 2)}: ${c.slice(4)}`).join('; ')}. Change one of them, then save again.`;
}
/** The same for the database's refusal ("Two answers read the same: de: …; fr: …"); null: another error. */
export function sameAnswersMessage(error: string): string | null {
  const said = /^Two answers read the same: (.+)$/s.exec(error)?.[1];
  return said ? sameAnswers(said.split(/; (?=[a-z]{2}: )/)) : null;
}
