import type { TypeDraft, TypeKind } from '../../src/modules/harness/harness.daily-types.rules.js';

// Invented football only: nothing here is, or is near, a question of the game.
export const LANGS = ['en', 'ka', 'es', 'tr', 'ru', 'pt', 'de', 'fr', 'el', 'it', 'id', 'ar'] as const;
const OWN: Record<string, string> = { ka: 'მთვარე', ru: 'луна', el: 'φεγγάρι', ar: 'قمر' };
/** A text in every language: each its own words, with the numbers of the English one kept. */
export const inAll = (en: string) => Object.fromEntries(LANGS.map((l) => [l, l === 'en' ? en : OWN[l] ? `${OWN[l]} ${mark(en, l)} ${(en.match(/\d+/g) ?? []).join(' ')}`.trim() : `${l} ${en}`.slice(0, 200)]));
/** Tells two texts apart in letters of the language's own. */
const LETTERS: Record<string, string> = { ka: 'აბგდევზთიკ', ru: 'абвгдежзик', el: 'αβγδεζηθικ', ar: 'ابتثجحخدذر' };
const mark = (en: string, lang: string) => { const n = [...en].reduce((sum, c) => (sum * 31 + c.charCodeAt(0)) % 9973, 7); return [...n.toString(5).padStart(6, '0')].map((d, i) => LETTERS[lang]![Number(d) + (i % 2) * 5]).join(''); };

