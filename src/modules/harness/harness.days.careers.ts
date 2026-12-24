import { sheetIsHis } from '../football-grid/football-grid-sheets.js';
import type { sql } from '../../db/index.js';
import { foldText, pacer, standing, type Clue, type Footballer, type Text12 } from './harness.days.facts.js';

// A footballer's career page (football_grid_sheets) read for the daily makers. A claim that is false on purpose
// ("never played for ...") needs two separate proofs: a career that rules the clue out (football_grid_ruled_out), and
// a page that does not mention it either. The page also has to agree with what the answer set lists.

type Db = typeof sql;

/** A stay at a club. `loan`: he belonged to another club meanwhile. */
export interface Spell { name: string; games: number; now: boolean; from: number; to: number; loan: boolean }
export interface Career {
  spells: Spell[];
  /** His date of birth, the same on his page and in his record. */
  born: string | null;
  /** The national teams on his page, with his caps and his years. */
  nations: Array<{ name: string; caps: number; from: number; to: number }>;
  honours: string[];
  /** The clues his career rules out, and every clue that was asked: one asked and not ruled out is not a "no". */
  never: ReadonlySet<string>;
  asked: ReadonlySet<string>;
  portrait: boolean;
  name: Text12 | null;
}

const GENERIC = new Set('fc ac sc cf afc cp as ss ssc sl rc rcd ca ogc losc calcio 1913 1899 1909 1910 bc vfb vfl 1 04 05 98 96 tsg tsv de la the club sk jk sv bsc fk nk if bk sbv krc kaa rsc rs us uc cd ud sd cfc kv jsc f c s a football futbol association le los no'.split(' '));
/** A club's name without the words every second club has: "AS Roma" and "Roma" are the same. */
export function clubCore(name: string): string {
  const words = foldText(name.replace(/\((association )?football\)/i, '')).split(' ');
  const own = words.filter((w) => !GENERIC.has(w));
  return (own.length > 0 ? own : words).join(' ');
}
const holds = (text: string, phrase: string): boolean => ` ${text} `.includes(` ${phrase} `);

