import { arabicSlugSchema } from './campaign-quizzes.schemas.js';
import { importPKCS8, SignJWT } from 'jose';
import { config } from '../../core/config.js';
import { ExternalServiceError } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { campaignQuizzesRepo } from './campaign-quizzes.repo.js';
import type { AdminCampaignQuizSearchConsoleResponse } from './campaign-quizzes.schemas.js';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SEARCH_SCOPE = 'https://www.googleapis.com/auth/webmasters.readonly';
const API_BASE = 'https://www.googleapis.com/webmasters/v3/sites';

const SPANISH_SOURCE_SLUGS: Record<string, string> = {
  'adivina-el-jugador': 'guess-the-player',
  'trayectoria-del-jugador': 'career-path',
  'escudos-de-futbol': 'club-badges',
  'seleccion-argentina': 'argentina',
  'seleccion-espanola': 'spain',
};

/** Russian public slugs (/ru/futbolnaya-viktorina/<slug>) → CMS slug; mirrors the web's RUSSIAN_PUBLIC_SLUGS. */
const RUSSIAN_SOURCE_SLUGS: Record<string, string> = {
  'ugaday-futbolista': 'guess-the-player',
  'ugaday-futbolista-po-karere': 'career-path',
  'ugaday-klub-po-embleme': 'club-badges',
  'viktorina-apl': 'premier-league',
  'viktorina-arsenal': 'arsenal',
  'viktorina-aston-villa': 'aston-villa',
  'viktorina-barselona': 'barcelona',
  'viktorina-bornmut': 'bournemouth',
  'viktorina-brayton': 'brighton',
  'viktorina-brentford': 'brentford',
  'viktorina-chelsi': 'chelsea',
  'viktorina-everton': 'everton',
  'viktorina-fulkhem': 'fulham',
  'viktorina-ipsvich-taun': 'ipswich-town',
  'viktorina-khall-siti': 'hull-city',
  'viktorina-koventri-siti': 'coventry-city',
  'viktorina-kristal-pelas': 'crystal-palace',
  'viktorina-la-liga': 'la-liga',
  'viktorina-lids-yunayted': 'leeds-united',
  'viktorina-liverpul': 'liverpool',
  'viktorina-manchester-siti': 'manchester-city',
  'viktorina-manchester-yunayted': 'manchester-united',
  'viktorina-nottingem-forest': 'nottingham-forest',
  'viktorina-nyukasl-yunayted': 'newcastle-united',
  'viktorina-real-madrid': 'real-madrid',
  'viktorina-sanderlend': 'sunderland',
  'viktorina-sbornaya-argentiny': 'argentina',
  'viktorina-sbornaya-ispanii': 'spain',
  'viktorina-tottenkhem': 'tottenham',
};

/** Brazilian Portuguese public slugs (/pt/quiz-de-futebol/<slug>) → CMS slug; mirrors the web's PORTUGUESE_PUBLIC_SLUGS. */
const PORTUGUESE_SOURCE_SLUGS: Record<string, string> = {
  'adivinhe-o-jogador': 'guess-the-player',
  'adivinhe-o-jogador-pela-carreira': 'career-path',
  'adivinhe-o-time-pelo-escudo': 'club-badges',
  'quiz-da-premier-league': 'premier-league',
  'quiz-da-la-liga': 'la-liga',
  'quiz-do-arsenal': 'arsenal',
  'quiz-do-aston-villa': 'aston-villa',
  'quiz-do-barcelona': 'barcelona',
  'quiz-do-bournemouth': 'bournemouth',
  'quiz-do-brentford': 'brentford',
  'quiz-do-brighton': 'brighton',
  'quiz-do-chelsea': 'chelsea',
  'quiz-do-coventry-city': 'coventry-city',
  'quiz-do-crystal-palace': 'crystal-palace',
  'quiz-do-everton': 'everton',
  'quiz-do-fulham': 'fulham',
  'quiz-do-hull-city': 'hull-city',
  'quiz-do-ipswich-town': 'ipswich-town',
  'quiz-do-leeds-united': 'leeds-united',
  'quiz-do-liverpool': 'liverpool',
  'quiz-do-manchester-city': 'manchester-city',
  'quiz-do-manchester-united': 'manchester-united',
  'quiz-do-newcastle': 'newcastle-united',
  'quiz-do-nottingham-forest': 'nottingham-forest',
  'quiz-do-real-madrid': 'real-madrid',
  'quiz-do-sunderland': 'sunderland',
  'quiz-do-tottenham': 'tottenham',
  'quiz-da-selecao-argentina': 'argentina',
  'quiz-da-selecao-espanhola': 'spain',
};

