import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  buildPersistentBotGeo,
  isoCountryDisplay,
  generateRankedAiGeo,
  generateRankedAiUsernameAvoiding,
  getAiNicknamePool,
} from '../../src/realtime/ai-ranked.constants.js';

describe('generateRankedAiUsernameAvoiding', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('can pick beaborjgali or leaborjgali when only seed-blocked names are in taken set', () => {
    const pool = getAiNicknamePool();
    const taken = new Set(
      pool
        .filter((name) => name !== 'beaborjgali' && name !== 'leaborjgali')
        .map((name) => name.toLowerCase())
    );

    const available = pool.filter((name) => !taken.has(name.toLowerCase()));
    expect(available).toEqual(expect.arrayContaining(['beaborjgali', 'leaborjgali']));

    vi.spyOn(Math, 'random').mockReturnValue(0);
    const firstPick = generateRankedAiUsernameAvoiding(taken);
    expect(available).toContain(firstPick);

    vi.spyOn(Math, 'random').mockReturnValue(0.999);
    const lastPick = generateRankedAiUsernameAvoiding(taken);
    expect(available).toContain(lastPick);
  });

  it('suffixes when every pool nickname is taken by real users', () => {
    const pool = getAiNicknamePool();
    const taken = new Set(pool.map((name) => name.toLowerCase()));

    vi.spyOn(Math, 'random').mockReturnValue(0);
    const username = generateRankedAiUsernameAvoiding(taken);
    expect(username).toMatch(/^.+_\d{4}$/);
    expect(pool.some((name) => username.startsWith(name))).toBe(true);
  });
});

describe('generateRankedAiGeo', () => {
  it('uses a supported player country instead of random worldwide geo', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);

    expect(generateRankedAiGeo('GE')).toMatchObject({
      city: 'Tbilisi',
      countryCode: 'GE',
      country: 'Georgia',
    });
    expect(generateRankedAiGeo('ma')).toMatchObject({
      city: 'Casablanca',
      countryCode: 'MA',
      country: 'Morocco',
    });
    expect(generateRankedAiGeo('United States')).toMatchObject({
      countryCode: 'US',
      country: 'USA',
    });
  });
});

describe('buildPersistentBotGeo', () => {
  it('names and flags a country missing from the curated pool from its ISO code', () => {
    const geo = buildPersistentBotGeo({ country: 'co', home_city: 'Medellín', home_lat: 6.25, home_lng: -75.56 });
    expect(geo).toMatchObject({ city: 'Medellín', country: 'Colombia', countryCode: 'CO', flag: '\u{1F1E8}\u{1F1F4}' });
    for (const code of ['CL', 'PE', 'VE', 'EC', 'UY']) {
      const g = buildPersistentBotGeo({ country: code, home_city: 'x', home_lat: 0, home_lng: 0 });
      expect(g.flag, code).toMatch(/^[\u{1F1E6}-\u{1F1FF}]{2}$/u);
      expect(g.country, code).not.toBe(code);
    }
  });

  it('keeps an empty flag for a code that is not a country', () => {
    expect(buildPersistentBotGeo({ country: 'ZZ', home_city: null, home_lat: null, home_lng: null }).flag).toBe('');
    expect(isoCountryDisplay('ZZ')).toBeNull();
    expect(isoCountryDisplay('EU')).toBeNull();
  });
});
