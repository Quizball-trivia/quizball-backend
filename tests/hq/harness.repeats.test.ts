import { describe, expect, it } from 'vitest';
import { countRepeats, countRepeatsAsync, type BankQuestion } from '../../src/modules/harness/harness.repeats.js';

const now = new Date('2026-12-29T12:00:00Z');
const daysAgo = (d: number) => new Date(now.getTime() - d * 24 * 3_600_000);

const q = (id: string, prompt: string, answer: string, dAgo: number): BankQuestion => ({
  id,
  prompt,
  answer,
  createdAt: daysAgo(dAgo),
});

describe('countRepeats', () => {
  it('flags genuine cross-category twins while rejecting answer-only matches, distinct-fact pairs, and distinct years', async () => {
    const bank: BankQuestion[] = [
      q('old-1', 'Which goalkeeper saved three penalties in the 1986 European Cup final shootout for Steaua Bucharest?', 'Helmuth Duckadam', 40),
      q('old-2', 'Which club won the 2018 UEFA Champions League final in Kyiv?', 'Real Madrid', 30),
      q('old-3', 'Who scored the winning goal in the 2014 World Cup final?', 'Mario Götze', 25),
      q('old-4', 'Which striker finished top scorer of Serie A in 2019-20 for Lazio?', 'Ciro Immobile', 20),
      q('old-5', 'Which midfielder won the 2018 Ballon d Or after Croatia reached the final?', 'Luka Modric', 15),
      q('old-6', 'Which manager guided Leicester City to the Premier League title in 2015-16?', 'Claudio Ranieri', 14),
      q('old-7', 'Which stadium hosted the 2005 Champions League final comeback in Istanbul?', 'Atatürk Olympic Stadium', 12),
      // Answer-only false-positive traps (same rare player answer, zero shared prompt words!)
      q('old-8', 'Which American goalkeeper made 16 saves against Belgium in the 2014 World Cup round of 16?', 'Tim Howard', 22),
      q('old-9', 'Which Brazilian goalkeeper scored over 130 career goals from free kicks and penalties for Sao Paulo?', 'Rogério Ceni', 18),
      // Template-only false-positive trap (same generic answer, unrelated club)
      q('old-10', 'In which year was Hull City founded?', '1904', 16),
      // Distinct-fact trap about the same event (different answers)
      q('old-11', 'What was the score in Eintracht Frankfurt 1959 German championship final?', '5-3 after extra time', 15),

      // New 1: genuine reworded repeat of old-1
      q('new-1', 'Who was the Steaua Bucharest goalkeeper who saved penalties in the 1986 European Cup final shootout?', 'Helmuth Duckadam', 2),
      // New 2: unrelated question whose answer is ALSO Tim Howard (must NOT be flagged!)
      q('new-2', 'Who kept goal for Everton for a decade after leaving Manchester United?', 'Tim Howard', 1),
      // New 3: unrelated question whose answer is ALSO Rogério Ceni (must NOT be flagged!)
      q('new-3', 'Who holds the all-time appearance record for Sao Paulo in competitive matches?', 'Rogério Ceni', 1),
      // New 4: different club with same founding year 1904 (must NOT be flagged!)
      q('new-4', 'In which year was Botafogo Football Club founded?', '1904', 1),
      // New 5: different fact about the same match (must NOT be flagged!)
      q('new-5', 'At which stadium did Eintracht Frankfurt win the 1959 German championship final?', 'Olympiastadion in Berlin', 1),
      // New 6: different year (2022 vs 2018, must NOT be flagged!)
      q('new-6', 'Which club won the 2022 UEFA Champions League final in Paris against Liverpool?', 'Real Madrid', 1),
    ];

    const syncRes = countRepeats(bank, now, 7);
    const asyncRes = await countRepeatsAsync(bank, now, 7);
    expect(asyncRes).toEqual(syncRes);
    expect(syncRes.checked).toBe(6);
    expect(syncRes.likelyRepeats).toBe(1);
    expect(syncRes.topPairs).toHaveLength(1);
    expect(syncRes.topPairs[0]).toMatchObject({ questionId: 'new-1', twinId: 'old-1', answer: 'Helmuth Duckadam' });
  });

  it('handles empty banks cleanly', async () => {
    expect(countRepeats([], now, 7)).toEqual({ windowDays: 7, checked: 0, likelyRepeats: 0, ratePct: 0, topPairs: [] });
    expect(await countRepeatsAsync([], now, 7)).toEqual({ windowDays: 7, checked: 0, likelyRepeats: 0, ratePct: 0, topPairs: [] });
  });
});