/** German public slugs (/de/fussball-quiz/<slug>) → CMS slug; mirrors the web's GERMAN_PUBLIC_SLUGS. */
const GERMAN_SOURCE_SLUGS: Record<string, string> = {
  'fussballer-erraten': 'guess-the-player',
  'karrierestationen-erraten': 'career-path',
  'fussball-wappen-quiz': 'club-badges',
  'premier-league-quiz': 'premier-league',
  'la-liga-quiz': 'la-liga',
  'arsenal-quiz': 'arsenal',
  'aston-villa-quiz': 'aston-villa',
  'fc-barcelona-quiz': 'barcelona',
  'bournemouth-quiz': 'bournemouth',
  'brentford-quiz': 'brentford',
  'brighton-quiz': 'brighton',
  'chelsea-quiz': 'chelsea',
  'coventry-city-quiz': 'coventry-city',
  'crystal-palace-quiz': 'crystal-palace',
  'everton-quiz': 'everton',
  'fulham-quiz': 'fulham',
  'hull-city-quiz': 'hull-city',
  'ipswich-town-quiz': 'ipswich-town',
  'leeds-united-quiz': 'leeds-united',
  'liverpool-quiz': 'liverpool',
  'manchester-city-quiz': 'manchester-city',
  'manchester-united-quiz': 'manchester-united',
  'newcastle-united-quiz': 'newcastle-united',
  'nottingham-forest-quiz': 'nottingham-forest',
  'real-madrid-quiz': 'real-madrid',
  'sunderland-quiz': 'sunderland',
  'tottenham-quiz': 'tottenham',
  'argentinien-quiz': 'argentina',
  'spanien-quiz': 'spain',
};

/** French public slugs (/fr/quiz-foot/<slug>) → CMS slug; mirrors the web's FRENCH_PUBLIC_SLUGS. */
const FRENCH_SOURCE_SLUGS: Record<string, string> = {
  'devine-le-joueur-avec-les-clubs': 'career-path',
  'devine-le-joueur': 'guess-the-player',
  'quiz-logo-foot': 'club-badges',
  'quiz-premier-league': 'premier-league',
  'quiz-la-liga': 'la-liga',
  'quiz-arsenal': 'arsenal',
  'quiz-aston-villa': 'aston-villa',
  'quiz-bournemouth': 'bournemouth',
  'quiz-brentford': 'brentford',
  'quiz-brighton': 'brighton',
  'quiz-chelsea': 'chelsea',
  'quiz-coventry-city': 'coventry-city',
  'quiz-crystal-palace': 'crystal-palace',
  'quiz-everton': 'everton',
  'quiz-fulham': 'fulham',
  'quiz-hull-city': 'hull-city',
  'quiz-ipswich-town': 'ipswich-town',
  'quiz-leeds-united': 'leeds-united',
  'quiz-liverpool': 'liverpool',
  'quiz-manchester-city': 'manchester-city',
  'quiz-manchester-united': 'manchester-united',
  'quiz-newcastle-united': 'newcastle-united',
  'quiz-nottingham-forest': 'nottingham-forest',
  'quiz-sunderland': 'sunderland',
  'quiz-tottenham': 'tottenham',
  'quiz-real-madrid': 'real-madrid',
  'quiz-fc-barcelone': 'barcelona',
  'quiz-argentine-foot': 'argentina',
  'quiz-espagne-foot': 'spain',
};

