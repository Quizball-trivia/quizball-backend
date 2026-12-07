import { describe, expect, it } from 'vitest';
import {
  isSupportedIsoCountryCode,
  normalizeCountryCode,
  normalizeSupportedCountryCode,
} from '../../src/core/country.js';

describe('persisted country codes', () => {
  it('normalizes case and whitespace only for supported codes', () => {
    expect(normalizeSupportedCountryCode(' ge ')).toBe('GE');
    expect(normalizeSupportedCountryCode('us')).toBe('US');
    expect(normalizeSupportedCountryCode('ZZ')).toBeNull();
    expect(normalizeSupportedCountryCode('Georgia')).toBeNull();
  });

  it('keeps friendly-name handling display-only and rejects unknown two-letter values', () => {
    expect(normalizeCountryCode('Georgia')).toBe('GE');
    expect(normalizeCountryCode('GEO')).toBe('GE');
    expect(normalizeCountryCode('ZZ')).toBeNull();
    expect(isSupportedIsoCountryCode('GE')).toBe(true);
    expect(isSupportedIsoCountryCode('ZZ')).toBe(false);
  });
});
