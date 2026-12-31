import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { allowWords, brokenTexts, brokenWords } from '../../src/modules/questions/broken-words.js';

test('a word half in another alphabet is broken', () => {
  expect(brokenWords('Ο Μορλάκης σκόραρε στο Παλeο.', 'el', 'Morlakis scored at the Paleo.')).toEqual(['Παλeο']);
  expect(brokenWords('Вортак ушёл из «Лунaра».', 'ru', 'Vortak left Lunara.')).toEqual(['Лунaра']);
  expect(brokenWords('ვორტაკმა бომბარდირის ტიტული მოიგო.', 'ka', 'Vortak was the top scorer.')).toEqual(['бომბარდირის']);
  expect(brokenWords('Vortak ganó con el Лunara.', 'es', 'Vortak won with Lunara.')).toEqual(['Лunara']);
});

test('a word of another language in the middle of the sentence is broken, also when the English has it', () => {
  expect(brokenWords('Ο Μορλάκης dirigió τη Λουνάρα.', 'el', 'Morlakis managed Lunara.')).toEqual(['dirigió']);
  expect(brokenWords('Мяч Вортака made it 3:1.', 'ru', 'A Vortak goal made it 3-1.')).toEqual(['made', 'it']);
  expect(brokenWords('ვორტაკი „ლუნარას“ home სტადიონზე თამაშობდა.', 'ka', 'Vortak played at the home ground of Lunara.')).toEqual(['home']);
  expect(brokenWords('Вортак выиграл требл и „titul“.', 'ru', 'Vortak won the treble and the title.')).toEqual(['titul']);
});

test('names, short names, brands and quoted originals stay', () => {
  for (const [text, lang, en] of [
    ['VARის გამო გოლი არ ჩაითვალა, FC ლუნარამ UEFAს მიმართა.', 'ka', 'VAR ruled the goal out and FC Lunara wrote to UEFA.'],
    ['سجّل لكن الـVAR ألغى الهدف، وFWA منحته الجائزة وHammers.', 'ar', 'He scored but VAR ruled it out; the FWA gave him the prize, Hammers.'],
    ['Девиз клуба — Siempre a la luna.', 'ru', 'The club motto is Siempre a la luna.'],
    ['Siempre a la luna', 'ka', 'Siempre a la luna'],
    ['Το play-off του Champions League το 2027.', 'el', 'The 2027 Champions League play-off.'],
    ['Людовик XIV и форма adidas.', 'ru', 'Louis XIV and the adidas kit.'],
    ['Лига (Més que una lluna) — девиз «Més que una lluna».', 'ru', 'The motto Més que una lluna.'],
    ['Лучшие по версии болельщиков lunara.com', 'ru', 'The best by fans of lunara.com'],
    ['Vortak a gagné à Köln.', 'fr', 'Vortak won in Cologne.'],
  ] as const) expect(brokenWords(text, lang, en)).toEqual([]);
});

test('every text of a question or a day is read, with its place', () => {
  const question = { prompt: { en: 'Who won?', el: 'Ποιος νίκησε;' }, options: [{ text: { en: 'Vortak', el: 'Βόρtακ' } }], accepted_answers: ['Βόρtακ'] };
  expect(brokenTexts(question)).toEqual([{ path: 'options[0].text.el', words: ['Βόρtακ'] }]);
});

test('a broken letter, a sign nobody sees and a letter the language does not have are broken', () => {
  expect(brokenWords('Вортак забил на «Луна\uFFFDаде».', 'ru', 'Vortak scored at the Lunarada.')).toEqual(['«Луна\uFFFDаде».']);
  expect(brokenWords('Vortak marcó, \u200Bmientras Lunara dormía.', 'es', 'Vortak scored while Lunara slept.')).toEqual(['\u200Bmientras']);
  expect(brokenWords('Мірон Вортак.', 'ru', 'Miron Vortak.')).toEqual(['Мірон']);
  expect(brokenWords('Ворталлла купили летом.', 'ru', 'Vortall was bought in summer.')).toEqual(['Ворталлла']);
  expect(brokenWords('ვორტაკმა გააქტიურა პუნქტი და კლუბი დააარსა.', 'ka', 'Vortak triggered the clause and founded the club.')).toEqual([]);
  expect(brokenWords('Sein Passspiel ist gut.', 'de', 'His passing is good.')).toEqual([]);
  expect(brokenWords('می\u200Cخوابد لونارا', 'ar', 'Lunara sleeps')).toEqual([]);
});

