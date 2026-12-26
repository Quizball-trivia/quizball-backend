import { describe, expect, it } from 'vitest';
import { clueWords, mayHoldPassport, pageQuestion, pagesCanProve, seasonsPlayed, sentencesWith, type PageClue, type PageEvidence } from '../../src/modules/football-grid/football-grid-pages.js';
import { provableVerdicts, type SheetEvidence } from '../../src/modules/football-grid/football-grid-sheets.js';

const clue = (family: PageClue['family'], label: string, key = `${family}:x`): PageClue => ({ family, key, label, rule: 'it counts' });
const mate = clue('teammate', 'Club teammate of Jude Quíll');
const boss = clue('manager', 'Oskar Vesper');
const cup = clue('trophy_award', 'Lumen Cup winner');
const club = clue('club', 'Lumen FC');
const url = 'https://en.wikipedia.org/wiki/Ivo_Lumen';
const page = (sheet: Record<string, unknown>, evidence?: PageEvidence | null) => ({ url, sheet, evidence });
const pages = (own: PageEvidence | null, first: ReturnType<typeof page> | null = null): SheetEvidence => ({ player: page({ page: 'Ivo Lumen', clubs: ['2010-2012 Lumen'], honours: ['Lumen: Lumen Cup 2011'] }, own), clues: [first, null] });
const seasons = ['2010–11 | Lumen | League 30'];

