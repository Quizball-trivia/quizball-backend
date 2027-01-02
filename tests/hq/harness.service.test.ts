import { beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

const repo = vi.hoisted(() => ({
  settings: vi.fn(),
  updateSettings: vi.fn(),
  setAccountEmail: vi.fn(),
  accounts: vi.fn(),
  queueNow: vi.fn(async () => ({ ready: '3', waiting: '2', next_at: null, claims_today: '10' })),
  agents: vi.fn(),
  classicHealth: vi.fn(),
  classicCap: vi.fn(),
  classicBar: vi.fn(),
  stageCounts: vi.fn(),
  jobCounts: vi.fn(),
  recentRuns: vi.fn(),
  recentEvents: vi.fn(),
  policies: vi.fn(),
  setPolicy: vi.fn(),
  officialReady: vi.fn(),
  todayTotals: vi.fn(),
  steering: vi.fn(),
  setSteering: vi.fn(),
  categoryExists: vi.fn(),
  categoryNames: vi.fn(),
  liveLast7d: vi.fn(),
  liveToday: vi.fn(),
  needsYou: vi.fn(),
  recentLive: vi.fn(),
  requests: vi.fn(),
  createRequest: vi.fn(),
  cancelRequest: vi.fn(),
  itemAction: vi.fn(),
  activeCategories: vi.fn(),
  contentEvents: vi.fn(),
  proposals: vi.fn(),
  asks: vi.fn(),
  createEvent: vi.fn(),
  claimAsk: vi.fn(),
  recordAskApplied: vi.fn(),
  gptGap: vi.fn(async () => ({ instead: 0, again: 0, objected: 0, checks: 0, oneMaker: 0 })),
  categoryMarkets: vi.fn(async () => [{ category_id: 'c1', market: 'uk', market_only: false }]),
  createProposal: vi.fn(async () => ({ id: 'p1', categoryId: 'c9', slug: 'dinamo-tbilisi' })),
  note: vi.fn(async () => undefined),
}));
const ideasMock = vi.hoisted(() => ({
  rows: vi.fn(async () => [] as unknown[]),
  scouting: vi.fn(async () => null as { market: string } | null),
  claim: vi.fn(),
  recordApplied: vi.fn(),
}));
type ActingMember = { is_founder: boolean; kind?: string; status?: string; name?: string };
const acting = vi.hoisted(() => ({ member: { is_founder: true, kind: 'human', status: 'active', name: 'Nika' } as ActingMember }));

const reader = vi.hoisted(() => ({ waiting: vi.fn(async () => [] as unknown[]), setAside: vi.fn(async () => ({ rows: [] as unknown[], total: 0, capped: false })), timedOut: vi.fn(async () => 0), notReady: vi.fn(async () => null as string | null), enable: vi.fn(async () => null as string | null) }));
vi.mock('../../src/modules/harness/harness.second-reader.js', async (orig) => ({ ...(await orig<object>()), secondReaderRepo: reader }));
vi.mock('../../src/modules/harness/harness.repo.js', async (orig) => ({ ...(await orig<object>()), harnessRepo: repo }));
vi.mock('../../src/modules/harness/harness.ideas.js', async (orig) => ({ ...(await orig<object>()), ideas: ideasMock }));
const engMock = vi.hoisted(() => ({ list: vi.fn(async () => ({ tasks: [] as unknown[] })), create: vi.fn(async () => ({ id: 't1', number: 1 })) }));
vi.mock('../../src/modules/harness/harness.engineering.js', async (orig) => ({ ...(await orig<object>()), engineering: engMock }));
vi.mock('../../src/modules/harness/harness.show.js', () => ({
  showPacks: { state: async () => ({ eventDate: '2027-01-04', episode: 307, showAt: '2027-01-04T18:00:00.000Z', loaded: false, loadedIsThisPack: false, pack: null }) },
}));
vi.mock('../../src/modules/harness/harness.runway.js', () => ({
  dailyRunway: vi.fn(async () => [{ key: 'dato-falso', label: 'Dato Falso', storedThrough: '2026-12-05', calendarEnds: '2026-12-05', endsOn: '2026-12-05', daysLeft: 9, limitedBy: 'both' }]),
}));
vi.mock('../../src/modules/hq/hq.service.js', () => ({
  hqService: { actingMember: vi.fn(async () => acting.member) },
  requireFounder: (me: { is_founder: boolean }, what: string) => {
    if (!me.is_founder) throw Object.assign(new Error(`Only the founder can ${what}.`), { name: 'AuthorizationError' });
  },
}));

const { harnessService } = await import('../../src/modules/harness/harness.service.js');
const { dailyRunway } = await import('../../src/modules/harness/harness.runway.js');

const NOW = new Date('2026-11-25T12:00:00Z');

describe('harness service (CMS Content tab)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    acting.member = { is_founder: true, kind: 'human', status: 'active', name: 'Nika' };
    repo.settings.mockResolvedValue({ paused: true, paused_reason: 'new', max_concurrent_runs: 3, daily_run_limit: 1500, updated_at: NOW });
    repo.accounts.mockResolvedValue([
      { id: 'claude-people', provider: 'claude', label: 'people', secret_ref: 'HARNESS_NEVER_USED', status: 'disabled', reserved_for_people: true, soft_pct: 90, state: 'ok', blocked_until: null, windows: {}, last_error: null, max_parallel: 2, running: '1', runs_today: '7' },
    ]);
    repo.agents.mockResolvedValue([
      { slug: 'question-maker', name: 'Question Maker', team: 'making', description: '', provider: 'claude', model: 'claude-opus-5-5', effort: null, primary_account: 'claude-premium-1', fallback_accounts: ['claude-premium-2'], status: 'active', runs_today: '4', cost_cents_today: '120', last_run_at: NOW },
    ]);
    repo.classicCap.mockResolvedValue(100);
    repo.classicHealth.mockResolvedValue([
      { category_id: 'c1', slug: 'manchester-united', views_30d: '12129', pool: '19', in_pipeline: '0', needed: '122', shortage: '103' },
      { category_id: 'c2', slug: 'world-cup', views_30d: '10046', pool: '921', in_pipeline: '0', needed: '101', shortage: '0' },
    ]);
    repo.stageCounts.mockResolvedValue([{ mode: 'classic', stage: 'approved', n: '8' }]);
    repo.jobCounts.mockResolvedValue([{ kind: 'make', status: 'queued', n: '2' }]);
    repo.recentRuns.mockResolvedValue([]);
    repo.recentEvents.mockResolvedValue([{ id: 7, type: 'item_stage', level: 'info', message: 'draft -> validated', item_id: 'i1', created_at: NOW }]);
    repo.policies.mockResolvedValue([
      { key: 'classic.release_status', value: 'draft', note: '', updated_at: NOW },
      { key: 'something.internal', value: 1, note: '', updated_at: NOW },
    ]);
    repo.todayTotals.mockResolvedValue({ runs: '12', cost_cents: '340', failed: '1' });
    repo.steering.mockResolvedValue([{ category_id: 'c1', priority: 'boost', direction: 'more 90s', updated_by: 'Tato', updated_at: NOW }]);
    repo.categoryNames.mockResolvedValue([{ id: 'c1', name: 'Manchester United' }]);
    repo.liveLast7d.mockResolvedValue([{ category_id: 'c1', n: '14' }]);
    repo.liveToday.mockResolvedValue(5);
    repo.needsYou.mockResolvedValue([
      { id: 'i9', category_id: 'c1', difficulty: 'hard', version: 6, revise_count: 2, updated_at: NOW,
        payload: { prompt: { en: 'Q?' }, options: [{ text: { en: 'A' }, is_correct: true }, { text: { en: 'B' }, is_correct: false }] },
        last_issues: [{ field: 'answer', problem: 'wrong year' }] },
    ]);
    repo.recentLive.mockResolvedValue([]);
    repo.requests.mockResolvedValue([]);
    repo.contentEvents.mockResolvedValue([]);
    repo.proposals.mockResolvedValue([]);
    repo.asks.mockResolvedValue([
      { id: 'a1', message: 'focus on Man U', asked_by: 'Tato', status: 'answered', reply: 'ok', error: null, applied_by: null, created_at: NOW, applied: [],
        actions: [{ type: 'priority', categoryId: '11111111-1111-4111-8111-111111111111', priority: 'boost' }, { type: 'nonsense' }] },
    ]);
    repo.activeCategories.mockResolvedValue([{ id: 'c1', name: 'Manchester United' }, { id: 'c7', name: 'Inter Miami' }]);
  });

  it('opens also when the slow counts cannot be read: with what was known before, else without them, and says which', async () => {
    repo.classicCap.mockResolvedValue(4711);
    vi.mocked(dailyRunway).mockRejectedValueOnce(new Error('canceling statement due to statement timeout'));
    repo.classicHealth.mockRejectedValueOnce(new Error('canceling statement due to statement timeout'));
    const o = await harnessService.overview();
    expect([o.classic.categories, o.today.live, o.notRead.map((p) => [p.key, p.at])]).toEqual([[], 5, [['health', null], ['runway', null]]]);
    const whole = await harnessService.overview();
    expect([whole.classic.categories.length, whole.runway.length, whole.notRead]).toEqual([2, 1, []]);
    // Ten minutes later neither is fresh any more.
    const later = Date.now() + 600_000;
    vi.useFakeTimers({ now: later, toFake: ['Date'] });
    try {
      repo.classicHealth.mockRejectedValueOnce(new Error('down'));
      const old = await harnessService.overview();
      expect([old.classic.categories.length, old.notRead.map((p) => p.key), Date.parse(old.notRead[0]!.at!) < later - 500_000]).toEqual([2, ['health'], true]);
    } finally { vi.useRealTimers(); }
  });

  it('keeps nothing of yesterday, and says when a number was really counted', async () => {
    repo.classicCap.mockResolvedValue(4712);
    const at = Date.parse('2027-03-10T02:50:00Z');
    vi.useFakeTimers({ now: at, toFake: ['Date'] });
    try {
      await harnessService.overview();
      // Half a minute later it comes out of the cache: that is no new count.
      vi.setSystemTime(at + 30_000);
      await harnessService.overview();
      vi.setSystemTime(at + 5 * 60_000 + 1);
      repo.classicHealth.mockRejectedValueOnce(new Error('down'));
      vi.mocked(dailyRunway).mockRejectedValueOnce(new Error('down'));
      const same = await harnessService.overview();
      expect(same.notRead.map((p) => [p.key, p.at])).toEqual([['health', new Date(at).toISOString()], ['runway', new Date(at).toISOString()]]);
      expect(same.runway).toHaveLength(1);
      // Counted again at 06:59, and 07:01 in Georgia is a new day.
      vi.setSystemTime(Date.parse('2027-03-10T02:59:00Z'));
      expect((await harnessService.overview()).notRead).toEqual([]);
      vi.setSystemTime(Date.parse('2027-03-10T03:01:00Z'));
      vi.mocked(dailyRunway).mockRejectedValueOnce(new Error('down'));
      const next = await harnessService.overview();
      expect([next.runway, next.notRead]).toEqual([[], [{ key: 'runway', name: 'how long the daily games last', at: null }]]);
    } finally { vi.useRealTimers(); }
  });

  it('refuses settings and policy changes from non-owners', async () => {
    acting.member = { is_founder: false };
    await expect(harnessService.updateSettings({ paused: false }, 'u2')).rejects.toThrow(/Only the founder/);
    await expect(harnessService.setPolicy('classic.release_status', 'published', 'u2')).rejects.toThrow(/Only the founder/);
    expect(repo.updateSettings).not.toHaveBeenCalled();
    expect(repo.setPolicy).not.toHaveBeenCalled();
  });

  it('lets an active team member set which login a subscription is', async () => {
    repo.setAccountEmail.mockResolvedValueOnce({ id: 'claude-premium-1', email: 'a@quizball.io' });
    await expect(harnessService.setSeatEmail('claude-premium-1', 'a@quizball.io', 'u1')).resolves.toEqual({ id: 'claude-premium-1', email: 'a@quizball.io' });
    expect(repo.setAccountEmail).toHaveBeenCalledWith('claude-premium-1', 'a@quizball.io');
    repo.setAccountEmail.mockResolvedValueOnce(null);
    await expect(harnessService.setSeatEmail('claude-nope', null, 'u1')).rejects.toThrow(/not found/);
    acting.member = { is_founder: false, kind: 'agent', status: 'active' };
    repo.setAccountEmail.mockClear();
    await expect(harnessService.setSeatEmail('claude-premium-1', null, 'u2')).rejects.toThrow(/Only active team members/);
    expect(repo.setAccountEmail).not.toHaveBeenCalled();
  });

  it('validates policy values before saving', async () => {
    repo.setPolicy.mockResolvedValue(true);
    await expect(harnessService.setPolicy('classic.release_status', 'live', 'u1')).rejects.toThrow(/Invalid value/);
    await expect(harnessService.setPolicy('classic.brief_size', 0, 'u1')).rejects.toThrow(/Invalid value/);
    expect(await harnessService.setPolicy('classic.release_status', 'published', 'u1')).toEqual({ key: 'classic.release_status', value: 'published' });
    expect(repo.setPolicy).toHaveBeenCalledWith('classic.release_status', 'published');
  });

  it('turns the agents to Kick Off only when what they write may enter it', async () => {
    repo.setPolicy.mockResolvedValue(true);
    repo.classicBar.mockResolvedValue(false);
    await expect(harnessService.setPolicy('classic.kick_off.on', true, 'u1')).rejects.toThrow(/nothing written would get into Kick Off/);
    expect(repo.setPolicy).not.toHaveBeenCalled();
    await harnessService.setPolicy('classic.kick_off.on', false, 'u1');
    repo.classicBar.mockResolvedValue(true);
    await harnessService.setPolicy('classic.kick_off.on', true, 'u1');
    expect(repo.setPolicy).toHaveBeenLastCalledWith('classic.kick_off.on', true);
  });

  it('asks for official matches in Played for Both only when the checked list is stored', async () => {
    repo.setPolicy.mockResolvedValue(true);
    repo.officialReady.mockResolvedValue(false);
    await expect(harnessService.setPolicy('days.shared-player.official', true, 'u1')).rejects.toThrow(/Load it first/);
    expect(repo.setPolicy).not.toHaveBeenCalled();
    repo.officialReady.mockResolvedValue(true);
    expect(await harnessService.setPolicy('days.shared-player.official', true, 'u1')).toEqual({ key: 'days.shared-player.official', value: true });
  });

  it('shows the whole gap of a category, not only what may be ordered today', async () => {
    repo.classicHealth.mockResolvedValue([{ category_id: 'c1', slug: 'moon', views_30d: '0', pool: '40', in_pipeline: '10', needed: '120', shortage: '20' }]);
    await harnessService.setPolicy('classic.brief_size', 10, 'u1').catch(() => undefined);
    const o = await harnessService.overview();
    expect(o.classic).toMatchObject({ totalShortage: 70, categories: [{ shortage: 70 }] });
  });

  it('shows who waits for the second reader, since when, timed out count, and what it set aside', async () => {
    const calm = await harnessService.overview();
    expect(calm.secondReader).toMatchObject({ on: false, waiting: 0, since: null, red: false, timedOut: 0, setAside: [], setAsideTotal: 0 });
    repo.policies.mockResolvedValue([
      { key: 'classic.release_status', value: 'draft', note: '', updated_at: NOW },
      { key: 'classic.second_reader.on', value: true, note: '', updated_at: NOW },
    ]);
    repo.classicCap.mockResolvedValue(99); // its own cache entry: the stock is kept per cap
    reader.waiting.mockResolvedValueOnce([{ category_id: 'c1', n: 3, since: new Date(Date.now() - 3_600_000) }]);
    reader.timedOut.mockResolvedValueOnce(2);
    reader.setAside.mockResolvedValueOnce({
      rows: [
        { id: 'i5', category_id: 'c1', difficulty: 'easy', version: 9, updated_at: NOW, payload: { prompt: { en: 'Q?' }, options: [] },
          last_issues: [{ code: 'second-reader', field: 'ka', problem: 'ka, refused by the second reader: another year' }, { field: 'tr', problem: 'clumsy' }] },
      ],
      total: 1,
      capped: false,
    });
    const o = await harnessService.overview();
    // c1 has 19 questions and needs 123 for 30 days.
    expect(o.secondReader).toMatchObject({ on: true, waiting: 3, red: true, late: false, timedOut: 2, short: ['Manchester United'], setAsideTotal: 1, setAsideCapped: false, setAside: [{ id: 'i5', version: 9, languages: ['ka', 'tr'], issues: [expect.stringContaining('another year'), 'clumsy'] }] });
  });

  it('the second reader is turned on atomically only when nothing is in the way, and always off', async () => {
    repo.setPolicy.mockResolvedValue(true);
    reader.enable.mockResolvedValueOnce('The Fact Checker has no model of Claude.');
    await expect(harnessService.setPolicy('classic.second_reader.on', true, 'u1')).rejects.toThrow(/no model of Claude/);
    await harnessService.setPolicy('classic.second_reader.on', true, 'u1');
    expect(reader.enable).toHaveBeenCalledTimes(2);
    await harnessService.setPolicy('classic.second_reader.on', false, 'u1');
    expect(repo.setPolicy).toHaveBeenCalledTimes(1);
  });

  describe('steering', () => {
    it('refuses steering from agents and archived members', async () => {
      acting.member = { is_founder: false, kind: 'agent', status: 'active', name: 'Bot' };
      await expect(harnessService.setSteering('c1', { priority: 'hold' }, 'u3')).rejects.toThrow(/active team members/);
      acting.member = { is_founder: false, kind: 'human', status: 'archived', name: 'Old' };
      await expect(harnessService.createRequest({ categoryId: 'c1', difficulty: 'easy', count: 5, topic: 'finals' }, 'u4')).rejects.toThrow(/active team members/);
      expect(repo.setSteering).not.toHaveBeenCalled();
      expect(repo.createRequest).not.toHaveBeenCalled();
    });

    it('orders questions for a real category only', async () => {
      repo.categoryExists.mockResolvedValue(false);
      await expect(harnessService.createRequest({ categoryId: 'c404', difficulty: 'easy', count: 5, topic: 'finals' }, 'u1')).rejects.toThrow(/Category not found/);
      repo.categoryExists.mockResolvedValue(true);
      repo.createRequest.mockResolvedValue('b1');
      await expect(harnessService.createRequest({ categoryId: 'c1', difficulty: 'hard', count: 20, topic: 'CL finals', deadline: '2026-12-10' }, 'u1')).resolves.toEqual({ id: 'b1' });
      expect(repo.createRequest).toHaveBeenCalledWith({ categoryId: 'c1', difficulty: 'hard', count: 20, topic: 'CL finals', deadline: '2026-12-10', by: 'Nika' });
    });

    it('says so when a question changed since it was opened', async () => {
      repo.itemAction.mockResolvedValue({ ok: false, reason: 'moved' });
      await expect(harnessService.itemAction('i9', { action: 'approve', version: 5, note: '' }, 'u1')).rejects.toThrow(/changed since you opened it/);
      repo.itemAction.mockResolvedValue({ ok: true, stage: 'retired' });
      await expect(harnessService.itemAction('i9', { action: 'flag', version: 6, note: 'wrong year' }, 'u1')).resolves.toEqual({ id: 'i9', stage: 'retired' });
      expect(repo.itemAction).toHaveBeenLastCalledWith({ itemId: 'i9', version: 6, action: 'flag', note: 'wrong year', by: 'Nika' });
    });
  });

  describe('Ask HQ', () => {
    const CAT = '11111111-1111-4111-8111-111111111111';
    it('refuses to put a category live before ranked can use it', async () => {
      repo.proposalGoLive = vi.fn().mockResolvedValue('missing_special');
      await expect(harnessService.proposalGoLive('p1', 'u1')).rejects.toThrow(/put-in-order and one clue-chain/);
      repo.proposalGoLive = vi.fn().mockResolvedValue('missing_mcq');
      await expect(harnessService.proposalGoLive('p1', 'u1')).rejects.toThrow(/multiple-choice/);
    });

    it('applies only the chosen, valid actions, once, through the same checks as the buttons', async () => {
      repo.claimAsk.mockResolvedValue({ actions: [
        { type: 'priority', categoryId: CAT, priority: 'hold' },
        { type: 'order', categoryId: CAT, difficulty: 'hard', count: 99, topic: 'too many' },
        { type: 'direction', categoryId: null, text: 'no injuries' },
      ] });
      repo.categoryExists.mockResolvedValue(true);
      repo.setSteering.mockResolvedValue({ category_id: CAT, priority: 'hold', direction: '', updated_at: NOW });
      repo.setPolicy.mockResolvedValue(true);
      const r = await harnessService.applyAsk('a1', [0, 1, 2, 2], 'u1');
      expect(r.results).toEqual([{ index: 0, ok: true }, { index: 1, ok: false, error: 'not a valid action' }, { index: 2, ok: true }]);
      expect(repo.setPolicy).toHaveBeenCalledWith('content.direction', 'no injuries');
      expect(repo.recordAskApplied).toHaveBeenCalledWith('a1', r.results);
      repo.claimAsk.mockResolvedValue(null);
      await expect(harnessService.applyAsk('a1', [0], 'u1')).rejects.toThrow(/already applied/);
    });
  });

  describe('markets and ideas', () => {
    const CAT = '11111111-1111-4111-8111-111111111111';
    const idea = (over: Record<string, unknown> = {}) => ({
      id: 'i1', number: 3, source: 'agent', agent_slug: 'market-scout', agent_name: 'Market Scout', created_by: null, market: 'ge', kind: 'category',
      title: 'A Dinamo Tbilisi category', detail: 'Georgia has no category of its own.', source_url: null, status: 'open', plan: null,
      actions: [{ type: 'category', name: 'Dinamo Tbilisi', why: 'The biggest Georgian club', target: 30 }, { type: 'priority', categoryId: CAT, priority: 'boost' }, { type: 'nonsense' }],
      applied: [], decided_by: null, refuse_reason: null, error: null, created_at: NOW, updated_at: NOW, ...over,
    });

    it('accepting does everything the idea proposes, for its market, once', async () => {
      ideasMock.claim.mockResolvedValueOnce({ number: 3, market: 'ge', actions: idea().actions });
      repo.categoryExists.mockResolvedValue(true);
      repo.setSteering.mockResolvedValue({ category_id: CAT, priority: 'boost', direction: '', updated_at: NOW });
      const r = await harnessService.acceptIdea('i1', 'u1');
      expect(repo.createProposal).toHaveBeenCalledWith({ name: 'Dinamo Tbilisi', why: 'The biggest Georgian club', target: 30, market: 'ge', by: 'Nika' });
      expect(r.results).toEqual([{ index: 0, ok: true }, { index: 1, ok: true }, { index: 2, ok: false, error: 'not a valid action' }]);
      // Recorded after every step, so a stop halfway still shows what was done.
      expect(ideasMock.recordApplied).toHaveBeenCalledTimes(3);
      expect(ideasMock.recordApplied).toHaveBeenLastCalledWith('i1', r.results);
      // Someone else was faster: nothing is applied twice.
      ideasMock.claim.mockResolvedValueOnce(null);
      await expect(harnessService.acceptIdea('i1', 'u1')).rejects.toThrow(/already accepted or refused/);
      expect(repo.createProposal).toHaveBeenCalledTimes(1);
    });

    it('an order from an idea keeps the country it is for, and tells the writers', async () => {
      ideasMock.claim.mockResolvedValueOnce({ number: 4, market: 'ar', actions: [{ type: 'order', categoryId: CAT, difficulty: 'easy', count: 5, topic: 'The moon league' }] });
      repo.categoryExists.mockResolvedValue(true);
      repo.createRequest.mockResolvedValue('b9');
      expect((await harnessService.acceptIdea('i2', 'u1')).results).toEqual([{ index: 0, ok: true }]);
      expect(repo.createRequest).toHaveBeenLastCalledWith({ categoryId: CAT, difficulty: 'easy', count: 5, topic: 'For players in Argentina: The moon league', market: 'ar', deadline: null, by: 'Nika' });
    });

    it('an idea that needs the game changed puts a task on the Engineering list, with the idea in the team\'s own words', async () => {
      const task = { type: 'engineering', title: 'A penalty shoot-out mode', what: 'Two players take turns answering; first to miss loses.', prompt: `Goal\n${'A new mode. '.repeat(6)}` };
      ideasMock.rows.mockResolvedValueOnce([idea({ actions: [task] })]);
      const o = await harnessService.overview();
      expect(o.ideas[0]!.actions[0]).toMatchObject({ valid: true, summary: 'Put a task on the Engineering list: A penalty shoot-out mode (built by hand by the engineers; no agent builds it and it has no date)' });

      ideasMock.claim.mockResolvedValueOnce({ number: 8, market: 'all', actions: [task], source: 'person', created_by: 'Tato', title: 'A penalty mode', detail: 'A penalty mode, like a shoot-out.' });
      const r = await harnessService.acceptIdea('i8', 'u1');
      expect(r.results).toEqual([{ index: 0, ok: true }]);
      expect(engMock.create).toHaveBeenCalledWith(
        { title: 'A penalty shoot-out mode', what: task.what, brief: task.prompt.trim(), by: 'Nika' },
        { ideaId: 'i8', number: 8, text: 'A penalty mode, like a shoot-out.', by: 'Tato' },
      );
      // The idea already has a task: the step is reported, nothing else breaks.
      ideasMock.claim.mockResolvedValueOnce({ number: 8, market: 'all', actions: [task], source: 'agent', created_by: null, title: 'T', detail: 'D' });
      engMock.create.mockRejectedValueOnce(new Error('This idea already has a task on the Engineering list.'));
      expect((await harnessService.acceptIdea('i8', 'u1')).results).toEqual([{ index: 0, ok: false, error: 'This idea already has a task on the Engineering list.' }]);
      expect(engMock.create).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ text: 'T\nD', by: null }));
    });
  });

  describe('second reader HQ queries (train-1d point 2)', () => {
    it('skips all three second-reader HQ queries while OFF, and caches them for 1 minute while ON', async () => {
      // OFF: zero DB calls to waiting / setAside / timedOut.
      repo.policies.mockResolvedValue([
        { key: 'classic.release_status', value: 'draft', note: '', updated_at: NOW },
        { key: 'classic.second_reader.on', value: false, note: '', updated_at: NOW },
      ]);
      const off = await harnessService.overview();
      expect(reader.waiting).not.toHaveBeenCalled();
      expect(reader.setAside).not.toHaveBeenCalled();
      expect(reader.timedOut).not.toHaveBeenCalled();
      expect(off.secondReader).toMatchObject({ on: false, waiting: 0, setAsideTotal: 0, setAsideCapped: false, setAside: [], timedOut: 0 });

      // ON: runs the three queries once and serves subsequent polls from the 1-minute shared cache.
      repo.policies.mockResolvedValue([
        { key: 'classic.release_status', value: 'draft', note: '', updated_at: NOW },
        { key: 'classic.second_reader.on', value: true, note: '', updated_at: NOW },
      ]);
      reader.setAside.mockResolvedValueOnce({ rows: [], total: 100, capped: true });
      reader.timedOut.mockResolvedValueOnce(4);
      const first = await harnessService.overview();
      const second = await harnessService.overview();
      expect(reader.waiting).toHaveBeenCalledTimes(1);
      expect(reader.setAside).toHaveBeenCalledTimes(1);
      expect(reader.timedOut).toHaveBeenCalledTimes(1);
      expect(first.secondReader).toMatchObject({ on: true, setAsideTotal: 100, setAsideCapped: true, timedOut: 4 });
      expect(second.secondReader).toMatchObject({ on: true, setAsideTotal: 100, setAsideCapped: true, timedOut: 4 });
    });
  });
});
