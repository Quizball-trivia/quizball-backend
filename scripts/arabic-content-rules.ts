import { choiceCollisions } from './choice-collisions.js';

export const ARABIC_CONTENT_RULES = `Use natural, concise Modern Standard Arabic for football fans across the Arab world. No dialect, no unnecessary diacritics, no tatweel. Preserve all facts, tense, negation and degree of specificity. Keep first-person clues in first person. Never solve a clue or add any hint. Translate display names into their standard Arabic sports forms, e.g. ليونيل ميسي، ريال مدريد، برشلونة، ليفربول، مانشستر يونايتد، محمد صلاح. Keep Quizball and codes, identifiers, brands as required. Use كرة القدم, اختبار, خمن اللاعب, مزاد اللاعبين, التشكيلة, حارس مرمى, ركلة جزاء, ركلات الترجيح, دوري أبطال أوروبا, كأس العالم, الدوري الإنجليزي الممتاز, التحدي اليومي, لوحة الصدارة. Use Arabic punctuation including ؟ and ،. Keep Western digits 0-9, scores and season ranges in source order. Keep every number, placeholder, currency symbol, markup tag, interpolation token, line break and URL unchanged. Never insert invisible direction marks, reorder a score, translate a variable, or add Markdown. Return only translated text in each field.`;

export const arabicChoiceCollisions = choiceCollisions.bind(null, 'ar');

// A number can be part of a competition's name, or expressed by the Arabic dual.
// Match whole phrases on BOTH sides, once per occurrence. Keep all other figures
// (including years and score lines) subject to the normal exact checks.
const equivalents: [RegExp, RegExp][] = [
  [/\bLigue 1\b/i, /الدوري الفرنسي(?: (?:للدرجة|الدرجة) الأولى)?(?![\p{L}])/u],
  [/\b1st leg\b/i, /(?:الذهاب|ذهاب)(?![\p{L}])/u],
  [/\b2nd leg\b/i, /(?:الإياب|إياب)(?![\p{L}])/u],
  [/\b2 goals\b/i, /(?<![\p{L}])هدف(?:ان|ين)(?![\p{L}])/u],
  [/\b2 (?:games|matches)\b/i, /(?<![\p{L}])مبارات(?:ان|ين)(?![\p{L}])/u],
  [/\b2 seasons\b/i, /(?<![\p{L}])موسم(?:ان|ين)(?![\p{L}])/u],
  [/\b2 years\b/i, /(?<![\p{L}])(?:عام|سنت)(?:ان|ين)(?![\p{L}])/u],
];

function figuresMatch(en: string, text: string): boolean {
  const numbers = (s: string) => (s.match(/\d+/g) ?? []).sort().join('|');
  if (numbers(en) === numbers(text)) return true;
  for (const [source, target] of equivalents) {
    while (source.test(en) && target.test(text)) {
      en = en.replace(source, ' ');
      text = text.replace(target, ' ');
    }
  }
  return numbers(en) === numbers(text);
}

export function arabicTextProblem(en: string, text: string): string | null {
  if (typeof text !== 'string' || !text.trim()) return 'empty';
  if (/[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u.test(text)) return 'bidi control';
  if (/[٠-٩۰-۹]/u.test(text)) return 'digits';
  const tokens = (s: string) => (s.match(/\{[^{}]+\}|<\/?[a-zA-Z][^>]*>|%\d*\$?[sdif]|[€£$]/g) ?? []).sort().join('|');
  if (tokens(en) !== tokens(text)) return 'placeholders or currency';
  if (!figuresMatch(en, text)) return 'numbers';
  const scores = (s: string) => (s.match(/\b\d{1,2}[-–:]\d{1,2}\b/g) ?? []).map(v => v.replace(/[–:]/, '-')).sort().join('|');
  if (scores(en) !== scores(text)) return 'scores';
  // Official proper names can contain an English competition name.
  if (en === text && !/^(?:World Cup Willie|.+ World Cup Stadium)$/.test(en) && /\b(?:who|whose|which|what|where|when|how|won|scored|played|the first|his club|this team|I was|I am|was born|national team|starting lineup|world cup)\b/i.test(en)) return 'English copied';
  if (/[\p{Script=Greek}\p{Script=Georgian}\p{Script=Cyrillic}]/u.test(text) && !/[\p{Script=Greek}\p{Script=Georgian}\p{Script=Cyrillic}]/u.test(en)) return 'script';
  return null;
}

export function assertArabicReady(texts: Iterable<string>, cache: ReadonlyMap<string, string>): void {
  const errors: string[] = [];
  for (const en of new Set(texts)) {
    const issue = arabicTextProblem(en, cache.get(en) ?? '');
    if (issue) errors.push(issue + ': ' + en);
  }
  if (errors.length) throw new Error(`Arabic cache has ${errors.length} issues: ${errors.slice(0, 5).join(' | ')}. No rows written.`);
}
