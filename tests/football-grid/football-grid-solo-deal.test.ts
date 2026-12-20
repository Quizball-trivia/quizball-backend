import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ select: vi.fn(), view: vi.fn(async (id: string) => ({ boardId: id })) }));
vi.mock('../../src/modules/football-grid/football-grid.repo.js', () => ({
  footballGridRepo: { selectSoloBoardId: mocks.select, getBoardView: mocks.view },
}));

import { footballGridSoloService } from '../../src/modules/football-grid/football-grid-solo.service.js';

describe('solo Tic Tac Toe dealing', () => {
  beforeEach(() => vi.clearAllMocks());

  it('a chosen difficulty with no checked board left deals a checked board of the usual mix, never an unchecked one', async () => {
    mocks.select.mockImplementation(async (input: { profile: string; allowUnjudged?: boolean }) => (
      input.allowUnjudged ? 'unchecked' : input.profile === 'gentle' ? 'checked' : null
    ));
    await expect(footballGridSoloService.dealBoard({ theme: 'european', difficulty: 'hard', excludeBoardIds: [] })).resolves.toEqual({ boardId: 'checked' });
    expect(mocks.select).not.toHaveBeenCalledWith(expect.objectContaining({ allowUnjudged: true }));
  });

  it('an unchecked board only when no checked board exists at all', async () => {
    mocks.select.mockImplementation(async (input: { allowUnjudged?: boolean }) => (input.allowUnjudged ? 'unchecked' : null));
    await expect(footballGridSoloService.dealBoard({ theme: 'south-america', difficulty: 'hard', excludeBoardIds: ['b1'] })).resolves.toEqual({ boardId: 'unchecked' });
    expect(mocks.select).toHaveBeenLastCalledWith(expect.objectContaining({ allowUnjudged: true }));
  });

  it('the last resort tries the requested pack before the European one', async () => {
    mocks.select.mockImplementation(async (input: { theme: string; allowUnjudged?: boolean }) => (input.allowUnjudged && input.theme === 'brazil' ? 'brazil-unchecked' : null));
    await expect(footballGridSoloService.dealBoard({ theme: 'brazil', difficulty: null, excludeBoardIds: [] })).resolves.toEqual({ boardId: 'brazil-unchecked' });
  });
});