/** Turkish public slugs (/tr/futbol-bilgi-yarismasi/<slug>) → CMS slug; mirrors the web's TURKISH_PUBLIC_SLUGS. */
const TURKISH_SOURCE_SLUGS: Record<string, string> = {
  'futbolcu-bilmece': 'guess-the-player',
  'kariyerden-futbolcu-tahmin-etme': 'career-path',
  'logodan-takim-bilme': 'club-badges',
  'premier-lig-quiz': 'premier-league',
  'la-liga-quiz': 'la-liga',
  'arsenal-testi': 'arsenal',
  'aston-villa-testi': 'aston-villa',
  'barcelona-testi': 'barcelona',
  'bournemouth-testi': 'bournemouth',
  'brentford-testi': 'brentford',
  'brighton-testi': 'brighton',
  'chelsea-testi': 'chelsea',
  'coventry-city-testi': 'coventry-city',
  'crystal-palace-testi': 'crystal-palace',
  'everton-testi': 'everton',
  'fulham-testi': 'fulham',
  'hull-city-testi': 'hull-city',
  'ipswich-town-testi': 'ipswich-town',
  'leeds-united-testi': 'leeds-united',
  'liverpool-testi': 'liverpool',
  'manchester-city-testi': 'manchester-city',
  'manchester-united-testi': 'manchester-united',
  'newcastle-united-testi': 'newcastle-united',
  'nottingham-forest-testi': 'nottingham-forest',
  'real-madrid-testi': 'real-madrid',
  'sunderland-testi': 'sunderland',
  'tottenham-testi': 'tottenham',
  'arjantin-milli-takimi-testi': 'argentina',
  'ispanya-milli-takimi-testi': 'spain',
};

let cachedToken: { value: string; expiresAt: number } | null = null;
const cachedMetrics = new Map<
  number,
  { value: AdminCampaignQuizSearchConsoleResponse; expiresAt: number }
>();

function configured(): boolean {
  return Boolean(
    config.GOOGLE_SEARCH_CONSOLE_SITE_URL
    && config.GOOGLE_SEARCH_CONSOLE_SERVICE_ACCOUNT_EMAIL
    && config.GOOGLE_SEARCH_CONSOLE_PRIVATE_KEY,
  );
}

function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function dateRange(days: number): { start: string; end: string } {
  // Search Console data is normally delayed. Ending three days ago avoids
  // presenting incomplete recent rows as a real traffic drop.
  const end = new Date();
  end.setUTCDate(end.getUTCDate() - 3);
  const start = new Date(end);
  start.setUTCDate(start.getUTCDate() - days + 1);
  return { start: isoDate(start), end: isoDate(end) };
}

async function accessToken(): Promise<string> {
  if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) return cachedToken.value;

  const email = config.GOOGLE_SEARCH_CONSOLE_SERVICE_ACCOUNT_EMAIL!;
  const key = await importPKCS8(
    config.GOOGLE_SEARCH_CONSOLE_PRIVATE_KEY!.replace(/\\n/g, '\n'),
    'RS256',
  );
  const assertion = await new SignJWT({ scope: SEARCH_SCOPE })
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
    .setIssuer(email)
    .setAudience(TOKEN_URL)
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(key);

  const response = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const payload = await response.json().catch(() => null) as {
    access_token?: string;
    expires_in?: number;
    error_description?: string;
  } | null;
  if (!response.ok || !payload?.access_token) {
    logger.error({ status: response.status, payload }, 'Search Console authentication failed');
    throw new ExternalServiceError('Search Console authentication failed');
  }

  cachedToken = {
    value: payload.access_token,
    expiresAt: Date.now() + (payload.expires_in ?? 3_600) * 1_000,
  };
  return cachedToken.value;
}

