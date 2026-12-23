import { normalizeAnswer as dailyAnswer } from '../../src/modules/daily-challenges/verified/answer-matching.js';
import { normalizeAnswer as possessionAnswer } from '../../src/realtime/possession-answer-matching.js';
import { describe, expect, it } from 'vitest';
import {
  CAMPAIGN_QUIZ_LOCALES, QUESTION_GATED_LOCALES, hasEdition, judgedLocales,
} from '../../src/modules/campaign-quizzes/campaign-quizzes.editions.js';
import { ROOM_LOCALES } from '../../src/modules/room/room.types.js';
import { termLabelSchema } from '../../src/modules/room/games/codenames/codenames.rules.js';

import { CX_LOCALES, textIn } from '../../src/modules/room/games/conexiones/conexiones.rules.js';
import { DF_LOCALES, pick } from '../../src/modules/room/games/dato-falso/dato-falso.rules.js';
import { D501_LOCALES } from '../../src/modules/darts501/darts501.content.js';
import { TENABLE_LOCALES } from '../../src/modules/tenable/tenable.content.js';
import { formatFigure } from '../../src/modules/tenable/tenable.figures.js';

import { RACE_ARABIC } from '../../src/modules/room/games/football-race/football-race.ar.js';
import { RACE_FRENCH } from '../../src/modules/room/games/football-race/football-race.fr.js';

import { buildMatcher } from '../../src/modules/sky-shot/sky-shot.match.js';
import { skyShotAnswerSchema, LOCALES } from '../../src/modules/sky-shot/sky-shot.rules.js';
import { EMAIL_COPY, singleLanguageEmail } from '../../src/modules/retention-email/email-copy.js';
import { qualifiedContent, wlEmailFor } from '../../src/modules/weekend-league/wl-notifications.js';
import { STRIPE_CHECKOUT_LOCALE, WITHDRAWAL_WAIVER_TEXT } from '../../src/modules/store/real-money.js';

import { nameProblem } from '../../src/modules/minuto/minuto.goal.js';
import { normalizeAnswerString } from '../../src/modules/daily-challenges/answer-normalize.js';
import { resolveSquadSpinAnswer } from '../../src/modules/squad-spin/squad-spin.resolver.js';
import { normalizeFootballGridAnswer } from '../../src/modules/football-grid/football-grid.answer-resolver.js';
import { buildArabicIndex, buildUniverse } from '../../src/modules/footballers/footballers.universe.js';
import { judgingUniverse } from '../../src/modules/footballers/footballers.overlay.js';
import { buildDirectory, withArabic } from '../../src/modules/tenable/tenable.identify.js';
import { shownName } from '../../src/modules/tenable/tenable.names.js';

