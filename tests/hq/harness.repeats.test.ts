import { describe, expect, it } from 'vitest';
import { countRepeats, type BankQuestion } from '../../src/modules/harness/harness.repeats.js';

const now = new Date('2026-12-29T12:00:00Z');
const daysAgo = (d: number) => new Date(now.getTime() - d * 24 * 3_600_000);

const q = (id: string, prompt: string, answer: string, dAgo: number): BankQuestion => ({
  id,
  prompt,
  answer,
  createdAt: daysAgo(dAgo),
});

describe('countRepeats', () => {
  it('flags cross-category twins with the same answer and high rare-word overlap, while ignoring distinct years', () => {
    const bank: BankQuestion[] = [
      q('old-1', 'Which goalkeeper saved three penalties in the 1986 European Cup final shootout for Steaua Bucharest?', 'Helmuth Duckadam', 40),
      q('old-2', 'Which club won the 2018 UEFA Champions League final in Kyiv?', 'Real Madrid', 30),
      q('old-3', 'Who scored the winning goal in the 2014 World Cup final?', 'Mario Götze', 25),
      q('old-4', 'Which striker finished top scorer of Serie A in 2019-20 for Lazio?', 'Ciro Immobile', 20),
      q('old-5', 'Which midfielder won the 2018 Ballon d Or after Croatia reached the final?', 'Luka Modric', 15),
      q('old-6', 'Which manager guided Leicester City to the Premier League title in 2015-16?', 'Claudio Ranieri', 14),
      q('old-7', 'Which stadium hosted the 2005 Champions League final comeback in Istanbul?', 'Atatürk Olympic Stadium', 12),
      // New question 1: obvious repeat of old-1 (reworded)
      q('new-1', 'Who was the Steaua Bucharest goalkeeper who saved penalties in the 1986 European Cup final shootout?', 'Helmuth Duckadam', 2),
      // New question 2: completely different topic
      q('new-2', 'Which Georgian winger signed for Napoli from Dinamo Batumi in 2022?', 'Khvicha Kvaratskhelia', 1),
      // New question 3: different year & different club/event (not a repeat)
      q('new-3', 'Which club won the 2022 UEFA Champions League final in Paris against Liverpool?', 'Real Madrid', 1),
    ];

    const res = countRepeats(bank, now, 7);
    expect(res.checked).toBe(3);
    expect(res.likelyRepeats).toBe(1);
    expect(res.ratePct).toBe(33.3);
    expect(res.topPairs).toHaveLength(1);
    expect(res.topPairs[0]).toMatchObject({ questionId: 'new-1', twinId: 'old-1', answer: 'Helmuth Duckadam' });
  });

  it('handles empty banks cleanly', () => {
    expect(countRepeats([], now, 7)).toEqual({ windowDays: 7, checked: 0, likelyRepeats: 0, ratePct: 0, topPairs: [] });
  });
});
