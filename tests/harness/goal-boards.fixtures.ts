import type { Goal } from '../../src/modules/harness/harness.goal-boards.rules.js';

// Invented football only.
export const LANGS = ['en', 'ka', 'es', 'tr', 'ru', 'pt', 'de', 'fr', 'it', 'id', 'el', 'ar'];
export const all = (text: string) => Object.fromEntries(LANGS.map((l) => [l, text]));
export const WRONG = ['Oro Crater — Dust United vs Tide Rovers, 2039', 'Milo Vantor — Tide Rovers vs Dust United, 2040', 'Vexo Lunardi — Moon Town vs Crater City, 2038'] as const;
const four = (right: string) => [right, ...WRONG].map((t, i) => ({ id: `o${i}`, text: all(t), is_correct: i === 0 }));

/** The sha256 of its bytes. */
export const FILE = 'f'.repeat(64);
export const clipAt = (name: string, file = FILE) => `https://lfbwhxvwubzeqkztghok.supabase.co/storage/v1/object/public/goal-clips/${name}-${file}.mp4`;
export const CLIP = clipAt('moon');

/** An invented name in the letters of every language, and stored so. */
const LETTERS: Record<string, string> = { ka: 'აბკდეფგჰიჯქლმნოპყრსტუვწხჩზ', ru: 'абкдефгхижклмнопйрстувщэыз', el: 'αβκδεφγηιξκλμνοπχρστυωψζθς', ar: 'ابكدهفغحيجقلمنوپعرستخثصضطز' };
export const named = (name: string, ...more: string[]) => {
  const say = Object.fromEntries(LANGS.map((l) => [l, LETTERS[l] ? name.replace(/[a-z]/gi, (c) => LETTERS[l]![c.toLowerCase().charCodeAt(0) - 97]!) : name]));
  return { latin: [name, ...more], ...Object.fromEntries(Object.keys(LETTERS).map((l) => [l, [say[l]!]])), say };
};
export const person = (name: string) => ({ id: `wd:${name.replace(/ /g, '')}`, name });
/** A goal as our football database has it for a wrong answer. */
export const scored = (scorer: string, home: string, away: string, played: string) => ({ scorer: named(scorer), person: person(scorer), home: named(home), away: named(away), played, source: 'Moon records' });

export const PLAYERS = [
  { id: 'a1', team: 'attack', at: [20, 60] }, { id: 'lunardi', team: 'attack', at: [30, 80] }, { id: 'd1', team: 'defense', at: [32, 88] }, { id: 'gk', team: 'keeper', at: [34, 103] },
] as const;
export const STEPS = [
  { kind: 'pass', player: 'a1', to: [30, 80], duration: 1.6 }, { kind: 'carry', player: 'lunardi', to: [33, 92], duration: 1.6 }, { kind: 'run', player: 'd1', to: [33, 94], withPrev: true, duration: 1.6 },
  { kind: 'shot', player: 'lunardi', to: [35, 105], duration: 0.8 },
] as const;
export const DRAWN = { players: PLAYERS, steps: STEPS, start: 2, goal: 4.5, pace: 1.6 };

export const goal = (over: Partial<Goal> = {}): Goal => ({
  id: '7a7a7a7a-7777-4777-8777-7777777a7b01', slug: 'lunardi-moon-cup-2041', status: 'draft', difficulty: 'easy', title: all('Vexo Lunardi — Dust United vs Crater City, 2041'), options: four('Vexo Lunardi — Dust United vs Crater City, 2041'),
  fun_fact: all('He played the match with a broken helmet.'), bonus: { question: all('In which minute did he score?'), options: ['63', '64', '65', '66'].map((t, i) => ({ id: `b${i}`, text: all(t), is_correct: i === 0 })) }, players: PLAYERS, steps: STEPS,
  scorer: 'Vexo Lunardi', match_label: 'Dust United vs Crater City, Moon Cup final', year: 2041, goal_ordinal: 1, schema_version: 1, video_url: null, mirrored_url: CLIP, clip_start_s: null, clip_end_s: null, ...over,
});

/** The same drawing as it was measured, in seconds of the clip; what a second reader says who sees it the same way; and what our football database has on it. */
export const MEASURED = { begins: 'move', missing: '', build_start_s: 2, goal_s: 4.5, orientation: { attack_on_screen: 'right' }, players: PLAYERS, steps: STEPS.map((s) => ({ ...s, duration: s.duration / 1.6 })) };
export const READ = {
  followed: true, problem: '', attack_on_screen: 'right', start: 'open_play', goal_s: 4.6, finish: { with: 'left_foot', side: 'middle' },
  ball: [{ s: 2.1, do: 'pass', man: 'A', from: [22, 61], to: [31, 79] }, { s: 3, do: 'carry', man: 'B', from: [31, 79], to: [34, 91] }, { s: 4.1, do: 'shot', man: 'B', from: [34, 91], to: [35, 105] }],
  men: { A: null, B: 41 }, clock: '62:10', clock_s: 2, score_before: '0-0', score_after: '1-0', caption: null,
  off_ball: [], sides: { scoring: 'Dust United', other: 'Crater City', by: 'score' }, file: FILE,
};
export const KNOWN = {
  scorer: 'Vexo Lunardi', assist: 'Oro Crater', played: '2041-05-17', minute: 63, added: null, score: [1, 0], side: 'home', home: 'Dust United', away: 'Crater City', names: { scorer: named('Vexo Lunardi'), home: named('Dust United'), away: named('Crater City', 'Crater City FC') },
  person: person('Vexo Lunardi'), shirt: 41, assist_shirt: 6, team: [[41, 'Vexo Lunardi'], [6, 'Oro Crater']], nth: 1, of: 1, all: 1, source: 'Moon records',
  asked: { scorer: 'Vexo Lunardi', match_label: 'Dust United vs Crater City, Moon Cup final', year: 2041 }, elsewhere: [] as object[],
  wrong: [scored('Oro Crater', 'Dust United', 'Tide Rovers', '2039-04-02'), scored('Milo Vantor', 'Tide Rovers', 'Dust United', '2040-10-11'), scored('Vexo Lunardi', 'Moon Town', 'Crater City', '2038-08-20')],
};
/** What a third look at the finished animation next to the clip brings (`of` comes from the job). */
export const LOOK = { seen: true, problem: '', differences: [{ s: 3, what: 'The defender stands a metre deeper', noticed: false }], file: FILE };