describe('Arabic locale', () => {
  it('is present exactly once in each game registry', () => {
    for (const locales of [CAMPAIGN_QUIZ_LOCALES, ROOM_LOCALES, CX_LOCALES, DF_LOCALES, D501_LOCALES, TENABLE_LOCALES, LOCALES]) {
      expect(locales.filter((locale) => locale === 'ar')).toHaveLength(1);
    }
  });

  it('requires full campaign copy and questions, while allowing source pages without an Arabic edition', () => {
    const page = { locale_mode: 'en_only' as const, ar_h1: 'إيطاليا', ar_seo_title: 'اختبار إيطاليا', ar_meta_description: 'العب الآن', title: 'Italy' };
    expect(hasEdition(page, 'ar')).toBe(false);
    expect(hasEdition({ ...page, ar_title: 'إيطاليا' }, 'ar')).toBe(true);
    expect(QUESTION_GATED_LOCALES.has('ar')).toBe(true);
    expect(judgedLocales(() => false)).not.toContain('ar');
    expect(judgedLocales((locale) => locale === 'ar')).toContain('ar');
  });

  it('honours Arabic and keeps English fallback for older packs', () => {
    const base = { en: 'Italy', es: 'إيطاليا', ka: 'იტალია', tr: 'İtalya', ru: 'Италия' };
    for (const get of [textIn, pick]) {
      expect(get(base, 'ar')).toBe('Italy');
      expect(get({ ...base, ar: 'إيطاليا' }, 'ar')).toBe('إيطاليا');
    }
    expect(termLabelSchema.parse({ ...base, ar: 'إيطاليا' }).ar).toBe('إيطاليا');
  });
  it('normalizes keyboard variants without losing distinguishing consonants', () => {
    for (const normalize of [normalizeAnswerString, normalizeFootballGridAnswer, dailyAnswer, possessionAnswer]) {
      expect(normalize('إِبْرَاهِيـم ١۲')).toBe('ابراهيم 12');
      expect(normalize('کریم')).toBe(normalize('كريم'));
      expect(normalize('نادي')).not.toBe(normalize('بادي'));
    }
    const player = { id: '1', name_en: 'Mohamed Salah', name_ar: 'محمد صلاح' };
    for (const text of ['مُحَمَّد صَلاح', 'صـلاح', 'Salah']) {
      expect(resolveSquadSpinAnswer(text, [], [player], null).playerId).toBe('1');
    }
  });

  it('keeps both names playable with Arabic chain letters', () => {
    const common = { pid: '1', fame: 99, aliases: [] };
    const en = buildUniverse('r', [{ ...common, name: 'Mohamed Salah', game: 'Salah' }]);
    const ar = buildArabicIndex('ar-v1', [{ ...common, name: 'محمد صلاح', game: 'صلاح' }]);
    const view = judgingUniverse(en, null, 'arabic', null, ar);
    expect(view.named('صـلاح')).toContain('1');
    expect(view.named('Salah')).toContain('1');
    expect(view.starts('1')).toContain('ص');
    expect(view.last('1')).toBe('ح');
    expect(view.player('1')?.game).toBe('صلاح');
  });

  it('suggests and judges Arabic club names and still accepts Latin answers', () => {
    const common = { eid: '1', fame: 99, aliases: [], qualifier: null };
    const latin = buildDirectory('club','r',[{ ...common, name:'Arsenal', known:'Arsenal' }]);
    const ar = buildDirectory('club','r',[{ ...common, name:'أرسنال', known:'أرسنال' }],'arabic');
    const joined = withArabic(latin, ar);
    expect(shownName(joined,'1','ar')).toBe('أرسنال');
    expect(joined.identify('ارسنال')).toEqual(joined.identify('Arsenal'));
    expect(joined.suggest('أرس', 3)[0]?.eid).toBe('1');
  });

  it('catches both written and numeric minute spoilers', () => {
    for (const text of ['ميسي في الدَّقيقة الرابعة', 'ميسي بالدقيقة الرابعة', 'ميسي للدقيقة 4', 'ميسي في دقيقته الأولى', 'ميسي في رابع دقائقها', 'ميسي ٤′', 'Messi menit keempat']) expect(nameProblem(text)).not.toBeNull();
    expect(nameProblem('ليونيل ميسي')).toBeNull();
  });

  it('accepts Arabic and Latin Sky Shot spellings', () => {
    const answer = skyShotAnswerSchema.parse({ id: 'a', name: { en: 'England', ar: 'إنجلترا' }, tier: 3 });
    const match = buildMatcher([answer], false);
    expect(match.find('انجلترا')).toBe(0);
    expect(match.find('England')).toBe(0);
  });

  it('uses Arabic dual and plural forms, Western digits and actual local event times', () => {
    expect(formatFigure({ value: 2, unit: 'goals' }, 'ar')).toBe('هدفان');
    expect(formatFigure({ value: 3, unit: 'apps' }, 'ar')).toBe('3 مباريات');
    expect(formatFigure({ value: 25, unit: 'apps' }, 'ar')).toBe('25 مباراة');
    expect(singleLanguageEmail('ar-SA')).toBe('ar');
    expect(EMAIL_COPY.ar.wl.bodyNeeds).toContain('{qp}');
    const mail = wlEmailFor(qualifiedContent(Date.parse('2026-10-11T20:05:00Z'), 600_000), 'ar');
    expect(mail.subject).toContain('الأحد 23:55 – الاثنين 00:05');
    expect(mail.html).toContain('dir="rtl"');
    expect(STRIPE_CHECKOUT_LOCALE.ar).toBe('auto');
    expect(WITHDRAWAL_WAIVER_TEXT.ar).toContain('14');
  });

  it('covers the race dictionary', () => {
    for (const key of ['text', 'keywords'] as const) {
      expect(Object.keys(RACE_ARABIC[key]).sort()).toEqual(Object.keys(RACE_FRENCH[key]).sort());
      expect(Object.values(RACE_ARABIC[key]).every((v) => v.trim())).toBe(true);
    }
  });
});
