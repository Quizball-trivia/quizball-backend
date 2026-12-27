/** [language, one option, another, read the same]. Invented clubs. */
export const CASES: ReadonlyArray<readonly [string, string, string, boolean]> = [
  ['de', 'Die Krabben', 'die krabben ', true], ['de', 'Die Krabbenkurve', 'Krabbenkurve', true], ['es', 'Una pirueta', 'una  pirueta', true], ['fr', "L'Écume", 'L’ecume', true],
  ['pt', 'Os Imbatíveis', 'Os imbativeis', true], ['el', 'Οι Κάβουρες', 'οι ΚΑΒΟΥΡΕΣ', true], ['el', 'Ένας κάβουρας', 'Κάβουρας', true], ['ar', 'السرطان', 'سرطان', true], ['tr', 'İnciler', 'inciler', true],
  ['ka', '„კიბორჩხალა“', 'კიბორჩხალა', true], ['it', 'Real Brisa-Lunaro', 'Real Brisa Lunaro', true], ['en', 'A crab', 'The crab', true], ['es', '2-1', '2–1', true],
  // Figures, scores and years differ by their signs alone, and an article may be all there is.
  ['en', '1-0', '10', false], ['en', '2-1', '1-2', false], ['en', '1.5', '15', false], ['en', '-1', '1', false], ['en', '90+1', '901', false], ['en', '1990', '1991', false],
  ['ar', '٢-١', '٢١', false], ['ar', '٢', '٣', false], ['en', '1/2', '12', false], ['en', '50%', '50', false], ['en', 'A', 'The', false], ['en', 'A', 'B', false],
  // The same family name, and an article inside a name.
  ['en', 'Tom de Krab', 'Jan de Krab', false], ['de', 'Krabbe Nord', 'Krabbe Süd', false], ['es', 'Villa La Perla', 'Villa Perla', false], ['ru', 'Краб', 'Крабы', false], ['ar', 'الم', 'م', false],
  // Letters and signs of one language, and spaces around a sign between figures.
  ['tr', 'Yıldız', 'YILDIZ', true], ['ar', 'الاب', 'اب', true], ['fa', '۲', '2', true], ['en', '1 / 2', '12', false], ['en', '1, 2', '12', false], ['en', '1 / 2', '1/2', true],
  // An initial is no article.
  ['en', 'A. Moon', 'Moon', false], ['en', 'A. Moon', 'a Moon', false], ['pt', 'O. Krab', 'Krab', false], ['en', 'J. Moon', 'J Moon', true], ['it', 'L. Luna', 'L’Luna', false],
  // Signs alone.
  ['en', '—', ' — ', true], ['en', '—', '?', false],
  // Letters players type without their stroke, a sign before a figure with a space, more articles.
  ['en', 'Østvik', 'Ostvik', true], ['de', 'Großkrabbe', 'GROSSKRABBE', true], ['en', 'Łunar', 'Lunar', true], ['en', 'Æther', 'Aether', true], ['en', 'Crab & Claw', 'Crab Claw', true],
  ['en', '- 1', '-1', true], ['en', '- 1', '1', false], ['en', '–1', '1', false], ['el', 'Τη Σελήνη', 'Σελήνη', true],
  // An invisible hyphen from a copied text.
  ['en', 'Real Lunaro', 'Real Lunaro\u00ad', true],
  // Several figures in one answer stay several, and a pasted space before an initial.
  ['en', '½', '12', false], ['en', '½', '1/2', true], ['en', '1 & 23', '12 & 3', false], ['en', '1 23', '123', false], ['en', '7 and 11', '7 and 11 ', true],
  ['en', '\u00a0A. Moon', 'Moon', false], ['en', '\u00a0The Crabs', 'Crabs', true],
  ['en', 'GD –2', 'GD 2', false], ['en', 'GD - 2', 'GD -2', true], ['en', '.5', '5', false],
  ['en', '-.5', '5', false], ['en', '-.5', '.5', false], ['en', '- .5', '-.5', true], ['es', '1.5', '1,5', true],
  ['en', '(-2)', '2', false], ['en', '1½', '11/2', false], ['en', '1½', '1 1/2', true], ['en', '2²', '22', false], ['ar', '٢½', '٢١/٢', false], ['ar', '٢²', '٢٢', false], ['ar', '١½', '1½', true], ['ja', '２²', '２２', false], ['ar', '١٬٥٠٠', '1.500', false], ['ar', '١٫٥', '1.5', true], ['en', '1, 2', '1.2', false], ['en', '2 -1', '2-1', false], ['en', '2 - 1', '2:1', true],
  ['en', "90'", '90', false], ['en', '50 %', '50%', true], ['en', 'A-', 'A', false], ['en', 'The 2041 Cup', '2041 cup', true],
  ['en', 'A 2', '2', false], ['it', 'L 2', '2', false], ['en', 'The 2041', '2041', true],
];