/** Pure: the club spells of a sheet: "2018-2019 Torino (the club Torino FC) (loan) [30 league games]". */
export function spellsOf(sheet: Record<string, unknown>): Spell[] {
  const lines = Array.isArray(sheet.clubs) ? sheet.clubs.filter((c): c is string => typeof c === 'string') : [];
  return lines.flatMap((line) => {
    const found = /^(\d{4})(?:-(\d{4}|now))? (.+?) \[(\d+)? ?/.exec(line);
    if (!found) return [];
    const [, from, to, name, games] = found;
    const title = /\(the club (.+?)\)(?: \(loan\))?$/.exec(name!)?.[1];
    const shown = name!.replace(/ \(the club .*$/, '').replace(/ \(loan\)$/, '');
    return [{ name: [shown, title].filter(Boolean).map((n) => clubCore(n!)).join(' | '), games: Number(games ?? 0), now: to === 'now', from: Number(from), to: Number(to === 'now' ? 9999 : to ?? from), loan: name!.endsWith('(loan)') }];
  });
}

/** Pure: the national teams of a sheet: "2006-2018 Japan [114 caps]". */
export function nationsOf(sheet: Record<string, unknown>): Career['nations'] {
  const lines = Array.isArray(sheet['national teams']) ? sheet['national teams'].filter((c): c is string => typeof c === 'string') : [];
  return lines.flatMap((line) => {
    const found = /^(\d{4})(?:-(\d{4}|now))? (.+?) \[(\d+)? ?/.exec(line);
    return found ? [{ name: found[3]!, caps: Number(found[4] ?? 0), from: Number(found[1]), to: Number(found[2] === 'now' ? 9999 : found[2] ?? found[1]) }] : [];
  });
}

/** Names the pages use for clubs the answer set names otherwise. */
const ALSO: Record<string, string[]> = {
  'psv eindhoven': ['psv'], 'real betis': ['betis'], 'real zaragoza': ['zaragoza'], 'olympique lyon': ['lyon'], 'olympique lyonnais': ['lyon'], 'rapid vienna': ['rapid wien'],
  'atletico paranaense': ['athletico paranaense'], 'nac breda': ['nac'], grasshoppers: ['grasshopper'], 'inter milan': ['internazionale'], 'red star belgrade': ['crvena zvezda'],
};
export const clubNames = (names: readonly string[]): string[] => [...new Set(names.map(clubCore).flatMap((n) => [n, ...(ALSO[n] ?? [])]))];
/** Pure: whether a career mentions a club; `played`: with at least one league game there. */
export const mentions = (career: Pick<Career, 'spells'>, names: readonly string[], played = false): boolean =>
  career.spells.some((s) => (!played || s.games > 0) && s.name.split(' | ').some((n) => names.some((x) => holds(n, x))));

/** Pure: whether a career rules out a club or trophy, under every name the answer set has for it. */
export const rulesOut = (career: Pick<Career, 'never' | 'asked'>, refs: readonly string[]): boolean =>
  refs.some((r) => career.never.has(r)) && refs.every((r) => career.never.has(r) || !career.asked.has(r));

/** Pure: whether a career is over: no club now, and the last one left before last year. Nothing about it changes any more. */
export const careerOver = (career: Pick<Career, 'spells'>, day: string): boolean =>
  career.spells.length > 0 && career.spells.every((s) => !s.now && s.to < Number(day.slice(0, 4)) - 1);

/** Pure: a star's fame on a career that cannot have earned it (no club of note, next to no caps) belongs to a namesake: these leave. */
export function withoutNamesakes(careerOf: Map<string, Career>, people: readonly Footballer[], clubs: readonly Clue[]): Map<string, Career> {
  const fame = new Map(people.map((p) => [p.id, p.fame]));
  for (const p of people) {
    const career = careerOf.get(p.id);
    if (!career || p.fame < 60 || career.nations.reduce((sum, n) => sum + n.caps, 0) >= 10) continue;
    if (!clubs.some((c) => c.family === 'club' && c.players.has(p.id) && standing(c.players, fame) >= 45)) careerOf.delete(p.id);
  }
  return careerOf;
}

/** Pure: the seasons, by the year they began, that he surely spent at the club of this stay: none that a loan elsewhere touches. */
export function seasonsAt(stay: Spell, all: readonly Spell[]): number[] {
  const out: number[] = [];
  for (let year = stay.from; year < Math.min(stay.to, stay.from + 40); year += 1) {
    if (!all.some((l) => l !== stay && l.loan && (l.from === l.to ? year === l.from || year === l.from - 1 : l.from <= year && year < l.to))) out.push(year);
  }
  return out;
}

/** Pure: whether his page has him at the club when it won this trophy. A page also lists what a club won after he had left or gone on loan. */
export function wonThere(career: Pick<Career, 'spells' | 'honours'>, page: RegExp, country: string | null): boolean {
  return career.honours.some((line) => {
    const [team, won] = [line.slice(0, line.indexOf(': ')), line.slice(line.indexOf(': ') + 2)];
    if (!page.test(won) || /^2\. /.test(won)) return false;
    const names = clubNames([team]);
    // The league of another country can have the same name.
    if (country !== null && countryOfName(clubCore(team)) !== country) return false;
    return [...won.matchAll(/(\d{4})[–-]\d{2,4}/g)].map((m) => Number(m[1]) + 1).some((end) => career.spells.some((s) => s.from <= end && s.to >= end && mentions({ spells: [s] }, names)
      // He left in the year it ended: in winter or in summer, the page does not say. Without a next club he stayed to the end.
      && (s.to > end || !career.spells.some((o) => o !== s && o.from === end))
      && !career.spells.some((l) => l !== s && l.loan && l.from <= end && l.to >= end)));
  });
}

/** Months and days when footballers change clubs, with room for a page that is a few days old. */
export const TRANSFERS = [['01-01', '02-10'], ['06-10', '09-15']] as const;
/** Where the winter window stays open longer. */
export const LATE_TRANSFERS = [['02-10', '05-05']] as const;
const LATE_COUNTRIES = new Set(['br', 'us', 'ar', 'mx', 'jp', 'ru', 'ua', 'sa', '-']);
/** When the trophies of a season are decided: the Spanish cup final and early champions come first. */
export const FINALS = [['03-20', '06-15']] as const;
/** Pure: whether one of these times of the year falls between the day a claim is made and the day it is played: "never" may stop being true in it. */
export function mayChange(made: string, day: string, times: ReadonlyArray<readonly [string, string]>): boolean {
  for (let year = Number(made.slice(0, 4)); year <= Number(day.slice(0, 4)); year += 1) {
    if (times.some(([from, to]) => `${year}-${from}` <= day && `${year}-${to}` >= made)) return true;
  }
  return false;
}

/** Pure: whether he may join a club (of this country, when it is given) between the day a claim is made and the day it is played. */
export function mayMove(career: Pick<Career, 'spells'>, made: string, day: string, country?: string | null): boolean {
  if (careerOver(career, made)) return false;
  // Without a club he can sign on any day.
  if (mayChange(made, day, TRANSFERS) || !career.spells.some((s) => s.now)) return true;
  return country !== undefined && (country === null || LATE_COUNTRIES.has(country)) && mayChange(made, day, LATE_TRANSFERS);
}

/** The country whose league each club of the answer set plays in, by flag code. A club with a namesake elsewhere is left out. */
const CLUBS_OF: Record<string, string> = {
  'gb-eng': 'arsenal aston-villa blackburn-rovers bolton-wanderers bournemouth afc-bournemouth brentford brighton-hove-albion chelsea crystal-palace derby-county everton fulham hull-city leeds-united leicester-city liverpool manchester-city manchester-united middlesbrough newcastle-united norwich-city nottingham-forest portsmouth queens-park-rangers reading sheffield-united southampton stoke-city sunderland swansea-city tottenham-hotspur watford west-bromwich-albion west-ham-united wolverhampton-wanderers',
  'gb-sct': 'celtic dundee rangers',
  es: 'atletico-de-madrid ca-osasuna celta-de-vigo deportivo-la-coruna espanyol fc-barcelona getafe gimnastic levante malaga rayo-vallecano real-betis real-madrid-cf real-sociedad real-zaragoza sevilla-atletico sevilla-fc sporting-gijon valencia-cf villarreal villarreal-cf',
  it: 'ac-milan acf-fiorentina as-roma atalanta atalanta-bc bologna cagliari cremonese empoli frosinone genoa genoa-cfc hellas-verona inter-milan juventus lazio monza palermo-fc parma parma-calcio-1913 sampdoria ssc-napoli torino torino-fc udinese',
  de: '1-fc-heidenheim 1-fc-koln 1899-hoffenheim bayer-04-leverkusen borussia-dortmund borussia-monchengladbach eintracht-frankfurt fc-augsburg fc-bayern-munich fc-schalke-04 hamburger-sv hertha-bsc kaiserslautern karlsruher-sc msv-duisburg rb-leipzig sc-freiburg schalke-04 union-berlin vfb-stuttgart vfl-bochum vfl-wolfsburg werder-bremen wolfsburg',
  fr: 'as-monaco as-saint-etienne bordeaux dijon losc-lille metz montpellier-hsc nantes ogc-nice olympique-de-marseille olympique-lyon olympique-lyonnais paris-saint-germain rc-lens rc-strasbourg-alsace sochaux stade-de-reims stade-rennais stade-rennais-fc strasbourg toulouse valenciennes',
  pt: 'benfica sl-benfica braga sc-braga estoril fc-famalicao fc-porto gil-vicente sporting-cp',
  nl: 'afc-ajax az az-alkmaar fc-groningen fc-twente feyenoord groningen heerenveen heracles-almelo nac-breda nec-nijmegen psv-eindhoven sparta-rotterdam vitesse willem-ii',
  be: 'club-brugge gent royal-antwerp standard-liege',
  tr: 'adana-demirspor basaksehir istanbul-basaksehir besiktas bursaspor fenerbahce galatasaray genclerbirligi hatayspor kartalspor kayserispor kocaelispor konyaspor trabzonspor',
  gr: 'aek-athens olympiacos',
  ru: 'alania-vladikavkaz anzhi-makhachkala cska-moscow dynamo-moscow fc-krasnodar lokomotiv-moscow rostov rubin-kazan ska-khabarovsk spartak-moscow spartak-nalchik torpedo-moscow ural-yekaterinburg zenit-saint-petersburg',
  ua: 'chornomorets-odesa dnipro dnipro-dnipropetrovsk dynamo-kyiv karpaty-lviv metalurh-donetsk shakhtar-donetsk',
  br: 'atletico-mineiro atletico-paranaense botafogo corinthians coritiba cruzeiro flamengo fluminense goias gremio internacional palmeiras santos sao-paulo sao-paulo-fc vasco-da-gama',
  ar: 'argentinos-juniors banfield boca-juniors defensa-y-justicia estudiantes huracan racing-club river-plate san-lorenzo velez-sarsfield',
  us: 'atlanta-united columbus-crew inter-miami new-york-red-bulls philadelphia-union san-jose-earthquakes seattle-sounders',
  mx: 'club-america cruz-azul monterrey',
  ch: 'basel fc-basel fc-luzern fc-zurich grasshoppers',
  at: 'rapid-vienna sturm-graz wolfsberger-ac',
  dk: 'agf-aarhus copenhagen esbjerg-fb fc-copenhagen randers-fc',
  rs: 'partizan red-star-belgrade',
  pl: 'cracovia lech-poznan legia-warsaw pogon-szczecin',
  sa: 'al-nassr',
  jp: 'kashima-antlers',
};
const LEAGUE_OF: Record<string, string> = {
  'league:premier-league': 'gb-eng', 'league:la-liga': 'es', 'league:serie-a': 'it', 'league:bundesliga': 'de', 'league:ligue-1': 'fr', 'league:primeira-liga': 'pt',
  'league:super-lig': 'tr', 'league:belgian-pro-league': 'be', 'league:eredivisie': 'nl', 'league:scottish-premiership': 'gb-sct',
};
export const LEAGUES: ReadonlyMap<string, string> = new Map(Object.entries(LEAGUE_OF));
export const refName = (ref: string): string => ref.replace(/^club[:-](wl-)?/, '');
const COUNTRY_OF_CLUB = new Map(Object.entries(CLUBS_OF).flatMap(([code, clubs]) => clubs.split(' ').map((c) => [c, code] as const)));
/** The country a club or league clue stands for, or null when we cannot say. */
export const countryOf = (ref: string): string | null => LEAGUE_OF[ref] ?? COUNTRY_OF_CLUB.get(refName(ref)) ?? null;

/** Other clubs the career pages name, as clubCore writes them: in the ten countries above with a league clue, or elsewhere (`-`). */
const OTHERS: Record<string, string> = {
  'gb-eng': 'burnley, wigan athletic, coventry city, birmingham city, charlton athletic, sheffield wednesday, ipswich town, stockport county, bristol city, bristol rovers, preston north end, luton town, chesterfield, northampton town, salford city, barnsley, milton keynes dons, maidstone united, millwall, leyton orient, forest green rovers, rochdale, hereford united, tranmere rovers, barnet, cardiff city, oldham athletic, huddersfield town, rotherham united, peterborough united, blackpool, bradford city, doncaster rovers, plymouth argyle, exeter city, swindon town, wycombe wanderers, oxford united, cambridge united, colchester united, southend united, crewe alexandra, port vale, walsall, shrewsbury town, scunthorpe united, grimsby town, notts county, mansfield town, lincoln city, gillingham, wimbledon, burton albion, fleetwood town, accrington stanley, carlisle united, hartlepool united, darlington, macclesfield town, torquay united, yeovil town, newport county, wrexham, kettering town, tamworth, chippenham town, yate town, hednesford town',
  'gb-sct': 'heart of midlothian, hibernian, aberdeen, st mirren, dundee united, motherwell, kilmarnock, st johnstone, ross county, livingston, hamilton academical, falkirk, partick thistle, inverness caledonian thistle, dunfermline athletic, cowdenbeath',
  es: 'girona, granada, mallorca, leganes, las palmas, elche, alaves, valladolid, real valladolid, almeria, oviedo, real oviedo, eibar, athletic bilbao, mirandes, albacete, tenerife, cadiz, salamanca, huesca, logrones, badalona, basconia, cordoba, racing santander, recreativo huelva, numancia, xerez, hercules, murcia, real murcia, ponferradina, castellon, alcorcon, lugo, burgos, compostela, merida, real union, eldense, andorra',
  it: 'como, como 1907, sassuolo, salernitana 1919, salernitana, delfino pescara 1936, pescara, lecce, pisa, bari, chievoverona, chievo, brescia, venezia, padova, perugia, reggina, crotone, spezia, ascoli 1898, ascoli, modena, modena 2018, cuneo 1905, albinoleffe, varese 1910, varese, matera, esperia viareggio, pergocrema 1932, ars et labor ferrara, spal, sambonifacese, benevento, cesena, livorno, siena, catania, messina, ternana, vicenza, triestina, treviso, piacenza, novara, avellino, cittadella, carpi, virtus entella, juve stabia, foggia, ancona, pistoiese, cosenza, catanzaro, sudtirol',
  de: 'mainz, fsv mainz, hannover, st pauli, fortuna dusseldorf, 1860 munich, nurnberg, greuther furth, ingolstadt, alemannia aachen, uerdingen, kfc uerdingen, fsv frankfurt, kickers offenbach, elversberg, darmstadt, paderborn, arminia bielefeld, holstein kiel, dynamo dresden, hansa rostock, energie cottbus, eintracht braunschweig, magdeburg, jahn regensburg, sandhausen, wehen wiesbaden, saarbrucken, wuppertaler, unterhaching, erzgebirge aue, rot weiss essen, osnabruck, preussen munster, carl zeiss jena, heidenheim, hoffenheim, augsburg, lubeck',
  fr: 'monaco, lorient, nimes, havre, bastia, amiens, troyes, es troyes, guingamp, en avant guingamp, mans, angers, angers sco, auxerre, cannes, grenoble, nancy, nancy lorraine, pau, tours, creteil, creteil lusitanos, evian, evian thonon gaillard, ajaccio, paris, caen, brest, clermont, clermont foot, niort, laval, chateauroux, gueugnon, sedan, martigues, istres, red star, quevilly rouen, rodez, dunkerque, orleans, boulogne',
  pt: 'rio ave, boavista, vitoria guimaraes, moreirense, academica coimbra, academica, maritimo, u d leiria, uniao leiria, aves, alverca, farense, tondela, pacos ferreira, belenenses, vitoria setubal, portimonense, santa clara, arouca, chaves, nacional madeira, feirense, beira mar, leixoes, casa pia, olhanense, naval, varzim, penafiel, estrela amadora, vizela, uniao madeira',
  nl: 'utrecht, rkc waalwijk, waalwijk, pec zwolle, zwolle, excelsior, graafschap, ado den haag, den haag, agovv apeldoorn, vvv venlo, dordrecht, volendam, cambuur, roda, noordwijk, almere city, go ahead eagles, fortuna sittard, telstar, emmen, helmond sport, den bosch, twente',
  be: 'genk, k r genk, anderlecht, r anderlecht, union sg, union saint gilloise, beerschot, beveren, k beveren, k k beveren, ksk beveren, r seraing 1922, seraing, mechelen, sint truidense vv, sint truiden, kortrijk, k v kortrijk, zulte waregem, rwdm brussels, eupen, mouscron, royal excel mouscron, westerlo, charleroi, lokeren, cercle brugge, lommel, oostende, germinal beerschot, leuven, oud heverlee leuven, lierse, mons, tubize',
  tr: 'antalyaspor, fatih karagumruk, fatih karagumruk k, karagumruk, kasimpasa, kasimpasa k, kasimpasa spor kulubu, corum, corum k, sivasspor, eyupspor, ankaragucu, mke ankaragucu, altinordu, altinordu k, izmirspor, eskisehirspor, gaziantepspor, gaziantep, alanyaspor, denizlispor, rizespor, caykur rizespor, goztepe, samsunspor, manisaspor, kardemir karabukspor, mersin idmanyurdu, ankaraspor, osmanlispor, akhisarspor, akhisar belediyespor, erzurumspor, giresunspor, umraniyespor, istanbulspor, elazigspor, malatyaspor, yeni malatyaspor, pendikspor, bodrum',
  '-': 'dinamo zagreb, gnk dinamo zagreb, hajduk split, hnk hajduk split, lokomotiva zagreb, inter zapresic, osijek, hrvatski dragovoljac, sibenik, rijeka, al hilal, al hilal sfc, al ahli, al ahli saudi, al ahli doha, al ittihad, al ittihad jeddah, al ettifaq, al shabab, al shabab riyadh, al raed, al fateh, al fayha, al ain, al wahda, al sadd, al rayyan, al duhail, al gharafa, al gharafa sports, al arabi, al arabi qatar, al wakrah, al jazira, al qadsiah, abha, neom, diriyah, sharjah, qatar, el jaish, shabab al ahli, al khor, al sailiya, vissel kobe, kawasaki frontale, nagoya grampus, kashiwa reysol, gamba osaka, cerezo osaka, sagan tosu, yokohama marinos, yokohama f marinos, urawa red diamonds, sanfrecce hiroshima, ventforet kofu, vegalta sendai, machida zelvia, j league u 22, tokyo, jubilo iwata, shimizu s pulse, seoul, jeonbuk hyundai motors, ulsan hyundai, ulsan, suwon samsung bluewings, beijing guoan, shanghai shenhua, shanghai port, shanghai sipg, shanghai greenland shenhua, hebei china fortune, tianjin tianhai, tianjin quanjian, tianjin teda, jiangsu suning, guangzhou evergrande taobao, guangzhou evergrande, guangzhou, dalian aerbin, dalian yifang, shenzhen, shenzhen peng city, qingdao huanghai, shandong luneng, shandong taishan, henan, wuhan zall, melbourne victory, western sydney wanderers, sydney, melbourne city, perth glory, central coast mariners, brisbane roar, adelaide united, newell old boys, talleres cordoba, ferro carril oeste, rosario central, deportivo moron, lanus, atletico lanus, tigre, atletico tigre, almagro, belgrano, godoy cruz, gimnasia esgrima, aldosivi, atletico aldosivi, platense, union santa fe, atletico tucuman, sport do recife, esporte clube juventude, esporte clube vitoria, esporte clube bahia, bahia, parana, londrina, iraty, figueirense, ponte preta, associacao atletica ponte preta, associacao portuguesa desportos, esporte clube santo andre, santo andre, chapecoense, ceara, fortaleza esporte clube, avai, criciuma, america mineiro, red bull bragantino, bragantino, cuiaba, gremio foot ball porto alegrense, tigres uanl, atlas, pachuca, leon, pumas unam, tijuana, puebla, toluca, santos laguna, guadalajara, necaxa, queretaro, atletico san luis, alianza lima, universitario, sporting cristal, cerro porteno, sportivo luqueno, danubio, defensor sporting, rentistas, boston river, penarol, once caldas, envigado, atletico huila, barranquilla, bogota, deportivo pereira, real cartagena, atletico nacional, millonarios, deportivo cali, america cali, colo colo, universidad chile, universidad catolica, cobresal, cobreandino, liga deportiva alajuelense, asec mimosas, al mokawloon, wydad, raja, fath union sport, al ahly, zamalek, cr belouizdad, kano pillars, enyimba, wadi degla, kaizer chiefs, maccabi tel aviv, maccabi haifa, hapoel tel aviv, beitar jerusalem, omonia, ael limassol, aris limassol, apollon limassol, apoel, anorthosis famagusta, pafos, krasava ypsonas, debrecen, ferencvaros, pyunik, rustavi, dinamo tbilisi, valmieras, kairat, astana, johor darul ta zim, goa, mumbai city, odisha, pune city, chennaiyin, atletico kolkata, toronto, montreal, montreal impact 2012 2020, vancouver whitecaps, tractor, esteghlal, persepolis, sirens, olimpija ljubljana, domzale, maribor, galaxy, orlando city, new york city, chicago fire, new england revolution, houston dynamo, real salt lake, charlotte, phoenix rising, austin, austin bold, metrostars, angeles, minnesota united, sporting kansas city, dallas, d united, dc united, portland timbers, colorado rapids, nashville, cincinnati, st louis city, san diego, new york cosmos, red bull salzburg, liefering, lask, admira wacker modling, sr donaufeld wien, austria wien, austria vienna, hartberg, vojvodina, ofk beograd, cukaricki, bsk borca, sion, st gallen, servette, winterthur, lugano, chiasso, lausanne sport, aarau, young boys, thun, neuchatel xamax, brondby, nordsjaelland, midtjylland, holbaek, odense, aalborg, silkeborg, vejle, viborg, horsens, aik, hammarby, malmo ff, malmo, hacken, djurgardens, djurgarden, brommapojkarna, trelleborg, helsingborgs, helsingborg, kalmar, elfsborg, norrkoping, halmstad, halmstads, goteborg, lyn, fredrikstad, aalesund, viking, rosenborg, molde, brann, valerenga, stabaek, bodo glimt, haugesund, stromsgodset, lillestrom, sparta prague, slavia prague, chmel blsany, bohemians 1905, sigma olomouc, slovacko, viktoria plzen, teplice, banik ostrava, trencin, zilina, msk zilina, zlate moravce, kosice, mfk kosice, samorin, slovan bratislava, gornik zabrze, gornik leczna, jagiellonia, lechia gdansk, wisla krakow, motor lublin, piast gliwice, zaglebie lubin, slask wroclaw, cfr cluj, rapid bucuresti, dinamo bucuresti, corvinul hunedoara, csm resita, steaua bucuresti, fcsb, universitatea craiova, ludogorets razgrad, levski sofia, cska sofia, metalist kharkiv, zorya luhansk, volyn lutsk, desna chernihiv, rukh lviv, tom tomsk, akron tolyatti, spartak chelyabinsk, yenisey krasnoyarsk, baltika kaliningrad, sochi, pfc sochi, krylia sovetov samara, amkar perm, terek grozny, akhmat grozny, saturn, ufa, orenburg, arsenal tula, panathinaikos, panionios, levadiakos, pas giannina, atromitos, ofi, apollon smyrnis, paok, aris, ergotelis, xanthi, iraklis, asteras tripolis, hk, fylkir',
};
const COUNTRY_OF_NAME = new Map<string, string>([
  ...Object.entries(OTHERS).flatMap(([code, names]) => names.split(', ').map((n) => [n, code] as const)),
  ...[...COUNTRY_OF_CLUB].flatMap(([club, code]) => clubNames([club.replaceAll('-', ' ')]).map((n) => [n, code] as const)),
]);
const NAMES_BY_WORD = new Map<string, string[]>();
for (const name of COUNTRY_OF_NAME.keys()) { const first = name.split(' ')[0]!; NAMES_BY_WORD.set(first, [...(NAMES_BY_WORD.get(first) ?? []), name]); }

/** Pure: the country a club on a career page plays in, or null when we do not know that club or its name fits two. */
export function countryOfName(name: string): string | null {
  const found = name.split(' | ').flatMap((n) => [...new Set(n.split(' '))].flatMap((w) => (NAMES_BY_WORD.get(w) ?? []).filter((x) => holds(n, x))));
  // "Queens Park Rangers" is not "Rangers": a name inside a longer one that fits does not count.
  const whole = found.filter((x) => !found.some((y) => y !== x && holds(y, x)));
  const countries = new Set(whole.map((x) => COUNTRY_OF_NAME.get(x)!));
  return countries.size === 1 ? [...countries][0]! : null;
}

/** Pure: the countries he played league football in, or null when a club of his is one we cannot place. */
export function countriesOf(career: Pick<Career, 'spells'>): Set<string> | null {
  const out = new Set<string>();
  for (const s of career.spells) {
    if (s.games === 0) continue;
    const country = countryOfName(s.name);
    if (country === null) return null;
    out.add(country);
  }
  return out;
}

const PORTRAIT_FOLDER = 'football-grid/v1/players/';
export const portraitUrl = (id: string): string => `https://lfbwhxvwubzeqkztghok.supabase.co/storage/v1/object/public/imgs/${PORTRAIT_FOLDER}${id}.webp`;

/** The careers of these footballers. One without a page of his own, or without his ruled-out clues, is left out. */
export async function careers(tx: Db, version: string, ids: readonly string[]): Promise<Map<string, Career>> {
  if (ids.length === 0) return new Map();
  const list = tx.array([...ids]);
  const bits = await tx<Array<{ key: string; bit: number }>>`SELECT clue_key AS key, bit FROM football_grid_ruled_out_clues`;
  // Tied to the man by his record and birth date, as Tic Tac Toe reads it; a clue a match sheet proves is not ruled out.
  const rows = await tx<Array<{ id: string; name: string | null; dob: string | null; clues: string; proven: string[] | null; sheet: Record<string, unknown>; portrait: boolean;
    en: string; ka: string | null; ru: string | null; el: string | null; ar: string | null }>>`
    SELECT r.player_id::text AS id, p.name, p.date_of_birth::text AS dob, r.clues::text AS clues, s.sheet,
           (SELECT array_agg(regexp_replace(k, '^staging:', '')) FROM football_career_snapshot c, jsonb_object_keys(c.proof) k
             WHERE c.judge_version_id = ${version} AND c.player_id = r.player_id AND c.source_id = r.source_id AND c.dob = r.dob AND c.expires_at > now()) AS proven,
           EXISTS (SELECT 1 FROM storage.objects o WHERE o.bucket_id = 'imgs' AND o.name = ${PORTRAIT_FOLDER} || r.player_id::text || '.webp') AS portrait,
           j.name_en AS en, j.name_ka AS ka, j.name_ru AS ru, j.name_el AS el, a.name_ar AS ar
      FROM football_grid_ruled_out r
      JOIN football_players p ON p.id = r.player_id AND p.transfermarkt_id::text = r.source_id AND p.date_of_birth = r.dob AND p.data_quality_status = 'usable'
      JOIN football_grid_sheets s ON s.key = 'player:' || r.player_id::text AND s.expires_at > now()
      JOIN football_grid_judge_players j ON j.judge_version_id = ${version} AND j.football_player_id = r.player_id
      LEFT JOIN football_grid_ar_names a ON a.football_player_id = r.player_id
     WHERE r.player_id = ANY(${list}::uuid[]) AND r.expires_at > now()`;
  // A clue that rules out nobody here says nothing about anybody.
  const asked = new Set(bits.filter((b) => rows.some((r) => r.clues[b.bit] === '1')).map((b) => b.key));
  const out = new Map<string, Career>();
  const turn = pacer();
  for (const r of rows) {
    await turn();
    if (!sheetIsHis(`player:${r.id}`, r.sheet, r.name, r.dob)) continue;
    const proven = new Set(r.proven ?? []);
    const { en, ka, ru, el, ar } = r;
    out.set(r.id, {
      spells: spellsOf(r.sheet),
      born: r.sheet.born === r.dob ? r.dob : null,
      nations: nationsOf(r.sheet),
      honours: Array.isArray(r.sheet.honours) ? r.sheet.honours.filter((h): h is string => typeof h === 'string') : [],
      never: new Set(bits.filter((b) => r.clues[b.bit] === '1' && !proven.has(b.key)).map((b) => b.key)),
      asked,
      portrait: r.portrait,
      name: ka && ru && el && ar ? { en, es: en, ka, tr: en, ru, pt: en, de: en, fr: en, el, it: en, id: en, ar } : null,
    });
  }
  return out;
}

/** Only the clubs on these footballers' own pages, for whoever has one. */
export async function clubPages(tx: Db, ids: readonly string[]): Promise<Map<string, Spell[]>> {
  if (ids.length === 0) return new Map();
  const rows = await tx<Array<{ id: string; clubs: unknown; page: string | null; born: string | null; name: string | null; dob: string | null }>>`
    SELECT p.id::text AS id, s.sheet->'clubs' AS clubs, s.sheet->>'page' AS page, s.sheet->>'born' AS born, p.name, p.date_of_birth::text AS dob
      FROM unnest(${tx.array([...ids])}::uuid[]) AS want(id) JOIN football_players p ON p.id = want.id JOIN football_grid_sheets s ON s.key = 'player:' || want.id::text AND s.expires_at > now()`;
  const out = new Map<string, Spell[]>();
  const turn = pacer();
  for (const { id, clubs, page, born, name, dob } of rows) {
    await turn();
    if (sheetIsHis(`player:${id}`, { page, born }, name, dob)) out.set(id, spellsOf({ clubs }));
  }
  return out;
}

/** The teams on these managers' own pages (`manager:<name>`), in the shape of a footballer's spells. */
export async function managerSpells(tx: Db, refs: readonly string[]): Promise<Map<string, Spell[]>> {
  const rows = await tx<Array<{ key: string; managed: unknown }>>`SELECT key, sheet->'managed' AS managed FROM football_grid_sheets WHERE key = ANY(${tx.array([...refs])}::text[]) AND expires_at > now()`;
  return new Map(rows.map((r) => [r.key, managedOf(r.managed)]));
}

/** Pure: the teams of a manager's sheet: "2016-2018 Chelsea", "2009 Chelsea (caretaker)". Youth and assistant jobs are left out. */
export function managedOf(managed: unknown): Spell[] {
  const lines = Array.isArray(managed) ? managed.filter((m): m is string => typeof m === 'string') : [];
  return lines.flatMap((line) => {
    const found = /^(\d{4})(?:-(\d{4}|now))? (.+?)(?: \((.+)\))?$/.exec(line);
    if (!found || /assistant|youth/i.test(found[4] ?? '')) return [];
    const [, from, to, name] = found;
    return [{ name: clubCore(name!), games: 1, now: to === 'now', from: Number(from), to: Number(to === 'now' ? 9999 : to ?? from), loan: false }];
  });
}
