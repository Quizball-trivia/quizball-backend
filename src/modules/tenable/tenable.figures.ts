import { russianPlural } from '../../core/i18n.js';
import type { FigureUnit, TenableLocale } from './tenable.content.js';

type CountedUnit = Exclude<FigureUnit, 'eur_m' | 'year' | 'none'>;

/** "141 goals" / "141 goles" / "141 gols" / "141 gol" / "141 გოლი"; fees as "€222m" in every locale's own order. */
const WORDS: Record<CountedUnit, Record<Exclude<TenableLocale, 'ru'>, [string, string]>> = {
  goals: { ar: ['هدف', 'أهداف'], id: ['gol', 'gol'], it: ['gol', 'gol'], en: ['goal', 'goals'], es: ['gol', 'goles'], pt: ['gol', 'gols'], de: ['Tor', 'Tore'], fr: ['but', 'buts'], el: ['γκολ', 'γκολ'], tr: ['gol', 'gol'], ka: ['გოლი', 'გოლი'] },
  apps: { ar: ['مباراة', 'مباريات'], id: ['penampilan', 'penampilan'], it: ['presenza', 'presenze'], en: ['app', 'apps'], es: ['partido', 'partidos'], pt: ['partida', 'partidas'], de: ['Spiel', 'Spiele'], fr: ['match', 'matchs'], el: ['αγώνας', 'αγώνες'], tr: ['maç', 'maç'], ka: ['მატჩი', 'მატჩი'] },
  caps: { ar: ['مباراة دولية', 'مباريات دولية'], id: ['penampilan timnas', 'penampilan timnas'], it: ['presenza in nazionale', 'presenze in nazionale'], en: ['cap', 'caps'], es: ['partido', 'partidos'], pt: ['partida', 'partidas'], de: ['Länderspiel', 'Länderspiele'], fr: ['sélection', 'sélections'], el: ['συμμετοχή', 'συμμετοχές'], tr: ['maç', 'maç'], ka: ['მატჩი', 'მატჩი'] },
  titles: { ar: ['لقب', 'ألقاب'], id: ['gelar', 'gelar'], it: ['titolo', 'titoli'], en: ['title', 'titles'], es: ['título', 'títulos'], pt: ['título', 'títulos'], de: ['Titel', 'Titel'], fr: ['titre', 'titres'], el: ['τίτλος', 'τίτλοι'], tr: ['kupa', 'kupa'], ka: ['ტიტული', 'ტიტული'] },
  assists: { ar: ['تمريرة حاسمة', 'تمريرات حاسمة'], id: ['asis', 'asis'], it: ['assist', 'assist'], en: ['assist', 'assists'], es: ['asistencia', 'asistencias'], pt: ['assistência', 'assistências'], de: ['Vorlage', 'Vorlagen'], fr: ['passe décisive', 'passes décisives'], el: ['ασίστ', 'ασίστ'], tr: ['asist', 'asist'], ka: ['საგოლე პასი', 'საგოლე პასი'] },
  wins: { ar: ['فوز', 'انتصارات'], id: ['kemenangan', 'kemenangan'], it: ['vittoria', 'vittorie'], en: ['win', 'wins'], es: ['victoria', 'victorias'], pt: ['vitória', 'vitórias'], de: ['Sieg', 'Siege'], fr: ['victoire', 'victoires'], el: ['νίκη', 'νίκες'], tr: ['galibiyet', 'galibiyet'], ka: ['მოგება', 'მოგება'] },
  points: { ar: ['نقطة', 'نقاط'], id: ['poin', 'poin'], it: ['punto', 'punti'], en: ['pt', 'pts'], es: ['punto', 'puntos'], pt: ['ponto', 'pontos'], de: ['Punkt', 'Punkte'], fr: ['point', 'points'], el: ['πόντος', 'πόντοι'], tr: ['puan', 'puan'], ka: ['ქულა', 'ქულა'] },
  seasons: { ar: ['موسم', 'مواسم'], id: ['musim', 'musim'], it: ['stagione', 'stagioni'], en: ['season', 'seasons'], es: ['temporada', 'temporadas'], pt: ['temporada', 'temporadas'], de: ['Saison', 'Saisons'], fr: ['saison', 'saisons'], el: ['σεζόν', 'σεζόν'], tr: ['sezon', 'sezon'], ka: ['სეზონი', 'სეზონი'] },
};

/** Russian counts take three forms (1 гол, 2 гола, 5 голов); a fraction takes the "few" form (2,5 гола). */
const RUSSIAN: Record<CountedUnit, [string, string, string]> = {
  goals: ['гол', 'гола', 'голов'],
  apps: ['матч', 'матча', 'матчей'],
  caps: ['матч', 'матча', 'матчей'],
  titles: ['титул', 'титула', 'титулов'],
  assists: ['ассист', 'ассиста', 'ассистов'],
  wins: ['победа', 'победы', 'побед'],
  points: ['очко', 'очка', 'очков'],
  seasons: ['сезон', 'сезона', 'сезонов'],
};

const formats = new Map<TenableLocale, Intl.NumberFormat>();
const number = (value: number, locale: TenableLocale) => {
  let format = formats.get(locale);
  if (!format) formats.set(locale, (format = new Intl.NumberFormat(locale === 'en' ? 'en-GB' : locale === 'pt' ? 'pt-BR' : locale === 'de' ? 'de-DE' : locale === 'ar' ? 'ar-EG-u-nu-latn' : locale === 'id' ? 'id-ID' : locale === 'it' ? 'it-IT' : locale === 'fr' ? 'fr-FR' : locale === 'el' ? 'el-GR' : locale, { maximumFractionDigits: 1 })));
  return format.format(value);
};

export function formatFigure(figure: { value: number; unit: FigureUnit }, locale: TenableLocale): string {
  const { value, unit } = figure;
  if (unit === 'none') return '';
  if (unit === 'year') return String(Math.round(value));
  if (unit === 'eur_m') {
    const n = number(value, locale);
    return locale === 'ar' ? `${n} مليون يورو` : locale === 'id' ? `${n} juta €` : locale === 'it' ? `${n} mln €` : locale === 'es' || locale === 'fr' ? `${n} M€` : locale === 'el' ? `${n} εκατ. €` : locale === 'pt' ? `€${n} mi` : locale === 'de' ? `${n} Mio. €` : locale === 'tr' ? `${n} milyon €` : locale === 'ka' ? `€${n} მლნ` : locale === 'ru' ? `${n} млн €` : `€${n}m`;
  }
  if (locale === 'ru') {
    const [one, few, many] = RUSSIAN[unit];
    return `${number(value, locale)} ${Number.isInteger(value) ? russianPlural(value, one, few, many) : few}`;
  }
  const [one, many] = WORDS[unit][locale];
  if (locale === 'ar') {
    const dual: Record<CountedUnit, string> = {
      goals: 'هدفان', apps: 'مباراتان', caps: 'مباراتان دوليتان', titles: 'لقبان',
      assists: 'تمريرتان حاسمتان', wins: 'انتصاران', points: 'نقطتان', seasons: 'موسمان',
    };
    if (value === 2) return dual[unit];
    const plural = Number.isInteger(value) && value % 100 >= 3 && value % 100 <= 10;
    return `${number(value, locale)} ${plural ? many : one}`;
  }
  return `${number(value, locale)} ${value === 1 ? one : many}`;
}
