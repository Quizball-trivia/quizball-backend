import { createHash } from 'node:crypto';

/**
 * Invented goals only, never real matches: "Club Kav" v "Club Bex", scored by "Darro Kav". Names have no digits, so a
 * name can never contain the minute. Goal i is scored at minute 5 + (i * 7) % 80, and every ninth goal in added time.
 */
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const SYL = ['ka', 'be', 'lo', 'mi', 'tu', 'ra', 'no', 'si', 've', 'do', 'pa', 'xe'];
/** A made-up word for a number: distinct numbers give distinct words. */
export const word = (n: number): string => {
  let out = '';
  let k = n + SYL.length;
  while (k > 0) {
    out = SYL[k % SYL.length]! + out;
    k = Math.floor(k / SYL.length);
  }
  return out[0]!.toUpperCase() + out.slice(1);
};
const names = (s: string) => ({ es: s, en: s, ka: s, tr: s });
const SCRIPTS: Readonly<Record<string, string>> = { ka: 'აბგდევზთიკლმნოპჟრსტუფქღყშჩ', ru: 'абвгдежзийклмнопрстуфхцчшщъы', el: 'αβγδεζηθικλμνξοπρστυφχψωάέ', ar: 'ابتثجحخدذرزسشصضطظعغفقكلمنه' };
/** A made-up name in a language's own letters, letter by letter; as it is where the language writes Latin. */
export const inLetters = (s: string, l: string): string => (SCRIPTS[l] ? s.toLowerCase().replace(/[a-z]/g, (c) => SCRIPTS[l]![c.charCodeAt(0) - 97]!) : s);
const COMPS = ['FIWC', 'CL', 'EURO', 'COPA', 'CLI', 'EL'] as const;

export type Tier = 'easy' | 'medium' | 'hard';

export function inventedGoal(i: number, tier: Tier, over: { match?: number; scorer?: number; comp?: (typeof COMPS)[number]; minute?: { base: number; added: number } } = {}) {
  const match = over.match ?? i;
  const scorer = over.scorer ?? i;
  const date = `2019-0${1 + (match % 9)}-1${match % 10}`;
  const id = `g${date.replace(/-/g, '')}-${sha(`id|${i}`).slice(0, 10)}`;
  return {
    id,
    fingerprint: sha(`fp|${i}`).slice(0, 16),
    tier,
    comp: over.comp ?? COMPS[i % COMPS.length]!,
    year: 2019,
    date,
    stage: 'semi',
    group: null,
    leg: null,
    home: { kind: 'club', crest: null, name: names(`Club ${word(match)}`) },
    away: { kind: 'club', crest: null, name: names(`Club ${word(match + 500)}`) },
    score: [2, 1],
    aet: false,
    pens: null,
    side: 'home',
    scorer: { name: { ...names(`Darro ${word(scorer + 900)}`), ka: inLetters(`Darro ${word(scorer + 900)}`, 'ka') }, photo: null },
    penalty: false,
    scoreAfter: [1, 0],
    image: null,
    minute: over.minute ?? (i % 9 === 8 ? { base: 90, added: 1 + (i % 4) } : { base: 5 + ((i * 7) % 80), added: 0 }),
  };
}

export type InventedGoal = ReturnType<typeof inventedGoal>;

export const keyOf = (goal: { id: string }) => goal.id.replace(/-/g, '');

/** A candidates-file item for a goal: as the private builder writes it, with the official minute equal to the goal's. */
export const candidateItem = (goal: InventedGoal, fame = 20) => ({
  key: keyOf(goal),
  goal,
  fame,
  sources: [`https://example.org/match/${keyOf(goal)}`],
  checks: ['wikipedia_en', 'transfermarkt'],
  official: { minute: { ...goal.minute }, source: `https://www.uefa.com/match/${keyOf(goal).slice(-6)}`, method: 'invented' },
});

export const MORE = ['ru', 'pt', 'de', 'fr', 'el', 'it', 'id', 'ar'] as const;
/** An invented match-record address on the competition organiser's site. */
export const officialPageFor = (comp: string) =>
  ['CL', 'EL', 'EURO', 'USC'].includes(comp) ? 'https://www.uefa.com/uefachampionsleague/match/2000001--club-a-vs-club-b/'
    : ['FIWC', 'KLUB'].includes(comp) ? 'https://www.fifa.com/en/match-centre/match/17/255711/285063/2000001'
      : 'https://www.conmebol.com/libertadores/partido/2000001';
/** What a ready round saves: the goal as checked (with the whole official verdict), and the names in every language. */
export const checkedOf = (goal: InventedGoal) => ({
  goal,
  official: {
    minute: { ...goal.minute }, source: officialPageFor(goal.comp), scorer: goal.scorer.name.en, own_goal: false, penalty: goal.penalty,
    score: [...goal.score], scoreAfter: [...goal.scoreAfter],
  },
});
export const localizedOf = (goal: InventedGoal) => {
  const all = (n: Record<string, string>) => ({ ...n, ...Object.fromEntries(MORE.map((l) => [l, `${n.en} ${l}`])) });
  return { home: all(goal.home.name), away: all(goal.away.name), scorer: { ...goal.scorer.name, ...Object.fromEntries(MORE.map((l) => [l, inLetters(`${goal.scorer.name.en} ${l}`, l)])) } };
};
