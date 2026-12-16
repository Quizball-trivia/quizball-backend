/** Grid and Squad Spin share these criterion families and display strings. */
const clubNames = new Map(Object.entries({
  '1. FC Köln': 'Colonia', 'AC Milan': 'Milan', 'AEK Athens': 'AEK Atene', 'AFC Ajax': 'Ajax',
  'Atlético de Madrid': 'Atlético Madrid', Basel: 'Basilea', 'Club Brugge': 'Club Bruges',
  Copenhagen: 'Copenaghen', 'CSKA Moscow': 'CSKA Mosca', 'Dynamo Kyiv': 'Dinamo Kiev',
  'Dynamo Moscow': 'Dinamo Mosca', 'Eintracht Frankfurt': 'Eintracht Francoforte',
  'FC Augsburg': 'Augusta', 'FC Barcelona': 'Barcellona', 'FC Basel': 'Basilea',
  'FC Bayern Munich': 'Bayern Monaco', 'FC Copenhagen': 'Copenaghen', 'FC Luzern': 'Lucerna',
  'FC Zürich': 'Zurigo', 'Hamburger SV': 'Amburgo', 'Hertha BSC': 'Hertha Berlino',
  'Inter Milan': 'Inter', 'Legia Warsaw': 'Legia Varsavia', 'Lokomotiv Moscow': 'Lokomotiv Mosca',
  'OGC Nice': 'Nizza', 'Olympique de Marseille': 'Olympique Marsiglia', 'Olympique Lyon': 'Lione',
  'Olympique Lyonnais': 'Lione', 'RB Leipzig': 'Lipsia', 'RC Strasbourg Alsace': 'Strasburgo',
  'Real Betis': 'Betis Siviglia', 'Real Zaragoza': 'Real Saragozza', 'Red Star Belgrade': 'Stella Rossa',
  'Royal Antwerp': 'Anversa', 'São Paulo': 'San Paolo', 'São Paulo FC': 'San Paolo',
  'SC Freiburg': 'Friburgo', 'Sevilla FC': 'Siviglia', 'Slavia Prague': 'Slavia Praga',
  'Spartak Moscow': 'Spartak Mosca', 'Standard Liège': 'Standard Liegi', Strasbourg: 'Strasburgo',
  'Torpedo Moscow': 'Torpedo Mosca', Toulouse: 'Tolosa', 'Union Berlin': 'Union Berlino',
  'VfB Stuttgart': 'Stoccarda', 'Werder Bremen': 'Werder Brema', 'Zenit Saint Petersburg': 'Zenit San Pietroburgo',
}));
const countryNames = new Map(Object.entries({
  Algeria: 'Algeria', Argentina: 'Argentina', Austria: 'Austria', Belgium: 'Belgio', Brazil: 'Brasile',
  Cameroon: 'Camerun', Chile: 'Cile', Colombia: 'Colombia', "Cote d'Ivoire": 'Costa d’Avorio',
  'Côte d’Ivoire': 'Costa d’Avorio', Croatia: 'Croazia', Denmark: 'Danimarca', England: 'Inghilterra',
  France: 'Francia', Georgia: 'Georgia', Germany: 'Germania', Ghana: 'Ghana', Greece: 'Grecia',
  Ireland: 'Irlanda', Italy: 'Italia', Japan: 'Giappone', Mali: 'Mali', Mexico: 'Messico', Morocco: 'Marocco',
  Netherlands: 'Paesi Bassi', Nigeria: 'Nigeria', Norway: 'Norvegia', Poland: 'Polonia', Portugal: 'Portogallo',
  Russia: 'Russia', Scotland: 'Scozia', Senegal: 'Senegal', Serbia: 'Serbia', Spain: 'Spagna', Sweden: 'Svezia',
  Switzerland: 'Svizzera', Turkey: 'Turchia', Türkiye: 'Turchia', Ukraine: 'Ucraina', 'United States': 'Stati Uniti',
  Uruguay: 'Uruguay', Wales: 'Galles',
}));
const wildcards = new Map(Object.entries({
  '100+ international caps': '100+ presenze in nazionale', '2+ Champions League titles': '2+ Champions League vinte',
  Defender: 'Difensore', Forward: 'Attaccante', Goalkeeper: 'Portiere', Midfielder: 'Centrocampista',
  'League champion in multiple countries': 'Campione nazionale in più Paesi',
  'Played for both sides of a derby': 'Ha giocato per entrambe le squadre di un derby',
  'Played in 3+ major leagues': 'Ha giocato in 3+ campionati principali', 'Treble winner': 'Ha vinto il triplete',
}));
const leagues = new Set(['Bundesliga', 'Eredivisie', 'La Liga', 'Ligue 1', 'Premier League',
  'Primeira Liga', 'Serie A', 'Süper Lig']);
const trophies = new Map(Object.entries({
  Bundesliga: 'della Bundesliga', 'Copa del Rey': 'della Copa del Rey', 'Coppa Italia': 'della Coppa Italia',
  'DFB-Pokal': 'della Coppa di Germania', 'FA Cup': 'della FA Cup', 'KNVB Cup': 'della Coppa dei Paesi Bassi',
  'La Liga': 'della Liga', 'Ligue 1': 'della Ligue 1', 'Premier League': 'della Premier League',
  'Serie A': 'della Serie A', 'UEFA Champions League': 'della Champions League', 'UEFA Europa League': 'dell’Europa League',
}));

export function criterionLabelIt(family: string, en: string): string {
  if (family === 'manager') return en;
  if (family === 'club') return clubNames.get(en) ?? en;
  if (family === 'country' && countryNames.has(en)) return countryNames.get(en)!;
  if (family === 'league' && en === 'Scottish Premiership') return 'Premiership scozzese';
  if (family === 'league' && leagues.has(en)) return en;
  if (family === 'league' && en === 'Belgian Pro League') return 'Pro League belga';
  if (family === 'teammate') {
    if (/^Club teammate of .+$/.test(en)) return en.replace(/^Club teammate of /, 'Compagno di club di ');
    if (/^Played with .+$/.test(en)) return en.replace(/^Played with /, 'Ha giocato con ');
  }
  if (family === 'trophy_award' && en.endsWith(' winner')) {
    const trophy = trophies.get(en.slice(0, -7));
    if (trophy) return `Vincitore ${trophy}`;
  }
  if (family === 'wildcard') {
    if (wildcards.has(en)) return wildcards.get(en)!;
    if (/^Born in the \d{3}0s$/.test(en)) return `Nato negli anni ${en.slice(-5, -1)}`;
  }
  throw new Error(`Unmapped Italian criterion: ${family} / ${en}`);
}