test('a word a person passed after a false stop is no longer broken, and only that word', () => {
  allowWords(['Βόρtακ', 7]);
  expect(brokenWords('Ο βόρtακ και ο Λουνtάρα.', 'el', 'Vortak and Lunara.')).toEqual(['Λουνtάρα']);
  allowWords(null);
  expect(brokenWords('Ο βόρtακ.', 'el', 'Vortak.')).toEqual(['βόρtακ']);
});

test('letters of two alphabets in one word are broken in every language, English and copies of it too', () => {
  expect(brokenWords('Which club won the Brіsa Cup?', 'en')).toEqual(['Brіsa']);
  expect(brokenWords('Brіsa Cup', 'es', 'Brіsa Cup')).toEqual(['Brіsa']);
  expect(brokenWords('The გოлი was fine.', 'en')).toEqual(['გოлი']);
  expect(brokenWords('Кубок Brіsa', 'ru', 'Brіsa Cup')).toEqual(['Brіsa']);
  expect(brokenWords('Miron\u200E Vortak', 'en')).toEqual(['Miron\u200E']);
  expect(brokenTexts({ prompt: { en: 'Vоrtak', ka: 'ვორტაკი' } })).toEqual([{ path: 'prompt.en', words: ['Vоrtak'] }]);
});

test('an ending goes on a real abbreviation, not on any capital letters in front', () => {
  expect(brokenWords('GOლი გაიტანა.', 'ka', 'He scored a goal.')).toEqual(['GOლი']);
  expect(brokenWords('سجل هدF', 'ar', 'He scored a goal.')).toEqual(['هدF']);
  expect(brokenWords('VARкой и VARом', 'ru', 'By VAR')).toEqual(['VARкой']);
  expect(brokenWords('VARის, UEFAს და PSVში.', 'ka', 'VAR, UEFA and PSV.')).toEqual([]);
  expect(brokenWords('مباراة لـVAR والـUEFA في المجموعة أH', 'ar', 'VAR and UEFA in group H')).toEqual(['أH']);
});

test('a name of several words in Latin letters is whole, with the small words of any language', () => {
  for (const name of ['FC Lunara am See', 'Vortak sur Mer', 'Miron dos Reis', 'Copa del Luna']) {
    expect(brokenWords(`Клуб ${name} выиграл.`, 'ru', 'The club won.')).toEqual([]);
    expect(brokenWords(`Η ${name} κέρδισε.`, 'el', 'The club won.')).toEqual([]);
  }
});

it('finds the round of a cup left in English', () => {
  expect(brokenWords('Ember Cup 2031/32 Semi-Finals 1st Leg', 'tr', 'Ember Cup 2031/32 Semi-Finals 1st Leg')).toEqual(['Semi-Finals', '1st Leg']);
  expect(brokenWords('Ember Cup 2031/32 Demi-finales, match aller', 'fr', 'Ember Cup 2031/32 Semi-Finals 1st Leg')).toEqual([]);
  expect(brokenWords('Ember Cup 2031/32 Semifinal Leg ke-1', 'id', 'Ember Cup 2031/32 Semi-Finals 1st Leg')).toEqual([]);
  expect(brokenWords('Who won the semi-finals?', 'en')).toEqual([]);
});

test('Arabic writes "and", "for", "in" and "the" onto a name in Latin letters', () => {
  for (const text of ['فاز وLunara بالكأس', 'هدف لVortak', 'لعب بـLunara', 'نادي الـLunara', 'وللـLunara', 'من لعب وَLunara؟']) expect(brokenWords(text, 'ar', 'Vortak and Lunara.')).toEqual([]);
  // A known club also where the English sentence calls it something else.
  for (const text of ['فاز وAjax بالكأس', 'من لعب وَAjax؟']) expect(brokenWords(text, 'ar', 'The Dutch club won.')).toEqual([]);
  expect(brokenWords('سجل ولunara', 'ar', 'He scored.')).toEqual(['ولunara']);
});

