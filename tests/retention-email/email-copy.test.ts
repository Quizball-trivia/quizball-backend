import { describe, expect, it } from 'vitest';
import { singleLanguageEmail } from '../../src/modules/retention-email/email-copy.js';

describe('email copy', () => {
  it('keeps Georgian, English and unknown readers on the two-language email', () => {
    for (const preferred of ['en', 'ka', 'EN-us', 'xx', '', null, undefined]) expect(singleLanguageEmail(preferred)).toBeNull();
  });
});