/** The hub folder of each language; the registry maps `<locale>:<public slug>` to the page. */
const ITALIAN_SOURCE_SLUGS: Record<string, string> = {
  'indovina-il-calciatore': 'guess-the-player',
  'indovina-il-calciatore-dalla-carriera': 'career-path',
  'indovina-lo-stemma': 'club-badges',
  'quiz-ajax': 'ajax',
  'quiz-argentina': 'argentina',
  'quiz-arsenal': 'arsenal',
  'quiz-aston-villa': 'aston-villa',
  'quiz-atletico-madrid': 'atletico-madrid',
  'quiz-barcellona': 'barcelona',
  'quiz-bayern-monaco': 'bayern-munich',
  'quiz-benfica': 'benfica',
  'quiz-besiktas': 'besiktas',
  'quiz-boca-juniors': 'boca-juniors',
  'quiz-borussia-dortmund': 'borussia-dortmund',
  'quiz-bournemouth': 'bournemouth',
  'quiz-brasileirao': 'brasileirao',
  'quiz-brentford': 'brentford',
  'quiz-brighton': 'brighton',
  'quiz-bundesliga': 'bundesliga',
  'quiz-celtic': 'celtic',
  'quiz-champions-league': 'champions-league',
  'quiz-chelsea': 'chelsea',
  'quiz-chivas': 'chivas',
  'quiz-club-america': 'club-america',
  'quiz-copa-america': 'copa-america',
  'quiz-copa-libertadores': 'copa-libertadores',
  'quiz-corinthians': 'corinthians',
  'quiz-coventry-city': 'coventry-city',
  'quiz-cruz-azul': 'cruz-azul',
  'quiz-cruzeiro': 'cruzeiro',
  'quiz-crystal-palace': 'crystal-palace',
  'quiz-europa-league': 'uefa-europa-league',
  'quiz-europei': 'uefa-european-championship',
  'quiz-everton': 'everton',
  'quiz-fa-cup': 'fa-cup',
  'quiz-fenerbahce': 'fenerbahce',
  'quiz-flamengo': 'flamengo',
  'quiz-fulham': 'fulham',
  'quiz-galatasaray': 'galatasaray',
  'quiz-gremio': 'gremio',
  'quiz-hull-city': 'hull-city',
  'quiz-inter': 'inter-milan',
  'quiz-ipswich-town': 'ipswich-town',
  'quiz-juventus': 'juventus',
  'quiz-leeds-united': 'leeds-united',
  'quiz-liga': 'la-liga',
  'quiz-liga-mx': 'liga-mx',
  'quiz-ligue-1': 'ligue-1',
  'quiz-lione': 'olympique-lyonnais',
  'quiz-liverpool': 'liverpool',
  'quiz-manchester-city': 'manchester-city',
  'quiz-manchester-united': 'manchester-united',
  'quiz-marsiglia': 'marseille',
  'quiz-milan': 'ac-milan',
  'quiz-mondiale-per-club': 'fifa-club-world-cup',
  'quiz-mondiali': 'world-cup',
  'quiz-napoli': 'napoli',
  'quiz-nazionale-brasile': 'brazil-national-team',
  'quiz-nazionale-francia': 'france-national-team',
  'quiz-nazionale-germania': 'germany-national-team',
  'quiz-nazionale-inghilterra': 'england-national-team',
  'quiz-nazionale-italia': 'italy-national-team',
  'quiz-nazionale-messico': 'mexico-national-team',
  'quiz-nazionale-portogallo': 'portugal-national-team',
  'quiz-nazionale-turchia': 'turkey-national-team',
  'quiz-newcastle-united': 'newcastle-united',
  'quiz-nottingham-forest': 'nottingham-forest',
  'quiz-pallone-d-oro': 'ballon-dor',
  'quiz-palmeiras': 'palmeiras',
  'quiz-porto': 'fc-porto',
  'quiz-premier-league': 'premier-league',
  'quiz-psg': 'psg',
  'quiz-pumas-unam': 'pumas-unam',
  'quiz-rangers': 'rangers',
  'quiz-real-madrid': 'real-madrid',
  'quiz-river-plate': 'river-plate',
  'quiz-santos': 'santos',
  'quiz-sao-paulo': 'sao-paulo',
  'quiz-schalke-04': 'schalke-04',
  'quiz-serie-a': 'serie-a',
  'quiz-siviglia': 'sevilla',
  'quiz-spagna': 'spain',
  'quiz-sporting-lisbona': 'sporting-cp',
  'quiz-sunderland': 'sunderland',
  'quiz-tigres': 'tigres',
  'quiz-tottenham': 'tottenham',
  'quiz-valencia': 'valencia',
  'quiz-vasco-da-gama': 'vasco-da-gama',
};