test('what only looks like an exception is a broken word', () => {
  for (const [text, lang, en, words] of [
    ['لعب فـScored في روما', 'ar', 'He played in Rome.', ['فـScored']],
    ['Кто забил в матчеее?', 'ru', 'Who scored in the match?', ['матчеее?']],
    ['Έβαλε not out χθες', 'el', 'He scored yesterday.', ['not']],
    ['Αυτός runs γρήγορα', 'el', 'He runs fast.', ['runs']],
    ['Он забил fair play вчера', 'ru', 'He scored yesterday.', ['fair', 'play']],
    ['Он вышел ввв финал', 'ru', 'He reached the final.', ['ввв']],
    ['من مدينةةة بعيدة', 'ar', 'From a distant town.', ['مدينةةة']],
    ['لقبتتت بالنجم', 'ar', 'I was called the star.', ['لقبتتت']],
    ['مبارييية كبيرة في الدوري', 'ar', 'It was a big match in the Semillo league.', ['مبارييية']],
  ] as const) expect(brokenWords(text, lang, en)).toEqual(words);
});

test('terms every press leaves as they are, and the name of a data source, stay', () => {
  for (const [text, lang, en] of [
    ['Приз fair play', 'ru', 'The Fair-Play Prize'], ['Αποφοίτησε cum laude', 'el', 'Graduated cum laude'], ['Τρώει fish and chips', 'el', 'He eats fish and chips'],
    ['Έκανε 70 not out', 'el', 'He made 70 not out'], ['Έκαναν 90 runs μαζί', 'el', 'A 90-run partnership'], ['Η ομάδα juniors', 'el', 'The junior club'], ['წყარო: moon42/match_results', 'ka', 'x'],
  ] as const) expect(brokenWords(text, lang, en)).toEqual([]);
  expect(brokenWords('Вортак забил not out вчера', 'ru', 'x')).toEqual(['not', 'out']);
});

test('a letter three times is right in a cry and where the language writes it so', () => {
  for (const [text, lang] of [['Шшшш!', 'ru'], ['длинношеее', 'ru'], ['شتتت', 'ar']] as const) expect(brokenWords(text, lang, 'x')).toEqual([]);
  expect(brokenWords('لونييي', 'ar', 'Lunillero')).toEqual([]);
  expect(brokenWords('لونييي', 'ar', 'Lunara')).toEqual(['لونييي']);
  expect(brokenWords('Ворталлла', 'ru', 'x')).toEqual(['Ворталлла']);
  expect(brokenWords('пееервый гол', 'ru', 'x')).toEqual(['пееервый']);
});

test('known limit: English left beside a name in Latin letters passes, since a slogan or a title looks the same', () => {
  expect(brokenWords('Вортак scored for AC Lunara', 'ru', 'Vortak scored for AC Lunara')).toEqual([]);
  expect(brokenWords('We are what we are (Мы такие)', 'ru', 'We are what we are')).toEqual([]);
});

test('the rule is the one the agents have', () => {
  // Changed it? Change the copy of the agents (src/harness/broken-words.ts) alike, and this mark in both tests.
  const shared = readFileSync('src/modules/questions/broken-words.ts', 'utf8').split('\n').filter((line, i) => i !== 1).join('\n').split('\n/** The broken words by language')[0]!.trim();
  expect(createHash('sha256').update(shared).digest('hex').slice(0, 12)).toBe('b066c5683332');
});

test('press words with a hyphen, long Georgian endings, and names written with other accents or a prefix stay', () => {
  for (const [text, lang, en] of [
    ['Ο Μορλάκης πέτυχε hat-trick.', 'el', 'Morlakis scored a hat-trick.'],
    ['Вортак получил приз fair-play.', 'ru', 'Vortak won the fair play award.'],
    ['ეს UEFAსთვის პირველია.', 'ka', 'A first for UEFA.'],
    ['سجل فورتاك وVortaké هدفين.', 'ar', 'Two goals by Vortak and Vortake.'],
    ['في الدوري والـUEL.', 'ar', 'In the league and the Europa League.'],
  ] as const) expect(brokenWords(text, lang, en), text).toEqual([]);
  expect(brokenWords('Вортак сделал hat-trick.', 'ru', 'Vortak scored three.')).toEqual(['hat', 'trick']);
});
