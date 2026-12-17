import { choiceCollisions } from './choice-collisions.js';

export const INDONESIAN_CONTENT_RULES = `Write natural contemporary Bahasa Indonesia for football fans in Indonesia, like a local football journalist. Concise friendly instructions with kamu or direct imperatives. Use sepak bola, kuis, tebak pemain, pemain inti, pemain pengganti, penampilan, gol, asis, tendangan bebas, adu penalti, penjaga gawang, bek, gelandang, penyerang, babak 16 besar, perempat final, semifinal, final, leg pertama/kedua, kandang/tandang, Piala Dunia, Liga Champions, Liga Inggris. Keep proper player/club names, diacritics and brands. Translate country names naturally (Inggris, Belanda, Jerman, Prancis, Italia, Spanyol, Brasil, Argentina, Korea Selatan). Keep every number, score, season, year, leading zero, currency symbol, unit, placeholder, HTML tag, escape, punctuation used for formatting, emoji and newline. Do not convert written numbers to digits or vice versa. Preserve negation, which player/team wins or loses, home/away, ordered choices, deliberate false statements and every fact. No added hints or answers. First person player clues use saya. Do not compress long explanations. Never translate JSON keys or reorder entries.`;

export const indonesianChoiceCollisions = choiceCollisions.bind(null, 'id');

export function indonesianTextProblem(en: string, text: string): string | null {
  if (typeof text !== 'string' || !text.trim()) return 'empty';
  const tokens = (s: string) => (s.match(/\{[^{}]+\}|<\/?[a-zA-Z][^>]*>|%\d*\$?[sdif]|[€£$]/g) ?? []).sort().join('|');
  if (tokens(en) !== tokens(text)) return 'placeholders or currency';
  const numbers = (s: string) => (s.match(/\d+/g) ?? []).sort().join('|');
  if (numbers(en) !== numbers(text)) return 'numbers';
  const scores = (s: string) => (s.match(/\b\d{1,2}[-–:]\d{1,2}\b/g) ?? []).map(v => v.replace(/[–:]/, '-')).sort().join('|');
  if (scores(en) !== scores(text)) return 'scores';
  // Official proper names can contain an English competition name.
  if (en === text && !/^(?:World Cup Willie|.+ World Cup Stadium)$/.test(en) && /\b(?:who|whose|which|what|where|when|how|won|scored|played|the first|his club|this team|I was|I am|was born|national team|starting lineup|world cup)\b/i.test(en)) return 'English copied';
  if (/[\p{Script=Greek}\p{Script=Georgian}\p{Script=Cyrillic}]/u.test(text) && !/[\p{Script=Greek}\p{Script=Georgian}\p{Script=Cyrillic}]/u.test(en)) return 'script';
  return null;
}

export function assertIndonesianReady(texts: Iterable<string>, cache: ReadonlyMap<string, string>): void {
  const errors: string[] = [];
  for (const en of new Set(texts)) {
    const issue = indonesianTextProblem(en, cache.get(en) ?? '');
    if (issue) errors.push(issue + ': ' + en);
  }
  if (errors.length) throw new Error(`Indonesian cache has ${errors.length} issues: ${errors.slice(0, 5).join(' | ')}. No rows written.`);
}
