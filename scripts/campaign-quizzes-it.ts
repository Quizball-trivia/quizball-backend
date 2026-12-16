#!/usr/bin/env npx tsx
import { runEditionScript } from './campaign-quiz-edition.js';
import { ITALIAN_CONTENT_RULES } from './italian-content-rules.js';

const names: Record<string, string> = {
  'ac-milan': 'Milan', ajax: 'Ajax', argentina: 'Argentina', arsenal: 'Arsenal', 'aston-villa': 'Aston Villa',
  'atletico-madrid': 'Atlético Madrid', 'ballon-dor': 'Pallone d’oro', barcelona: 'Barcellona',
  'bayern-munich': 'Bayern Monaco', benfica: 'Benfica', besiktas: 'Beşiktaş', 'boca-juniors': 'Boca Juniors',
  'borussia-dortmund': 'Borussia Dortmund', bournemouth: 'Bournemouth', brasileirao: 'Brasileirão',
  'brazil-national-team': 'Brasile', brentford: 'Brentford', brighton: 'Brighton', bundesliga: 'Bundesliga',
  celtic: 'Celtic', 'champions-league': 'Champions League', chelsea: 'Chelsea', chivas: 'Chivas',
  'club-america': 'Club América', 'copa-america': 'Copa América', 'copa-libertadores': 'Copa Libertadores',
  corinthians: 'Corinthians', 'coventry-city': 'Coventry City', 'cruz-azul': 'Cruz Azul', cruzeiro: 'Cruzeiro',
  'crystal-palace': 'Crystal Palace', 'england-national-team': 'Inghilterra', everton: 'Everton', 'fa-cup': 'FA Cup',
  'fc-porto': 'Porto', fenerbahce: 'Fenerbahçe', 'fifa-club-world-cup': 'Mondiale per club', flamengo: 'Flamengo',
  'france-national-team': 'Francia', fulham: 'Fulham', galatasaray: 'Galatasaray', 'germany-national-team': 'Germania',
  gremio: 'Grêmio', 'hull-city': 'Hull City', 'inter-milan': 'Inter', 'ipswich-town': 'Ipswich Town',
  'italy-national-team': 'Nazionale italiana', juventus: 'Juventus', 'la-liga': 'La Liga',
  'leeds-united': 'Leeds United', 'liga-mx': 'Liga MX', 'ligue-1': 'Ligue 1', liverpool: 'Liverpool',
  'manchester-city': 'Manchester City', 'manchester-united': 'Manchester United', marseille: 'Olympique Marsiglia',
  'mexico-national-team': 'Messico', napoli: 'Napoli', 'newcastle-united': 'Newcastle United',
  'nottingham-forest': 'Nottingham Forest', 'olympique-lyonnais': 'Lione', palmeiras: 'Palmeiras',
  'portugal-national-team': 'Portogallo', 'premier-league': 'Premier League', psg: 'PSG', 'pumas-unam': 'Pumas UNAM',
  rangers: 'Rangers', 'real-madrid': 'Real Madrid', 'river-plate': 'River Plate', santos: 'Santos',
  'sao-paulo': 'San Paolo', 'schalke-04': 'Schalke 04', 'serie-a': 'Serie A', sevilla: 'Siviglia',
  spain: 'Spagna', 'sporting-cp': 'Sporting CP', sunderland: 'Sunderland', tigres: 'Tigres', tottenham: 'Tottenham',
  'turkey-national-team': 'Turchia', 'uefa-europa-league': 'Europa League',
  'uefa-european-championship': 'Europei di calcio', valencia: 'Valencia', 'vasco-da-gama': 'Vasco da Gama',
  'world-cup': 'Mondiali di calcio',
};

await runEditionScript({
  locale: 'it',
  language: 'Italian',
  pageSystem: `Translate the landing pages of QuizBall, a free football quiz website. Each key is "<slug>|<field>"; about_blocks.N are paragraphs or bullet points.
${ITALIAN_CONTENT_RULES}
Use the exact given lead at the beginning of title, h1, breadcrumb_label and seo_title. If no lead is supplied, use Quiz and the conventional Italian football name. Keep title and breadcrumb_label to the lead alone (45 characters max).
Make h1 a natural question after the lead where suitable and retain the em dash if present (70 characters max). Write seo_title as "<lead>: <specific short hook> | QuizBall" within 65 characters. Never put a question count in seo_title, even if the source does. Make meta_description specific to the subject, 120–160 characters, including quiz and calcio where natural. Use gratis or online only where supported by the source. Avoid repeating keywords. Alt text describes only the picture. Use partita classificata, duello classificato, indizio, classifica, registrati gratis. Keep {score}, {total} and {count} unchanged. Use “{count} domande” for the question count. No betting language. Return only a JSON object mapping each original key to the translation.`,
  leads: {
    ...Object.fromEntries(Object.entries(names).map(([slug, name]) => [slug, `Quiz ${name}`])),
    'career-path': 'Indovina il calciatore dai club',
    'guess-the-player': 'Indovina il calciatore',
    'club-badges': 'Indovina lo stemma',
  },
  fixed: { 'Play Ranked': 'Gioca in classificata' },
  questionCount: /\b\d+\s+(?:\p{L}+\s+)?domand[ae]\b/iu,
  textProblem: (text) => /\b(?:your|with|players|football quiz|questions)\b/i.test(text) ? 'English left in copy' : null,
});
