import { describe, expect, it } from 'vitest';

import { drawPreference, languageGroup, orderByAffinity } from '../../src/modules/synthetic-bots/country-affinity.js';

const shares = { sameCountryShare: 0.6, sameLanguageShare: 0.25 };
const bots = [{ id: 'ge', country: 'GE' }, { id: 'cl', country: 'CL' }, { id: 'ar1', country: 'AR' }, { id: 'tr', country: null }, { id: 'ar2', country: 'ar' }];
const ids = (xs: { id: string }[]) => xs.map((x) => x.id);

describe('country affinity', () => {
  it('splits draws by the configured shares', () => {
    expect(drawPreference(0, shares)).toBe('country');
    expect(drawPreference(0.599, shares)).toBe('country');
    expect(drawPreference(0.6, shares)).toBe('language');
    expect(drawPreference(0.849, shares)).toBe('language');
    expect(drawPreference(0.85, shares)).toBe('any');
    expect(drawPreference(0.5, { sameCountryShare: 0, sameLanguageShare: 0 })).toBe('any');
  });

  it('orders same country, then language group, then the rest, keeping the incoming order inside each', () => {
    expect(ids(orderByAffinity(bots, 'AR', 'country'))).toEqual(['ar1', 'ar2', 'cl', 'ge', 'tr']);
    expect(ids(orderByAffinity(bots, 'ar', 'language'))).toEqual(['cl', 'ar1', 'ar2', 'ge', 'tr']);
    expect(ids(orderByAffinity(bots, 'AR', 'any'))).toEqual(ids(bots));
    expect(ids(orderByAffinity(bots, null, 'country'))).toEqual(ids(bots));
    expect(ids(orderByAffinity(bots, 'JP', 'country'))).toEqual(ids(bots));
  });

  it('groups countries by language', () => {
    expect(languageGroup('BR')).toBe(languageGroup('PT'));
    expect(languageGroup('MX')).toBe(languageGroup('ES'));
    expect(languageGroup('GE')).not.toBe(languageGroup('TR'));
    expect(languageGroup(null)).toBeNull();
  });
});
