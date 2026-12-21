import { describe, expect, it } from 'vitest';
import {
  HUB_FOLDER_PATTERN,
  campaignQuizSearchConsoleService,
  campaignQuizSlugFromPageUrl,
} from '../../src/modules/campaign-quizzes/campaign-quiz-search-console.service.js';

describe('campaignQuizSearchConsoleService', () => {
  it('returns an explicit unconfigured state instead of fabricated metrics', async () => {
    await expect(campaignQuizSearchConsoleService.metrics()).resolves.toMatchObject({
      configured: false,
      reason: 'Search Console is not connected in this environment.',
      start_date: null,
      end_date: null,
      pages: [],
    });
  });

  it('attributes Italian search URLs to source quizzes, prioritizing the live registry', () => {
    const origin = 'https://quizball.io';
    const url = origin + '/it/quiz-calcio/quiz-inter/';
    expect(campaignQuizSlugFromPageUrl(url, origin)).toBe('inter-milan');
    expect(campaignQuizSlugFromPageUrl(url, origin, new Map([['it:quiz-inter', 'custom']]))).toBe('custom');
    expect(campaignQuizSlugFromPageUrl(origin + '/it/quiz-calcio/indovina-lo-stemma', origin)).toBe('club-badges');
    expect(campaignQuizSlugFromPageUrl(origin + '/fr/quiz-calcio/quiz-inter', origin)).toBeNull();
  });

  it('attributes Indonesian search URLs to source quizzes, prioritizing the live registry', () => {
    const origin = 'https://quizball.io';
    const url = origin + '/id/kuis-sepak-bola/kuis-inter-milan/';
    expect(campaignQuizSlugFromPageUrl(url, origin)).toBe('inter-milan');
    expect(campaignQuizSlugFromPageUrl(url, origin, new Map([['id:kuis-inter-milan', 'custom']]))).toBe('custom');
    expect(campaignQuizSlugFromPageUrl(origin + '/id/kuis-sepak-bola/tebak-logo-klub', origin)).toBe('club-badges');
    expect(campaignQuizSlugFromPageUrl(origin + '/fr/kuis-sepak-bola/kuis-inter-milan', origin)).toBeNull();
  });

  it('maps English and localized Spanish campaign URLs to the CMS slug', () => {
    const origin = 'https://quizball.io';

    expect(campaignQuizSlugFromPageUrl(
      'https://quizball.io/en/football-quiz/real-madrid',
      origin,
    )).toBe('real-madrid');
    expect(campaignQuizSlugFromPageUrl(
      'https://quizball.io/es/quiz-de-futbol/seleccion-argentina',
      origin,
    )).toBe('argentina');
    expect(campaignQuizSlugFromPageUrl(
      'https://quizball.io/es/quiz-de-futbol/escudos-de-futbol/',
      origin,
    )).toBe('club-badges');
  });

  it('maps localized Turkish campaign URLs to the CMS slug', () => {
    const origin = 'https://quizball.io';

    expect(campaignQuizSlugFromPageUrl('https://quizball.io/tr/futbol-bilgi-yarismasi/kariyerden-futbolcu-tahmin-etme', origin))
      .toBe('career-path');
    expect(campaignQuizSlugFromPageUrl('https://quizball.io/tr/futbol-bilgi-yarismasi/arsenal-testi/', origin))
      .toBe('arsenal');
    expect(campaignQuizSlugFromPageUrl('https://quizball.io/tr/futbol-bilgi-yarismasi/ispanya-milli-takimi-testi', origin))
      .toBe('spain');
    expect(campaignQuizSlugFromPageUrl('https://quizball.io/tr/futbol-oyunlari/arsenal-testi', origin)).toBeNull();
    expect(campaignQuizSlugFromPageUrl('https://quizball.io/ka/football-quiz/arsenal', origin)).toBe('arsenal');
  });

  it('ignores unrelated paths and foreign origins', () => {
    const origin = 'https://quizball.io';

    expect(campaignQuizSlugFromPageUrl('https://example.com/es/quiz-de-futbol/spain', origin))
      .toBeNull();
    expect(campaignQuizSlugFromPageUrl('https://quizball.io/es/store', origin)).toBeNull();
  });
});

it('attributes Arabic pages in raw and encoded Search Console results', () => {
  const origin = 'https://quizball.io';
  const folder = 'اختبار-كرة-القدم';
  for (const hub of [folder, encodeURIComponent(folder), encodeURIComponent(folder).toLowerCase()]) {
    const prefix = origin + '/ar/' + hub + '/';
    expect(new RegExp('/(' + HUB_FOLDER_PATTERN + ')/').test(prefix)).toBe(true);
    expect(campaignQuizSlugFromPageUrl(prefix + encodeURIComponent('اختبار-ميلان'), origin)).toBe('ac-milan');
    expect(campaignQuizSlugFromPageUrl(prefix + 'اختبار-milan', origin)).toBeNull();
    expect(campaignQuizSlugFromPageUrl(prefix + 'اختبار%2Fميلان', origin)).toBeNull();
  }
});
