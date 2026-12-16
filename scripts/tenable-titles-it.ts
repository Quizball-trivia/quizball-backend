#!/usr/bin/env npx tsx
import { runTenableTitles } from './tenable-locale-titles.js';
import { ITALIAN_CONTENT_RULES } from './italian-content-rules.js';

await runTenableTitles({
  locale: 'it',
  language: 'Italian',
  prompt: (titleMax, noteMax) => `${ITALIAN_CONTENT_RULES}
Translate these top-ten list titles and notes as an Italian football site would. Keep the ranking rule, ties, exceptions, dates and cutoffs exactly. Use capocannonieri, gol, presenze and assist as appropriate. Never use betting language. Each title must fit ${titleMax} characters, each note ${noteMax}. Keep null notes null. No tools.`,
});
