import { expect, it } from 'vitest';
import { sharedTexts } from '../../src/core/shared-texts.js';

it('gives back an equal text, also an empty one, and keeps different ones apart', () => {
  const share = sharedTexts();
  expect(['ana', '', 'ANA', 'ana', '', 'aná'].map(share)).toEqual(['ana', '', 'ANA', 'ana', '', 'aná']);
});
