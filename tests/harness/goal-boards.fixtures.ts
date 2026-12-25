import type { Goal } from '../../src/modules/harness/harness.goal-boards.rules.js';

// Invented football only.
export const LANGS = ['en', 'ka', 'es', 'tr', 'ru', 'pt', 'de', 'fr', 'it', 'id', 'el', 'ar'];
export const all = (text: string) => Object.fromEntries(LANGS.map((l) => [l, text]));
const four = (right: string) => [right, 'Second Moon', 'Third Moon', 'Fourth Moon'].map((t, i) => ({ id: `o${i}`, text: all(t), is_correct: i === 0 }));

export const PLAYERS = [
  { id: 'a1', team: 'attack', at: [20, 60] }, { id: 'lunardi', team: 'attack', at: [30, 80] }, { id: 'd1', team: 'defense', at: [32, 88] }, { id: 'gk', team: 'keeper', at: [34, 103] },
] as const;
export const STEPS = [
  { kind: 'pass', player: 'a1', to: [30, 80], duration: 1.6 }, { kind: 'carry', player: 'lunardi', to: [33, 92], duration: 1.6 }, { kind: 'run', player: 'd1', to: [33, 94], withPrev: true, duration: 1.6 },
  { kind: 'shot', player: 'lunardi', to: [35, 105], duration: 0.8 },
] as const;
export const DRAWN = { players: PLAYERS, steps: STEPS, start: 2, goal: 4.5, pace: 1.6 };

export const goal = (over: Partial<Goal> = {}): Goal => ({
  id: '7a7a7a7a-7777-4777-8777-7777777a7b01', slug: 'lunardi-moon-cup-2041', status: 'draft', difficulty: 'easy', title: all('Vexo Lunardi — Dust United vs Crater City, 2041'), options: four('Vexo Lunardi, Moon Cup final 2041'),
  fun_fact: all('He played the match with a broken helmet.'), bonus: { question: all('Which foot did he score with?'), options: four('The left one') }, players: PLAYERS, steps: STEPS,
  scorer: 'Vexo Lunardi', match_label: 'Dust United vs Crater City, Moon Cup final', year: 2041, goal_ordinal: 1, schema_version: 1, video_url: null, mirrored_url: 'https://media.example.org/moon.mp4', clip_start_s: null, clip_end_s: null, ...over,
});