const INDONESIAN_SOURCE_SLUGS: Record<string, string> = {
  'kuis-ac-milan': 'ac-milan',
  'kuis-ajax': 'ajax',
  'kuis-arsenal': 'arsenal',
  'kuis-aston-villa': 'aston-villa',
  'kuis-atletico-madrid': 'atletico-madrid',
  'kuis-ballon-dor': 'ballon-dor',
  'kuis-barcelona': 'barcelona',
  'kuis-bayern-munich': 'bayern-munich',
  'kuis-benfica': 'benfica',
  'kuis-besiktas': 'besiktas',
  'kuis-boca-juniors': 'boca-juniors',
  'kuis-borussia-dortmund': 'borussia-dortmund',
  'kuis-bournemouth': 'bournemouth',
  'kuis-brentford': 'brentford',
  'kuis-brighton': 'brighton',
  'kuis-bundesliga': 'bundesliga',
  'kuis-celtic': 'celtic',
  'kuis-chelsea': 'chelsea',
  'kuis-chivas': 'chivas',
  'kuis-club-america': 'club-america',
  'kuis-copa-america': 'copa-america',
  'kuis-copa-libertadores': 'copa-libertadores',
  'kuis-corinthians': 'corinthians',
  'kuis-coventry-city': 'coventry-city',
  'kuis-cruz-azul': 'cruz-azul',
  'kuis-cruzeiro': 'cruzeiro',
  'kuis-crystal-palace': 'crystal-palace',
  'kuis-everton': 'everton',
  'kuis-fc-porto': 'fc-porto',
  'kuis-fenerbahce': 'fenerbahce',
  'kuis-flamengo': 'flamengo',
  'kuis-fulham': 'fulham',
  'kuis-galatasaray': 'galatasaray',
  'kuis-gremio': 'gremio',
  'kuis-hull-city': 'hull-city',
  'kuis-inter-milan': 'inter-milan',
  'kuis-ipswich-town': 'ipswich-town',
  'kuis-juventus': 'juventus',
  'kuis-la-liga': 'la-liga',
  'kuis-leeds-united': 'leeds-united',
  'kuis-liga-brasil': 'brasileirao',
  'kuis-liga-champions': 'champions-league',
  'kuis-liga-europa': 'uefa-europa-league',
  'kuis-liga-inggris': 'premier-league',
  'kuis-liga-mx': 'liga-mx',
  'kuis-ligue-1': 'ligue-1',
  'kuis-liverpool': 'liverpool',
  'kuis-manchester-city': 'manchester-city',
  'kuis-manchester-united': 'manchester-united',
  'kuis-marseille': 'marseille',
  'kuis-napoli': 'napoli',
  'kuis-newcastle-united': 'newcastle-united',
  'kuis-nottingham-forest': 'nottingham-forest',
  'kuis-olympique-lyonnais': 'olympique-lyonnais',
  'kuis-palmeiras': 'palmeiras',
  'kuis-piala-dunia': 'world-cup',
  'kuis-piala-dunia-antarklub': 'fifa-club-world-cup',
  'kuis-piala-eropa': 'uefa-european-championship',
  'kuis-piala-fa': 'fa-cup',
  'kuis-psg': 'psg',
  'kuis-pumas-unam': 'pumas-unam',
  'kuis-rangers': 'rangers',
  'kuis-real-madrid': 'real-madrid',
  'kuis-river-plate': 'river-plate',
  'kuis-santos': 'santos',
  'kuis-sao-paulo': 'sao-paulo',
  'kuis-schalke-04': 'schalke-04',
  'kuis-serie-a': 'serie-a',
  'kuis-sevilla': 'sevilla',
  'kuis-sporting-cp': 'sporting-cp',
  'kuis-sunderland': 'sunderland',
  'kuis-tigres': 'tigres',
  'kuis-timnas-argentina': 'argentina',
  'kuis-timnas-brasil': 'brazil-national-team',
  'kuis-timnas-inggris': 'england-national-team',
  'kuis-timnas-italia': 'italy-national-team',
  'kuis-timnas-jerman': 'germany-national-team',
  'kuis-timnas-meksiko': 'mexico-national-team',
  'kuis-timnas-portugal': 'portugal-national-team',
  'kuis-timnas-prancis': 'france-national-team',
  'kuis-timnas-spanyol': 'spain',
  'kuis-timnas-turki': 'turkey-national-team',
  'kuis-tottenham': 'tottenham',
  'kuis-valencia': 'valencia',
  'kuis-vasco-da-gama': 'vasco-da-gama',
  'tebak-logo-klub': 'club-badges',
  'tebak-pemain-bola': 'guess-the-player',
  'tebak-pemain-dari-karier': 'career-path',
};

