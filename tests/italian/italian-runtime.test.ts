import { describe, expect, it } from 'vitest';
import {
  CAMPAIGN_QUIZ_LOCALES, QUESTION_GATED_LOCALES, hasEdition, judgedLocales,
} from '../../src/modules/campaign-quizzes/campaign-quizzes.editions.js';
import { ROOM_LOCALES } from '../../src/modules/room/room.types.js';
import { termLabelSchema } from '../../src/modules/room/games/codenames/codenames.rules.js';
import { isClueBlocked } from '../../src/modules/room/games/codenames/codenames.moderation.js';
import { CX_LOCALES, textIn } from '../../src/modules/room/games/conexiones/conexiones.rules.js';
import { DF_LOCALES, pick } from '../../src/modules/room/games/dato-falso/dato-falso.rules.js';
import { D501_LOCALES } from '../../src/modules/darts501/darts501.content.js';
import { TENABLE_LOCALES } from '../../src/modules/tenable/tenable.content.js';
import { formatFigure } from '../../src/modules/tenable/tenable.figures.js';
import { l10n } from '../../src/modules/room/games/football-race/football-race.rules.js';
import { RACE_ITALIAN } from '../../src/modules/room/games/football-race/football-race.it.js';
import { RACE_FRENCH } from '../../src/modules/room/games/football-race/football-race.fr.js';
import { withAllDictionaryKeywords } from '../../src/modules/room/games/football-race/football-race.russian.js';
import { buildMatcher } from '../../src/modules/sky-shot/sky-shot.match.js';
import { skyShotAnswerSchema, LOCALES } from '../../src/modules/sky-shot/sky-shot.rules.js';
import { EMAIL_COPY, singleLanguageEmail } from '../../src/modules/retention-email/email-copy.js';
import { qualifiedContent, wlEmailFor } from '../../src/modules/weekend-league/wl-notifications.js';
import { STRIPE_CHECKOUT_LOCALE, WITHDRAWAL_WAIVER_TEXT } from '../../src/modules/store/real-money.js';

describe('Italian locale', () => {
  it('is present exactly once in each game registry', () => {
    for (const locales of [CAMPAIGN_QUIZ_LOCALES, ROOM_LOCALES, CX_LOCALES, DF_LOCALES, D501_LOCALES, TENABLE_LOCALES, LOCALES]) {
      expect(locales.filter((locale) => locale === 'it')).toHaveLength(1);
    }
  });

  it('requires full campaign copy and questions, while allowing source pages without an Italian edition', () => {
    const page = { locale_mode: 'en_only' as const, it_h1: 'Italia', it_seo_title: 'Quiz Italia', it_meta_description: 'Gioca ora', title: 'Italy' };
    expect(hasEdition(page, 'it')).toBe(false);
    expect(hasEdition({ ...page, it_title: 'Italia' }, 'it')).toBe(true);
    expect(QUESTION_GATED_LOCALES.has('it')).toBe(true);
    expect(judgedLocales(() => false)).not.toContain('it');
    expect(judgedLocales((locale) => locale === 'it')).toContain('it');
  });

  it('honours Italian and keeps English fallback for older packs', () => {
    const base = { en: 'Italy', es: 'Italia', ka: 'იტალია', tr: 'İtalya', ru: 'Италия' };
    for (const get of [textIn, pick]) {
      expect(get(base, 'it')).toBe('Italy');
      expect(get({ ...base, it: 'Italia' }, 'it')).toBe('Italia');
    }
    expect(termLabelSchema.parse({ ...base, it: 'Italia' }).it).toBe('Italia');
    expect(isClueBlocked('vaffanculo!')).toBe(true);
    expect(isClueBlocked('Roberto Baggio')).toBe(false);
  });

  it('keeps the score and accepts Italian and original Sky Shot spellings', () => {
    const answer = skyShotAnswerSchema.parse({ id: 'a', name: { en: 'England', it: 'Inghilterra' }, tier: 3 });
    const match = buildMatcher([answer], false);
    expect(match.find('INGHILTERRA')).toBe(0);
    expect(match.find('England')).toBe(0);
    expect(answer.tier).toBe(3);
  });

  it('localizes Tenable units and decimals', () => {
    expect(formatFigure({ value: 1, unit: 'apps' }, 'it')).toBe('1 presenza');
    expect(formatFigure({ value: 25, unit: 'apps' }, 'it')).toBe('25 presenze');
    expect(formatFigure({ value: 12.5, unit: 'eur_m' }, 'it')).toBe('12,5 mln €');
  });

  it('covers the complete race dictionary and preserves scores, years and player names', () => {
    for (const key of ['text', 'keywords'] as const) {
      expect(Object.keys(RACE_ITALIAN[key]).sort()).toEqual(Object.keys(RACE_FRENCH[key]).sort());
      expect(Object.values(RACE_ITALIAN[key]).every((v) => v.trim())).toBe(true);
    }
    expect(l10n({ en: '7–0 vs England · 2024', es: '' }, 'it')).toBe('7–0 contro Inghilterra · 2024');
    expect(l10n({ en: 'Andrea Pirlo', es: '' }, 'it')).toBe('Andrea Pirlo');
    expect(l10n({ en: 'World Cup', es: '', it: 'Coppa del Mondo' }, 'it')).toBe('Coppa del Mondo');
    expect(withAllDictionaryKeywords({ en: 'Most wins', es: '' }, 'wins')).toContain('successi');
  });

  it('preserves placeholders and the actual dates in Italian emails', () => {
    expect(singleLanguageEmail('it-IT')).toBe('it');
    expect(EMAIL_COPY.it.wl.bodyNeeds).toContain('{qp}');
    const final = qualifiedContent(Date.parse('2026-10-11T20:05:00Z'), 600_000);
    const mail = wlEmailFor(final, 'it');
    expect(mail.subject).toContain('domenica 23:55 – lunedì 00:05');
    expect(mail.html).toContain('Gioca');
    expect(mail.html).not.toContain(final.bodyEn);
  });

  it('keeps checkout and its notice in the requested language', () => {
    expect(STRIPE_CHECKOUT_LOCALE.it).toBe('it');
    expect(WITHDRAWAL_WAIVER_TEXT.it).toContain('diritto di recesso di 14 giorni');
  });
});
