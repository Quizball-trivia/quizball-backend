import { beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

const h = vi.hoisted(() => ({ me: { name: 'Ada', kind: 'human', status: 'active', is_founder: false } as Record<string, unknown>, keep: vi.fn() }));
vi.mock('../../src/modules/hq/hq.service.js', async (real) => ({ ...(await real<object>()), hqService: { actingMember: async () => h.me } }));
vi.mock('../../src/modules/harness/harness.kick-off-copies.js', async (real) => ({ ...(await real<object>()), kickOffCopies: { keep: h.keep } }));
const { harnessService } = await import('../../src/modules/harness/harness.service.js');
const { keepCopyBodySchema } = await import('../../src/modules/harness/harness.kick-off-copies.js');
const body = { hash: 'a'.repeat(32), keep: true };

describe('who may decide about Kick Off’s copies', () => {
  beforeEach(() => { h.keep.mockReset().mockResolvedValue({ id: 'zq-1', kept: true }); });
  it('says what the server allows: the team keeps copies, founders switch the round', async () => {
    const may = (over: object) => { h.me = { name: 'Ada', kind: 'human', status: 'active', is_founder: false, ...over }; return harnessService.mayDecideCopies('u'); };
    expect([await may({}), await may({ is_founder: true }), await may({ status: 'archived' }), await may({ kind: 'agent' })]).toEqual([{ decide: true, switch: false }, { decide: true, switch: true }, { decide: false, switch: false }, { decide: false, switch: false }]);
    await expect(harnessService.keepCopy('zq-1', body, 'u')).rejects.toThrow('Only active team members');
    h.me = { name: 'Ada', kind: 'human', status: 'active', is_founder: false };
    await harnessService.keepCopy('zq-1', body, 'u');
    expect(h.keep).toHaveBeenCalledWith('zq-1', body, 'Ada');
    expect(h.keep).toHaveBeenCalledTimes(1);
  });
  it('takes no word without the version it is about', () => {
    expect([body, { keep: true }, { hash: 'x', keep: true }].map((b) => keepCopyBodySchema.safeParse(b).success)).toEqual([true, false, false]);
  });
});
