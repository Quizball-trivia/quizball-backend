import { describe, expect, it } from 'vitest';
import { withFeeSource } from '../../src/modules/questions/fee-source.js';
import { aproximadoRoomEngine } from '../../src/modules/room/games/aproximado/aproximado.room.js';

// Invented transfers only: the repository is public.
describe('a transfer fee question names its source', () => {
  it('after the words for the fee, in every language', () => {
    expect(withFeeSource('fee', 'Transfer fee: Taro Velmar → Ostra, 20/21?')).toBe('Transfer fee (Transfermarkt): Taro Velmar → Ostra, 20/21?');
    expect(withFeeSource('fee', 'Indemnité de transfert : Taro Velmar → Ostra, 20/21 ?')).toBe('Indemnité de transfert (Transfermarkt) : Taro Velmar → Ostra, 20/21 ?');
    expect(withFeeSource('fee', 'How much did Ostra pay?')).toBe('How much did Ostra pay? (Transfermarkt)');
  });
  it('once, and only for fees', () => {
    expect(withFeeSource('fee', 'Transfer fee (Transfermarkt): Taro Velmar?')).toBe('Transfer fee (Transfermarkt): Taro Velmar?');
    expect(withFeeSource('goals', 'League goals: Taro Velmar?')).toBe('League goals: Taro Velmar?');
  });
  it('in a match, for every seat', () => {
    const text = (t: string) => ({ en: t, es: t, ka: t, tr: t });
    const content = { questions: Array.from({ length: 10 }, (_, i) => ({ id: `q${i}`, kind: 'fee', prompt: text('Transfer fee: Taro Velmar?'), unit: text('€M'), precision: 0, exactWithin: 0, value: 20, difficulty: 'easy' })) } as never;
    const state = aproximadoRoomEngine.start(2, content, 0, { locales: ['en', 'en'], russianVersion: null } as never);
    expect((aproximadoRoomEngine.view(state, content, 0, 'en') as { question: { prompt: string } }).question.prompt).toBe('Transfer fee (Transfermarkt): Taro Velmar?');
  });
});