const e = (en: string) => ({ en });
export const CLUBS = ['Crater City', 'Dust United', 'Orbit Town', 'Comet Rovers'];
export const career = (name = 'Vexo Lunardi', clubs = CLUBS): TypeDraft => ({ kind: 'career_path', difficulty: 'medium', prompt: e('Guess the player'), payload: { type: 'career_path', clubs: clubs.map(e), display_answer: e(name), accepted_answers: [name, name.split(' ').pop()!] } });
export const clues = (name = 'Vexo Lunardi'): TypeDraft => ({
  kind: 'clue_chain', difficulty: 'medium', prompt: e('Who am I?'),
  payload: { type: 'clue_chain', display_answer: e(name), accepted_answers: [name, name.split(' ').pop()!], clues: ['I was born beside a crater.', 'I began at Dust United.', 'I won the Moon Cup in 2041.', 'I scored twice in that final.', 'I wore number 77 for Orbit Town.'].map((t) => ({ type: 'text', content: e(t) })) },
});
export const statement = (text = 'Dust United won the 2041 Moon Cup final.', truth = true): TypeDraft => ({ kind: 'true_false', difficulty: 'easy', prompt: e(text), payload: { type: 'true_false', options: [{ id: 'true', text: e('True'), is_correct: truth }, { id: 'false', text: e('False'), is_correct: !truth }] } });
export const order = (items = CLUBS, task = 'Order these clubs by the year they first won the Moon Cup, earliest first.'): TypeDraft => ({
  kind: 'put_in_order', difficulty: 'medium', prompt: e(task), payload: { type: 'put_in_order', prompt: e(task), direction: 'asc', items: items.map((label, i) => ({ id: `i${i}`, label: e(label), details: null, emoji: null, sort_value: i + 1 })) },
});
export const pairs = (rows: Array<[string, number, string, number]> = [['Crater City', 9, 'Dust United', 4], ['Orbit Town', 7, 'Comet Rovers', 3], ['Vega FC', 6, 'Nova SC', 2]], stat = 'Moon Cup titles through 2041'): TypeDraft => ({
  kind: 'high_low', difficulty: 'medium', prompt: e(stat), payload: { type: 'high_low', stat_label: e(stat), matchups: rows.map(([l, lv, r, rv], i) => ({ id: `m${i}`, left_name: e(l), left_value: lv, right_name: e(r), right_value: rv })) },
});
export const pick = (right = ['Ada Moon', 'Bo Crater', 'Cy Dust', 'Di Orbit', 'Ed Comet', 'Fay Nova'], wrong = ['Gus Vega', 'Hal Rover', 'Ian Lune'], question = 'Which players scored in the 2041 Moon Cup final?'): TypeDraft => ({
  kind: 'imposter_multi_select', difficulty: 'medium', prompt: e(question), payload: { type: 'imposter_multi_select', options: [...right.map((t, i) => ({ id: `r${i}`, text: e(t), is_correct: true })), ...wrong.map((t, i) => ({ id: `w${i}`, text: e(t), is_correct: false }))] },
});
export const countdown = (answers = ['Crater City', 'Dust United', 'Orbit Town', 'Comet Rovers', 'Vega FC', 'Nova SC'], question = 'Which clubs won the Moon Cup in the 2040s?'): TypeDraft => ({
  kind: 'countdown_list', difficulty: 'medium', prompt: e(question), payload: { type: 'countdown_list', prompt: e(question), answer_groups: answers.map((t, i) => ({ id: `g${i}`, display: e(t), accepted_answers: [t] })) },
});
const ELEVEN = ['Ivo Crater', 'Lux Dust', 'Milo Orbit', 'Nico Comet', 'Otto Vega', 'Pavo Nova', 'Remo Lune', 'Silo Mars', 'Tavi Star', 'Ugo Ray', 'Vexo Lunardi'];
const SPOTS: Array<[string, number, number]> = [['GK', 50, 90], ['LB', 14, 72], ['CB', 38, 72], ['CB', 62, 72], ['RB', 86, 72], ['LM', 14, 48], ['CM', 38, 48], ['CM', 62, 48], ['RM', 86, 48], ['CF', 33, 22], ['CF', 67, 22]];
export const lineUp = (men = ELEVEN, over: Record<string, unknown> = {}): TypeDraft => ({
  kind: 'missing_xi', difficulty: 'medium', prompt: e('Orbit Town – Moon Cup 2041 Final'),
  payload: {
    type: 'missing_xi', team: e('Orbit Town'), opponent: e('Dust United'), match_label: e('Moon Cup 2041 Final'), date: '2041-06-30', season: 2041, score: '1-1 (4-2)', score_checked: '2041-07-02', formation: '4-4-2', layout_version: 2,
    verified: { source: 'wikipedia', also: ['our match records'], matchId: null, checkedAt: '2041-07-02' },
    slots: men.map((m, i) => ({ id: `s${i}`, position: SPOTS[i]![0], number: i + 1, x: SPOTS[i]![1], y: SPOTS[i]![2], name: e(m), tm_id: 900 + i, accepted_answers: [m, m.split(' ').pop()!] })), ...over,
  },
});
const MEN = ['Zed Quill', 'Ada Moon', 'Orin Vale', 'Bo Crater'];
const idOf = (name: string) => 700 + (MEN.includes(name) ? MEN.indexOf(name) : 50 + name.length);
/** Zed Quill and Orin Vale never met; Ada Moon was at a club of each. */
export const chain = (over: Record<string, unknown> = {}, men = ['Zed Quill', 'Ada Moon', 'Orin Vale'], clubs = ['Crater City', 'Orbit Town']): TypeDraft => ({
  kind: 'pass_chain', difficulty: 'medium', prompt: e(`${men[0]} → ${men.at(-1)}`),
  payload: { type: 'pass_chain', start_tm_id: idOf(men[0]!), target_tm_id: idOf(men.at(-1)!), par: men.length - 1, bridges: 6, solution: men.slice(1).map((m, i) => ({ tm_id: idOf(m), kind: 'club', name: e(m), via: e(clubs[i]!) })), ...over },
});
export const ONE_OF_EACH: Record<TypeKind, TypeDraft> = { career_path: career(), clue_chain: clues('Quillon Astra'), true_false: statement(), put_in_order: order(), high_low: pairs(), imposter_multi_select: pick(), countdown_list: countdown(), missing_xi: lineUp(), pass_chain: chain() };