const ARABIC_SOURCE_SLUGS: Record<string, string> = {
  'اختبار-أتلتيكو-مدريد': 'atletico-madrid',
  'اختبار-أرسنال': 'arsenal',
  'اختبار-أستون-فيلا': 'aston-villa',
  'اختبار-أياكس': 'ajax',
  'اختبار-إشبيلية': 'sevilla',
  'اختبار-إنتر-ميلان': 'inter-milan',
  'اختبار-إيبسويتش-تاون': 'ipswich-town',
  'اختبار-إيفرتون': 'everton',
  'اختبار-الدوري-الألماني': 'bundesliga',
  'اختبار-الدوري-الأوروبي': 'uefa-europa-league',
  'اختبار-الدوري-الإسباني': 'la-liga',
  'اختبار-الدوري-الإنجليزي-الممتاز': 'premier-league',
  'اختبار-الدوري-الإيطالي': 'serie-a',
  'اختبار-الدوري-البرازيلي': 'brasileirao',
  'اختبار-الدوري-التركي': 'super-lig',
  'اختبار-الدوري-الفرنسي': 'ligue-1',
  'اختبار-الدوري-المكسيكي': 'liga-mx',
  'اختبار-الكرة-الذهبية': 'ballon-dor',
  'اختبار-باريس-سان-جيرمان': 'psg',
  'اختبار-بالميراس': 'palmeiras',
  'اختبار-بايرن-ميونخ': 'bayern-munich',
  'اختبار-برايتون': 'brighton',
  'اختبار-برشلونة': 'barcelona',
  'اختبار-برينتفورد': 'brentford',
  'اختبار-بشكتاش': 'besiktas',
  'اختبار-بطولة-أمم-أوروبا': 'uefa-european-championship',
  'اختبار-بنفيكا': 'benfica',
  'اختبار-بورتو': 'fc-porto',
  'اختبار-بورنموث': 'bournemouth',
  'اختبار-بوروسيا-دورتموند': 'borussia-dortmund',
  'اختبار-بوكا-جونيورز': 'boca-juniors',
  'اختبار-بوماس-أونام': 'pumas-unam',
  'اختبار-تشيفاس': 'chivas',
  'اختبار-تشيلسي': 'chelsea',
  'اختبار-توتنهام': 'tottenham',
  'اختبار-تيغريس': 'tigres',
  'اختبار-خمن-اللاعب': 'guess-the-player',
  'اختبار-دوري-أبطال-أوروبا': 'champions-league',
  'اختبار-ريال-مدريد': 'real-madrid',
  'اختبار-ريفر-بليت': 'river-plate',
  'اختبار-رينجرز': 'rangers',
  'اختبار-سانتوس': 'santos',
  'اختبار-ساو-باولو': 'sao-paulo',
  'اختبار-سبورتينغ-لشبونة': 'sporting-cp',
  'اختبار-سلتيك': 'celtic',
  'اختبار-سندرلاند': 'sunderland',
  'اختبار-شالكه-04': 'schalke-04',
  'اختبار-شعارات-الأندية': 'club-badges',
  'اختبار-غريميو': 'gremio',
  'اختبار-غلطة-سراي': 'galatasaray',
  'اختبار-فاسكو-دا-غاما': 'vasco-da-gama',
  'اختبار-فالنسيا': 'valencia',
  'اختبار-فلامنغو': 'flamengo',
  'اختبار-فنربخشة': 'fenerbahce',
  'اختبار-فولهام': 'fulham',
  'اختبار-كأس-الاتحاد-الإنجليزي': 'fa-cup',
  'اختبار-كأس-العالم': 'world-cup',
  'اختبار-كأس-العالم-للأندية': 'fifa-club-world-cup',
  'اختبار-كروز-أزول': 'cruz-azul',
  'اختبار-كروزيرو': 'cruzeiro',
  'اختبار-كريستال-بالاس': 'crystal-palace',
  'اختبار-كلوب-أمريكا': 'club-america',
  'اختبار-كوبا-أمريكا': 'copa-america',
  'اختبار-كوبا-ليبرتادوريس': 'copa-libertadores',
  'اختبار-كورينثيانز': 'corinthians',
  'اختبار-كوفنتري-سيتي': 'coventry-city',
  'اختبار-ليدز-يونايتد': 'leeds-united',
  'اختبار-ليفربول': 'liverpool',
  'اختبار-ليون': 'olympique-lyonnais',
  'اختبار-مارسيليا': 'marseille',
  'اختبار-مانشستر-سيتي': 'manchester-city',
  'اختبار-مانشستر-يونايتد': 'manchester-united',
  'اختبار-مسيرة-اللاعب': 'career-path',
  'اختبار-منتخب-ألمانيا': 'germany-national-team',
  'اختبار-منتخب-إسبانيا': 'spain',
  'اختبار-منتخب-إنجلترا': 'england-national-team',
  'اختبار-منتخب-إيطاليا': 'italy-national-team',
  'اختبار-منتخب-الأرجنتين': 'argentina',
  'اختبار-منتخب-البرازيل': 'brazil-national-team',
  'اختبار-منتخب-البرتغال': 'portugal-national-team',
  'اختبار-منتخب-المكسيك': 'mexico-national-team',
  'اختبار-منتخب-تركيا': 'turkey-national-team',
  'اختبار-منتخب-فرنسا': 'france-national-team',
  'اختبار-منتخب-هولندا': 'netherlands-national-team',
  'اختبار-ميلان': 'ac-milan',
  'اختبار-نابولي': 'napoli',
  'اختبار-نوتنغهام-فورست': 'nottingham-forest',
  'اختبار-نيوكاسل-يونايتد': 'newcastle-united',
  'اختبار-هال-سيتي': 'hull-city',
  'اختبار-يوفنتوس': 'juventus',
};