describe('Tic Tac Toe check: the stored page beside the career sheet', () => {
  it('finds whole words only, whatever the accents, in the page\'s order', () => {
    const said = ['He met Quill there.', 'A quillwork museum.', 'QUÍLL and he won it.', 'Nothing.'];
    expect(sentencesWith(said, ['quill'], 8)).toEqual([said[0], said[2]]);
    expect(sentencesWith(said, ['quill'], 1)).toEqual([said[0]]);
    expect(sentencesWith(said, [], 8)).toEqual([]);
    expect(sentencesWith(undefined, ['quill'], 8)).toEqual([]);
  });

  it('looks for the man, the title or the position a clue names, and for nothing his clubs already settle', () => {
    expect(clueWords(mate)).toEqual([['quill'], 8]);
    expect(clueWords(cup)).toEqual([['lumen cup'], 8]);
    expect(clueWords(clue('wildcard', 'Midfielder'))[0]).toContain('midfield');
    expect(clueWords(clue('wildcard', 'Treble winner'))[0]).toContain('treble');
    for (const settled of [club, clue('wildcard', 'Born in the 1990s'), clue('wildcard', '100+ international caps')]) expect(clueWords(settled)).toEqual([[], 0]);
  });

  it('asks with both men\'s seasons and the sentences about each other, and shows of the other man no honours', () => {
    const quill = page({ page: 'Jude Quíll', clubs: ['2010-2015 Lumen'], honours: ['Quill Shield'] }, { seasons, honours: 'Quill Shield', said: ['Quill was born.', 'Ivo Lumen passed to him.'] });
    const asked = JSON.parse(pageQuestion('Ivo Lumen', pages({ seasons, honours: 'Lumen Cup: 2010–11', said: ['One.', 'Two.', 'Three.', 'He played beside Quill.'] }, quill), [mate, club])!);
    expect(asked.sheet).toMatchObject({ start: ['One.', 'Two.', 'Three.'], seasons, honours: 'Lumen Cup: 2010–11' });
    expect(asked.clue1).toMatchObject({ 'his page': { page: 'Jude Quíll', clubs: ['2010-2015 Lumen'] }, 'his seasons': seasons,
      'footballer page on him': ['He played beside Quill.'], 'his page on the footballer': ['Ivo Lumen passed to him.'] });
    expect(JSON.stringify(asked.clue1)).not.toContain('Quill Shield');
    expect(asked.clue2).toEqual({ clue: 'Lumen FC', 'counts when': 'it counts' });
  });

  it('gives the manager\'s exact dates, keeps the sheet\'s honours when the page text has none, and is not asked without a page', () => {
    const vesper = page({ page: 'Oskar Vesper', managed: ['2010-2012 Lumen'] }, { record: ['Lumen | 1 July 2010 | 3 May 2012'] });
    const asked = JSON.parse(pageQuestion('Ivo Lumen', pages({ seasons }, vesper), [boss, club])!);
    expect(asked.clue1).toMatchObject({ 'his page': { managed: ['2010-2012 Lumen'] }, 'his teams, exact dates': ['Lumen | 1 July 2010 | 3 May 2012'], 'footballer page on him': [] });
    expect(asked.sheet.honours).toEqual(['Lumen: Lumen Cup 2011']);
    expect(pageQuestion('Ivo Lumen', pages(null, vesper), [boss, club])).toBeNull();
    expect(pageQuestion('Ivo Lumen', pages({ said: ['x'.repeat(60_000)] }, vesper), [boss, club])).toBeNull();
  });

  it('reads which seasons he played in: a division that ends in a number is no appearance', () => {
    expect(seasonsPlayed(['Lumen FC (loan) | 2016–17 | Ligue 1 | League 3 | Total 3', '2016 | Lumen | League 9', 'Lumen | 1998−99 | First League | Total 4', 'Lumen | 1999–2000 | First League | Total 1'])
      .map(({ names, from, to }) => [names[0], from, to])).toEqual([['lumen', 2016, 2017], ['lumen', 2016, 2016], ['lumen', 1998, 1999], ['lumen', 1999, 2000]]);
    expect(seasonsPlayed(['Lumen | 2016–17 | Ligue 1', 'Lumen | 2016 | Vesper League 1', 'Lumen | 2016 | Liga 1', 'Lumen | 2016–17', 'Lumen | League 9', 'Lumen | 2016–17 | First League'])).toEqual([]);
    expect(seasonsPlayed(undefined)).toEqual([]);
  });

  describe('a yes counts only when the pages back it', () => {
    const man = (evidence: PageEvidence | null, sheet: Record<string, unknown> = {}) => page(sheet, evidence);
    const proves = (c: PageClue, own: ReturnType<typeof page>, his: ReturnType<typeof page> | null = null) => pagesCanProve(c, 0, 'Ivo Lumen', { player: own, clues: [his, null] });
    const table = (...lines: string[]) => man({ seasons: lines });
    const year = new Date().getUTCFullYear();

    it.each<[string, string[], string[], boolean]>([
      ['one season at one club', ['Lumen FC | 2010–11 | First League | League 3'], ['Lumen (loan) | 2010–11 | First League | League 9'], true],
      ['a season apart', ['Lumen | 2010–11 | First League | League 3'], ['Lumen | 2011–12 | First League | League 9'], false],
      ['on its books without a game', ['Lumen | 2010–11 | First League'], ['Lumen | 2010–11 | First League | League 9'], false],
      ['the same division, other clubs', ['Lumen | 2010–11 | First League | League 3'], ['Vesper | 2010–11 | First League | League 9'], false],
      ['the division written before the club', ['2010–11 | First League | Lumen | League 3'], ['2010–11 | First League | Vesper | League 9'], false],
      ['clubs that share a name', ['Tarn (Northland) | 2010–11 | First League | League 3'], ['Tarn (Southland) | 2010–11 | First League | League 9'], false],
      ['a second team', ['Lumen II | 2010–11 | Third League | League 3'], ['Lumen II | 2010–11 | Third League | League 9'], false],
      ['no table', [], ['Lumen | 2010–11 | First League | League 9'], false],
    ])('teammate: %s', (_case, own, his, proven) => {
      expect(proves(mate, table(...own), table(...his))).toBe(proven);
      expect(proves(mate, table(...his), table(...own))).toBe(proven);
    });

    it('teammate: a national team is no club', () => {
      const lumenia = (...lines: string[]) => man({ seasons: lines }, { 'national teams': ['2008-2014 Lumenia [20 caps]'] });
      expect(proves(mate, lumenia('Lumenia | 2010 | 5'), lumenia('Lumenia | 2010 | 7'))).toBe(false);
    });

    it('teammate: a sentence about the other man counts beside years that overlap, not beside years that only touch', () => {
      const own = (said: string[]) => man({ said }, { clubs: ['2010-2012 Lumen'] });
      const his = (from: string, said: string[] = []) => man({ said }, { clubs: [`${from} Lumen`] });
      expect(proves(mate, own(['He played beside Quill.']), his('2011-2013'))).toBe(true);
      expect(proves(mate, own(['He made way for Quill.']), his('2012-2013'))).toBe(false);
      expect(proves(mate, own([]), his('2011-2013'))).toBe(false);
      expect(proves(mate, own([]), his('2011-2013', ['Ivo Lumen passed to him.']))).toBe(true);
    });

    it('a team he was away from on loan in those years proves nothing, the club he was lent to does', () => {
      const own = man({ said: ['He played beside Quill.', 'Vesper liked him.'] }, { clubs: ['2010-2013 Lumen', '2011-2012 Tarn (loan)'] });
      expect(proves(mate, own, man({}, { clubs: ['2011-2012 Lumen'] }))).toBe(false);
      expect(proves(mate, own, man({}, { clubs: ['2011-2013 Lumen'] }))).toBe(true);
      expect(proves(mate, own, man({}, { clubs: ['2011-2012 Tarn'] }))).toBe(true);
      expect(proves(boss, own, man({}, { managed: ['2011-2012 Lumen'] }))).toBe(false);
      expect(proves(boss, own, man({}, { managed: ['2011-2012 Tarn'] }))).toBe(true);
    });

    it('two loans one after the other are a time away too; a loan from a club takes nothing from the national team', () => {
      const own = man({ said: ['He played beside Quill.', 'Vesper liked him.'] }, { clubs: ['2010-2014 Lumen', '2011-2012 Tarn (loan)', '2012-2013 Quarn (loan)'], 'national teams': ['2008-2014 Vesperia'] });
      expect(proves(mate, own, man({}, { clubs: ['2011-2013 Lumen'] }))).toBe(false);
      expect(proves(mate, own, man({}, { clubs: ['2011-2014 Lumen'] }))).toBe(true);
      expect(proves(boss, own, man({}, { managed: ['2011-2012 Vesperia'] }))).toBe(true);
    });

    it('a season written with a slash or spaces is one season', () => {
      const twice = clue('wildcard', '2+ Champions League titles', 'wildcard:champions-league-2plus');
      const seasons = ['1997–98', '1998–99'].map((season) => `Lumen | ${season} | First League | League 30 | Europe 9 | Total 39`);
      for (const season of ['1998/1999', '1998/99', '1998 – 1999', '1998—1999']) expect(proves(twice, man({ seasons, honours: `Champions League: ${season}` }))).toBe(false);
      expect(proves(twice, man({ seasons, honours: 'Champions League: 1997/98, 1998/99' }))).toBe(true);
    });

    it('a treble needs all three titles in one season', () => {
      const treble = clue('wildcard', 'Treble winner', 'wildcard:treble-winner');
      const all = (season: string) => `Lumen | ${season} | Serie A | League 30 | National cup 4 | Europe 9 | Total 43`;
      const own = (honours: string) => man({ seasons: [all('1988–89'), all('1989–90')], honours });
      expect(proves(treble, own('Serie A: 1988–89\nCoppa Italia: 1988–89\nEuropean Cup: 1988–89'))).toBe(true);
      expect(proves(treble, own('Serie A: 1988–89\nCoppa Italia: 1989–90\nEuropean Cup: 1988–89'))).toBe(false);
      expect(proves(treble, own('Serie A: 1988–89\nCopa del Rey: 1988–89\nEuropean Cup: 1988–89'))).toBe(false);
      expect(proves(treble, own('European Cup: 1988–89'))).toBe(false);
    });

    it('years written backwards are no season', () => {
      for (const season of ['2010–08', '2010–2008', '2010–13']) expect(proves(cup, man({ seasons: [`Lumen | ${season} | First League | National cup 3 | Total 3`], honours: 'Lumen Cup 2010' }))).toBe(false);
      expect(proves(cup, man({ seasons: ['Lumen | 1999–2000 | First League | National cup 3 | Total 3'], honours: 'Lumen Cup: 1999–00' }))).toBe(true);
      expect(proves(cup, man({ seasons: cupSeasons, honours: 'Lumen Cup: 2010–08' }))).toBe(false);
    });

    it.each<[string, string, string, boolean]>([
      ['a whole season', '2010–11', 'Lumen F.C. | 1 July 2010 | 30 May 2011', true],
      ['he came in October', '2010–11', 'Lumen | 4 October 2010 | 30 May 2012', false],
      ['he left in March', '2010–11', 'Lumen | 1 July 2010 | 3 March 2011', false],
      ['a season inside one year', '2010', 'Lumen | 2 January 2010 | 1 December 2010', true],
      ['another club', '2010–11', 'Vesper | 1 July 2010 | 30 May 2011', false],
      ['dates that cannot be read', '2010–11', 'Lumen | July 2010 | May 2011', false],
      ['there today, the season being played', `${year}`, `Lumen | 1 July ${year - 1} | Present`, true],
    ])('manager: %s', (_case, season, record, proven) => {
      expect(proves(boss, table(`Lumen | ${season} | First League | League 3`), man({ record: [record] }))).toBe(proven);
    });

    it('manager: a sentence about him counts beside a team they shared, a national one too', () => {
      const own = man({ said: ['Vesper called him up.'] }, { 'national teams': ['2008-2014 Lumenia [20 caps]'] });
      expect(proves(boss, own, man({}, { managed: ['2010-2012 Lumenia'] }))).toBe(true);
      expect(proves(boss, own, man({}, { managed: ['2015-2016 Lumenia'] }))).toBe(false);
      expect(proves(boss, own, man({}, { managed: ['2010-2012 Vesperia'] }))).toBe(false);
    });

    const cupSeasons = ['Lumen | 2010–11 | First League | League 30 | National cup 3 | Total 33', 'Lumen | 2012–13 | First League | League 30 | Total 30'];
    it.each(['Lumen Cup: 2010–11; runner-up: 2011–12', '*UEFA Lumen Cup (2): 2008–09, 2010–11', 'Vesper FC\n* Lumen Cup winner: 2011', 'Lumen Cup 2010'])('a title: %s', (honours) => {
      expect(proves(cup, man({ seasons: cupSeasons, honours }))).toBe(true);
      expect(proves(cup, man({ seasons, honours }))).toBe(false);
      expect(proves(cup, man({ honours }))).toBe(false);
    });
    it.each(['Quill Shield: 2010–11', 'Lumen Cup', 'Lumen Cup: 2012–13', 'Lumen Cup: 2009–10', 'Lumen Cup: 2008; runner-up: 2010–11', 'Lumen Cup runner-up: 2010–11', 'Lumen Cup Player of the Month: May 2010', "Lumen Cup Winners' Cup: 2010–11",
      'Lumen Cup Squad of the Season: 2010–11', 'Vesperian Lumen Cup: 2010–11', 'Lumen Cup 2: 2010–11', 'Quill Shield: 2010\nLumen Cup runner-up: 2011'])('no such title: %s', (honours) => {
      expect(proves(cup, man({ seasons: cupSeasons, honours }))).toBe(false);
    });

    it('a title: games in its own competition, and as many titles or countries as the clue asks', () => {
      const own = (honours: string, ...lines: string[]) => man({ seasons: lines, honours });
      const [first, second] = ['Lumen | 1988–89 | Serie A | League 30 | Europe 9 | Total 39', 'Lumen | 1989–90 | Serie A | League 30 | Europe 9 | Total 39'];
      const european = clue('trophy_award', 'UEFA Champions League winner');
      // Under the name it had then.
      expect(proves(european, own('European Cup: 1988–89', first))).toBe(true);
      expect(proves(european, own('European Cup: 1988–89', 'Lumen | 1988–89 | Serie A | League 30 | Total 30'))).toBe(false);
      expect(proves(clue('trophy_award', 'Serie A winner'), own('Serie A: 1988–89', first))).toBe(true);
      expect(proves(clue('trophy_award', 'Bundesliga winner'), own('2. Bundesliga: 1988–89', first))).toBe(false);
      const twice = clue('wildcard', '2+ Champions League titles', 'wildcard:champions-league-2plus');
      expect(proves(twice, own('European Cup: 1988–89, 1989–90', first, second))).toBe(true);
      expect(proves(twice, own('European Cup: 1988–89, 1989–90', first))).toBe(false);
      const abroad = clue('wildcard', 'League champion in multiple countries', 'wildcard:titles-multiple-countries');
      const dutch = 'Vesper | 1989–90 | Eredivisie | League 30 | Total 30';
      expect(proves(abroad, own('Serie A: 1988–89\nVesper\nEredivisie: 1989–90', first, dutch))).toBe(true);
      expect(proves(abroad, own('Serie A: 1988–89\nVesper\nEredivisie: 1989–90', first, second))).toBe(false);
      // One country under two names.
      expect(proves(abroad, own('Scottish Premier League: 1988–89\nScottish Premiership: 1989–90', first.replace('Serie A', 'Scottish Premier League'), second.replace('Serie A', 'Scottish Premiership')))).toBe(false);
      // A league of the same name elsewhere.
      expect(proves(clue('trophy_award', 'La Liga winner'), own('Primera División: 1988–89', first.replace('Serie A', 'Vesperian Primera División')))).toBe(false);
      expect(proves(clue('trophy_award', 'La Liga winner'), own('Primera División: 1988–89', first.replace('Serie A', 'La Liga')))).toBe(true);
      expect(proves(abroad, own('Serie A: 1988–89, 1989–90\nQuill Shield: 1989', first, second))).toBe(false);
      expect(proves(cup, man(null))).toBe(false);
    });

    it('a count of leagues needs their names in the table', () => {
      const three = clue('wildcard', 'Played in 3+ major leagues', 'wildcard:major-leagues-3');
      const two = ['A | 2010–11 | Serie A | League 3', 'B | 2011–12 | Premier League | League 3', 'C | 2012–13 | Bundesliga'];
      expect(proves(three, table(...two))).toBe(false);
      expect(proves(three, table(...two, 'C | 2013–14 | Bundesliga | League 1'))).toBe(true);
      expect(proves(club, man({}))).toBe(true);
    });

    it('a long stay in a country leaves a no on its nationality open: he may have taken the passport', () => {
      const stay = (from: number, seasons: number, league = 'La Liga') => ({ player: table(...Array.from({ length: seasons }, (_, i) => `Lumen | ${from + i}–${String(from + i + 1).slice(2)} | ${league} | League 9`)), clues: [null, null] as [null, null] });
      const spain = clue('country', 'Spain', 'country:es');
      expect(mayHoldPassport(spain, stay(2010, 5))).toBe(true);
      expect(mayHoldPassport(spain, stay(2010, 4))).toBe(false);
      expect(mayHoldPassport(spain, stay(2010, 9, 'Ligue 1'))).toBe(false);
      expect(mayHoldPassport(clue('country', 'Lumenia', 'country:xx'), stay(2010, 9))).toBe(false);
      expect(mayHoldPassport(spain, pages(null))).toBe(false);
    });

    it('what the pages do not back stays open, unless the years prove it; a no always counts', () => {
      const evidence = pages({ honours: 'Lumen Cup' });
      expect(provableVerdicts(['yes', 'yes'], [cup, club], evidence, (i) => i === 1)).toEqual(['unsure', 'yes']);
      expect(provableVerdicts(['yes', 'no'], [cup, cup], evidence, () => true)).toEqual(['yes', 'no']);
      const regular = page({ clubs: ['2010-2015 Lumen [120 league games]'] });
      expect(provableVerdicts(['yes', 'yes'], [mate, mate], { player: regular, clues: [regular, regular] }, () => false)).toEqual(['yes', 'yes']);
    });
  });
});
