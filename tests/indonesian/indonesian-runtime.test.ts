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
import { RACE_INDONESIAN } from '../../src/modules/room/games/football-race/football-race.id.js';
import { RACE_FRENCH } from '../../src/modules/room/games/football-race/football-race.fr.js';
import { withAllDictionaryKeywords } from '../../src/modules/room/games/football-race/football-race.russian.js';
import { buildMatcher } from '../../src/modules/sky-shot/sky-shot.match.js';
import { skyShotAnswerSchema, LOCALES } from '../../src/modules/sky-shot/sky-shot.rules.js';
import { EMAIL_COPY, singleLanguageEmail } from '../../src/modules/retention-email/email-copy.js';
import { qualifiedContent, wlEmailFor } from '../../src/modules/weekend-league/wl-notifications.js';
import { STRIPE_CHECKOUT_LOCALE, WITHDRAWAL_WAIVER_TEXT } from '../../src/modules/store/real-money.js';

describe('Indonesian locale', () => {
  it('is present exactly once in each game registry', () => {
    for (const locales of [CAMPAIGN_QUIZ_LOCALES, ROOM_LOCALES, CX_LOCALES, DF_LOCALES, D501_LOCALES, TENABLE_LOCALES, LOCALES]) {
      expect(locales.filter((locale) => locale === 'id')).toHaveLength(1);
    }
  });

  it('requires full campaign copy and questions, while allowing source pages without an Indonesian edition', () => {
    const page = { locale_mode: 'en_only' as const, id_h1: 'Italia', id_seo_title: 'Kuis Italia', id_meta_description: 'Main sekarang', title: 'Italy' };
    expect(hasEdition(page, 'id')).toBe(false);
    expect(hasEdition({ ...page, id_title: 'Italia' }, 'id')).toBe(true);
    expect(QUESTION_GATED_LOCALES.has('id')).toBe(true);
    expect(judgedLocales(() => false)).not.toContain('id');
    expect(judgedLocales((locale) => locale === 'id')).toContain('id');
  });

  it('honours Indonesian and keeps English fallback for older packs', () => {
    const base = { en: 'Italy', es: 'Italia', ka: 'იტალია', tr: 'İtalya', ru: 'Италия' };
    for (const get of [textIn, pick]) {
      expect(get(base, 'id')).toBe('Italy');
      expect(get({ ...base, id: 'Italia' }, 'id')).toBe('Italia');
    }
    expect(termLabelSchema.parse({ ...base, id: 'Italia' }).id).toBe('Italia');
    expect(isClueBlocked('bangsat!')).toBe(true);
    expect(isClueBlocked('Roberto Baggio')).toBe(false);
  });

  it('keeps the score and accepts Indonesian and original Sky Shot spellings', () => {
    const answer = skyShotAnswerSchema.parse({ id: 'a', name: { en: 'England', id: 'Inggris' }, tier: 3 });
    const match = buildMatcher([answer], false);
    expect(match.find('INGGRIS')).toBe(0);
    expect(match.find('England')).toBe(0);
    expect(answer.tier).toBe(3);
  });

  it('localizes Tenable units and decimals', () => {
    expect(formatFigure({ value: 1, unit: 'apps' }, 'id')).toBe('1 penampilan');
    expect(formatFigure({ value: 25, unit: 'apps' }, 'id')).toBe('25 penampilan');
    expect(formatFigure({ value: 12.5, unit: 'eur_m' }, 'id')).toBe('12,5 juta €');
  });

  it('covers the complete race dictionary and preserves scores, years and player names', () => {
    for (const key of ['text', 'keywords'] as const) {
      expect(Object.keys(RACE_INDONESIAN[key]).sort()).toEqual(Object.keys(RACE_FRENCH[key]).sort());
      expect(Object.values(RACE_INDONESIAN[key]).every((v) => v.trim())).toBe(true);
    }
    expect(l10n({ en: '7–0 vs England · 2024', es: '' }, 'id')).toBe('7–0 melawan Inggris · 2024');
    expect(l10n({ en: 'Andrea Pirlo', es: '' }, 'id')).toBe('Andrea Pirlo');
    expect(l10n({ en: 'World Cup', es: '', id: 'Piala Dunia' }, 'id')).toBe('Piala Dunia');
    expect(withAllDictionaryKeywords({ en: 'Most wins', es: '' }, 'wins')).toContain('menang');
  });

  it('preserves placeholders and the actual dates in Indonesian emails', () => {
    expect(singleLanguageEmail('id-ID')).toBe('id');
    expect(EMAIL_COPY.id.wl.bodyNeeds).toContain('{qp}');
    const final = qualifiedContent(Date.parse('2026-10-11T20:05:00Z'), 600_000);
    const mail = wlEmailFor(final, 'id');
    expect(mail.subject).toContain('Minggu 23:55 – Senin 00:05');
    expect(mail.html).toContain('Main');
    expect(mail.html).not.toContain(final.bodyEn);
  });

  it('keeps checkout and its notice in the requested language', () => {
    expect(STRIPE_CHECKOUT_LOCALE.id).toBe('id');
    expect(WITHDRAWAL_WAIVER_TEXT.id).toContain('membatalkan pembelian dalam 14 hari');
  });
});