const HUB_FOLDERS: Record<string, string> = {
  en: 'football-quiz', ka: 'football-quiz', es: 'quiz-de-futbol', ru: 'futbolnaya-viktorina',
  pt: 'quiz-de-futebol', de: 'fussball-quiz', tr: 'futbol-bilgi-yarismasi', fr: 'quiz-foot',
  ar: 'اختبار-كرة-القدم',
  id: 'kuis-sepak-bola',
  it: 'quiz-calcio',
  el: 'kouiz-podosfairou',
};
export const HUB_FOLDER_PATTERN = [...new Set(Object.values(HUB_FOLDERS)), encodeURIComponent(HUB_FOLDERS.ar), encodeURIComponent(HUB_FOLDERS.ar).toLowerCase()].join('|');

export function campaignQuizSlugFromPageUrl(
  value: string,
  siteOrigin = config.PUBLIC_SITE_ORIGIN,
  registry: ReadonlyMap<string, string> = new Map(),
): string | null {
  try {
    const url = new URL(value);
    if (url.origin !== new URL(siteOrigin).origin) return null;

    if (url.pathname.startsWith('/ar/')) {
      const segments = url.pathname.replace(/\/$/, '').split('/').map((segment) => decodeURIComponent(segment));
      const slug = segments[3];
      if (segments.length !== 4 || segments[2] !== HUB_FOLDERS.ar || !arabicSlugSchema.safeParse(slug).success) return null;
      return registry.get(`ar:${slug}`) ?? ARABIC_SOURCE_SLUGS[slug] ?? slug;
    }
    const page = url.pathname.match(/^\/([a-z]{2})\/([a-z-]+)\/([a-z0-9-]+)\/?$/);
    if (page && HUB_FOLDERS[page[1]] === page[2]) {
      const registered = registry.get(`${page[1]}:${page[3]}`);
      if (registered) return registered;
    }

    const englishOrGeorgian = url.pathname.match(
      /^\/(?:en|ka)\/football-quiz\/([a-z0-9-]+)\/?$/,
    );
    if (englishOrGeorgian?.[1]) return englishOrGeorgian[1];

    const spanish = url.pathname.match(/^\/es\/quiz-de-futbol\/([a-z0-9-]+)\/?$/);
    if (spanish?.[1]) return SPANISH_SOURCE_SLUGS[spanish[1]] ?? spanish[1];

    const russian = url.pathname.match(/^\/ru\/futbolnaya-viktorina\/([a-z0-9-]+)\/?$/);
    if (russian?.[1]) return RUSSIAN_SOURCE_SLUGS[russian[1]] ?? russian[1];

    const portuguese = url.pathname.match(/^\/pt\/quiz-de-futebol\/([a-z0-9-]+)\/?$/);
    if (portuguese?.[1]) return PORTUGUESE_SOURCE_SLUGS[portuguese[1]] ?? portuguese[1];

    const german = url.pathname.match(/^\/de\/fussball-quiz\/([a-z0-9-]+)\/?$/);
    if (german?.[1]) return GERMAN_SOURCE_SLUGS[german[1]] ?? german[1];

    if (page?.[1] === 'id' && page[2] === HUB_FOLDERS.id) return INDONESIAN_SOURCE_SLUGS[page[3]] ?? page[3];

    if (page?.[1] === 'it' && page[2] === HUB_FOLDERS.it) return ITALIAN_SOURCE_SLUGS[page[3]] ?? page[3];

    const french = url.pathname.match(/^\/fr\/quiz-foot\/([a-z0-9-]+)\/?$/);
    if (french?.[1]) return FRENCH_SOURCE_SLUGS[french[1]] ?? french[1];

    const turkish = url.pathname.match(/^\/tr\/futbol-bilgi-yarismasi\/([a-z0-9-]+)\/?$/);
    if (!turkish?.[1]) return null;
    return TURKISH_SOURCE_SLUGS[turkish[1]] ?? turkish[1];
  } catch {
    return null;
  }
}

export const campaignQuizSearchConsoleService = {
  async metrics(days = 28): Promise<AdminCampaignQuizSearchConsoleResponse> {
    if (!configured()) {
      return {
        configured: false,
        reason: 'Search Console is not connected in this environment.',
        property: config.GOOGLE_SEARCH_CONSOLE_SITE_URL ?? null,
        start_date: null,
        end_date: null,
        pages: [],
      };
    }
    const cached = cachedMetrics.get(days);
    if (cached && cached.expiresAt > Date.now()) return cached.value;

    const range = dateRange(days);
    const property = config.GOOGLE_SEARCH_CONSOLE_SITE_URL!;
    const response = await fetch(
      `${API_BASE}/${encodeURIComponent(property)}/searchAnalytics/query`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${await accessToken()}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          startDate: range.start,
          endDate: range.end,
          type: 'web',
          dimensions: ['page'],
          dimensionFilterGroups: [{
            filters: [{
              dimension: 'page',
              operator: 'includingRegex',
              expression: `/(${HUB_FOLDER_PATTERN})/`,
            }],
          }],
          rowLimit: 25_000,
        }),
        signal: AbortSignal.timeout(20_000),
      },
    );
    const payload = await response.json().catch(() => null) as {
      rows?: Array<{
        keys?: string[];
        clicks?: number;
        impressions?: number;
        ctr?: number;
        position?: number;
      }>;
      error?: { message?: string };
    } | null;
    if (!response.ok) {
      logger.error({ status: response.status, payload }, 'Search Console query failed');
      throw new ExternalServiceError(payload?.error?.message ?? 'Search Console query failed');
    }

    const registry = new Map(
      (await campaignQuizzesRepo.listAllSlugs()).map((row) => [`${row.locale}:${row.public_slug}`, row.quiz_slug]),
    );
    const bySlug = new Map<string, AdminCampaignQuizSearchConsoleResponse['pages'][number]>();
    const positionImpressionsBySlug = new Map<string, number>();
    for (const row of payload?.rows ?? []) {
      const slug = row.keys?.[0] ? campaignQuizSlugFromPageUrl(row.keys[0], config.PUBLIC_SITE_ORIGIN, registry) : null;
      if (!slug) continue;
      const previous = bySlug.get(slug);
      const clicks = Number(row.clicks) || 0;
      const impressions = Number(row.impressions) || 0;
      const combinedImpressions = (previous?.impressions ?? 0) + impressions;
      const rowPosition = Number.isFinite(Number(row.position)) ? Number(row.position) : null;
      const previousPositionImpressions = positionImpressionsBySlug.get(slug) ?? 0;
      const positionImpressions = previousPositionImpressions
        + (rowPosition === null ? 0 : impressions);
      const weightedPosition = positionImpressions > 0
        ? (
            ((previous?.position ?? 0) * previousPositionImpressions)
            + ((rowPosition ?? 0) * (rowPosition === null ? 0 : impressions))
          ) / positionImpressions
        : null;
      positionImpressionsBySlug.set(slug, positionImpressions);
      bySlug.set(slug, {
        slug,
        clicks: (previous?.clicks ?? 0) + clicks,
        impressions: combinedImpressions,
        ctr: combinedImpressions > 0
          ? ((previous?.clicks ?? 0) + clicks) / combinedImpressions
          : 0,
        position: weightedPosition,
      });
    }

    const value: AdminCampaignQuizSearchConsoleResponse = {
      configured: true,
      reason: null,
      property,
      start_date: range.start,
      end_date: range.end,
      pages: [...bySlug.values()].sort((left, right) => right.clicks - left.clicks),
    };
    cachedMetrics.set(days, { value, expiresAt: Date.now() + 15 * 60_000 });
    return value;
  },
};
