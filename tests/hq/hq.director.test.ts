import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

// Service rules for the Executive Director: the founder overrides his
// decisions, a person's actions count as approval for 'act' agents, and the
// chat endpoints talk to the right rows. The repo is mocked; the SQL side is
// covered by hq.sql.integration.test.ts.
const h = vi.hoisted(() => {
  const NOW = new Date('2026-11-10T08:00:00Z');
  const human = {
    id: 'h1', slug: 'founder', kind: 'human', is_founder: true, user_id: 'u1', name: 'Founder', title: '', avatar: '🙂', color: 'slate',
    description: '', instructions: '', model: null, tools: [], autonomy: 'autonomous', runtime: 'none', status: 'active',
    department: 'leadership', max_turns: 25, tier: 'read', role: 'agent', effort: null, daily_run_limit: null,
    last_active_at: null, created_at: NOW, updated_at: NOW,
  };
  const director = {
    ...human, id: 'd1', slug: 'director', kind: 'agent', name: 'Executive Director', runtime: 'hq', role: 'director',
    model: 'claude-fable-5-2', effort: 'medium', open_tasks: 0, runs_today: 0, cost_today_cents: 0, current_task: null, last_run: null,
  };
  const task = (over: Record<string, unknown> = {}) => ({
    id: 't1', number: '7', title: 'Idea', body: '', status: 'proposed', priority: 2, assignee_id: 'a1', created_by_id: 'a1',
    parent_id: null, depth: 1, schedule_id: null, result: null, position: 1, attempts: 0, claimed_by: null, claimed_at: null,
    claim_token: null, kind: 'proposal', goal_id: null, proposal: { effort: 's' }, due_at: null, completed_at: null,
    created_at: NOW, updated_at: NOW, assignee: { id: 'a1', slug: 'growth', name: 'Growth', kind: 'agent', avatar: '🤖', color: 'slate' },
    created_by: null, assignee_runtime: 'hq', assignee_status: 'active', assignee_department: 'growth', message_count: 0,
    founder_approved_at: null, director_decision: null, director_note: null, decided_at: null, escalated_at: null,
    review_state: null, review_note: null, reviewed_at: null, reopen_count: 0, ...over,
  });
  const repo = {
    getMemberByUserId: vi.fn(async () => human),
    ensureHumanForUser: vi.fn(async () => human),
    getTask: vi.fn(async () => task()),
    transitionTask: vi.fn(async () => true),
    updateTask: vi.fn(async () => true),
    insertTask: vi.fn(async () => 't9'),
    insertEvent: vi.fn(async () => {}),
    getDirector: vi.fn(async () => director as unknown),
    chatState: vi.fn(async () => ({ queued: true, running: false })),
    listChat: vi.fn(async () => [] as unknown[]),
    sendChat: vi.fn(async () => ({ message_id: 5, task_id: 'c1' })),
    getMember: vi.fn(async () => ({ ...human, id: 'a1', kind: 'agent', runtime: 'hq' })),
    insertAgentWithStandup: vi.fn(async (p: Record<string, unknown>) => ({ ...director, ...p, id: 'n1', role: 'agent' })),
    getMemberWithStats: vi.fn(async () => director),
    submitBuild: vi.fn(async () => ({ id: 'b1' })),
    listBuilds: vi.fn(async () => [{
      id: 'b1', number: '3', title: 'New mode', kind: 'game_mode', repos: ['web'], status: 'submitted', spec: 'Spec', director_spec: null,
      director_note: null, created_at: NOW, decided_at: null, requested_by: 'Founder', job_id: null, job_number: null, job_stage: null,
      job_note: null, runs_used: null, run_limit: null, job_started_at: null, job_finished_at: null,
    }] as unknown[]),
  };
  return { repo, task, director, human, NOW };
});

vi.mock('../../src/modules/hq/hq.repo.js', () => ({ hqRepo: h.repo }));
vi.mock('../../src/modules/hq/hq.goals.repo.js', () => ({
  hqGoalsRepo: {},
  hqGoalsAnalyticsRepo: {},
  isUniqueViolation: () => false,
}));

const { hqService } = await import('../../src/modules/hq/hq.service.js');

const patchOf = () => h.repo.transitionTask.mock.calls.at(-1)![1] as Record<string, unknown>;
const guardOf = () => h.repo.transitionTask.mock.calls.at(-1)![2] as { statuses: string[] };

beforeEach(() => {
  vi.clearAllMocks();
  h.repo.getTask.mockImplementation(async () => h.task());
  h.repo.getDirector.mockImplementation(async () => h.director);
});

describe('founder overrides the director', () => {
  it('"Do it" works on an idea the director declined, and records the approval', async () => {
    h.repo.getTask.mockImplementation(async () => h.task({ status: 'cancelled', director_decision: 'declined' }));
    await hqService.acceptProposal('t1', {}, 'u1');
    expect(patchOf()).toMatchObject({ status: 'todo', escalated_at: null });
    expect(patchOf().founder_approved_at).toBeInstanceOf(Date);
    expect(guardOf().statuses).toEqual(['cancelled']);
  });

  it('"Do it" still refuses a cancelled idea nobody declined on the director\'s behalf', async () => {
    h.repo.getTask.mockImplementation(async () => h.task({ status: 'cancelled' }));
    await expect(hqService.acceptProposal('t1', {}, 'u1')).rejects.toThrow(/Only proposed ideas/);
  });

  it('"Not now" stops an idea the director approved, even while it runs', async () => {
    h.repo.getTask.mockImplementation(async () => h.task({ status: 'in_progress', director_decision: 'approved', claim_token: 'tok' }));
    await hqService.declineProposal('t1', { note: 'not this week' }, 'u1');
    expect(patchOf()).toMatchObject({ status: 'cancelled', claim_token: null });
    expect(guardOf().statuses).toEqual(['in_progress']);
  });
});

describe("a person's action is their approval", () => {
  it('creating a task and running one both approve it', async () => {
    h.repo.getTask.mockImplementation(async () => h.task({ status: 'todo', kind: 'task' }));
    await hqService.createTask({ title: 'Check the funnel' } as never, 'u1');
    expect(h.repo.insertTask.mock.calls[0][0]).toMatchObject({ founderApproved: true });

    h.repo.getTask.mockImplementation(async () => h.task({ status: 'blocked', kind: 'task' }));
    await hqService.runTask('t1', 'u1');
    expect(patchOf().founder_approved_at).toBeInstanceOf(Date);
  });
});

describe('only the founder authorises work', () => {
  const asAlfred = () => h.repo.getMemberByUserId.mockImplementation(async () => ({ ...h.human, id: 'h2', name: 'Alfred', is_founder: false }) as never);
  afterEach(() => h.repo.getMemberByUserId.mockImplementation(async () => h.human as never));

  it('refuses every approving, running and configuring action from anyone else', async () => {
    asAlfred();
    h.repo.getTask.mockImplementation(async () => h.task({ status: 'needs_approval', kind: 'task', escalated_at: h.NOW }));
    const refused = [
      () => hqService.approveTask('t1', {} as never, 'u2'),
      () => hqService.rejectTask('t1', { note: 'redo' } as never, 'u2'),
      () => hqService.runTask('t1', 'u2'),
      () => hqService.acceptProposal('t1', {} as never, 'u2'),
      () => hqService.declineProposal('t1', {} as never, 'u2'),
      () => hqService.resolveEscalation('t1', 'u2'),
      () => hqService.updateMember('a1', { status: 'active' } as never, 'u2'),
      () => hqService.createMember({ name: 'X' } as never, 'u2'),
      () => hqService.updateSettings({} as never, 'u2'),
    ];
    for (const call of refused) await expect(call()).rejects.toThrow(/Only the founder can/);
    expect(h.repo.transitionTask).not.toHaveBeenCalled();
  });

  it('lets anyone file a task (parked, unapproved) and chat, but not edit or move tasks', async () => {
    asAlfred();
    h.repo.getTask.mockImplementation(async () => h.task({ status: 'todo', kind: 'task' }));
    await hqService.createTask({ title: 'Build a new mode', status: 'todo', priority: 0 } as never, 'u2');
    expect(h.repo.insertTask.mock.calls[0][0]).toMatchObject({ founderApproved: false, status: 'backlog', priority: 1 });
    await expect(hqService.updateTask('t1', { title: 'Something else' } as never, 'u2')).rejects.toThrow(/Only the founder can change tasks/);
    await expect(hqService.updateTask('t1', { status: 'done' } as never, 'u2')).rejects.toThrow(/Only the founder can/);
    expect(h.repo.updateTask).not.toHaveBeenCalled();
    await expect(hqService.sendDirectorChat({ body: 'Please look at this' }, 'u2')).resolves.toBeDefined();
  });
});

describe('builds', () => {
  const as = (over: Record<string, unknown>) => h.repo.getMemberByUserId.mockImplementation(async () => ({ ...h.human, id: 'h2', name: 'Alfred', is_founder: false, ...over }) as never);
  afterEach(() => h.repo.getMemberByUserId.mockImplementation(async () => h.human as never));
  const body = { title: 'New mode', spec: 'Build a new mode with these rules…', kind: 'game_mode', repos: ['web'] } as never;

  it('the founder and an allowed teammate can ask; anyone else is told to use the chat', async () => {
    const view = await hqService.submitBuild(body, 'u1');
    expect(view).toMatchObject({ id: 'b1', number: 3, status: 'submitted', job: null });
    as({ can_request_builds: true });
    await expect(hqService.submitBuild(body, 'u2')).resolves.toBeDefined();
    as({ can_request_builds: false });
    await expect(hqService.submitBuild(body, 'u2')).rejects.toThrow(/Only the founder \(or someone the founder allowed\)/);
    expect(h.repo.submitBuild).toHaveBeenCalledTimes(2);
  });

  it("shows a job's Builder task, its draft PRs and what it has proven; a missing or malformed field stays empty", async () => {
    const row = (over: Record<string, unknown>) => ({
      id: 'b1', number: '3', title: 'New mode', kind: 'game_mode', repos: ['web'], status: 'approved', spec: 'Spec', director_spec: null,
      director_note: null, created_at: h.NOW, decided_at: h.NOW, requested_by: 'Founder', job_id: 'j1', job_number: '1', job_stage: 'published',
      job_note: 'Ready', runs_used: 4, run_limit: 40, job_started_at: h.NOW, job_finished_at: h.NOW, job_task_id: 't5',
      job_prs: [{ repo: 'web', url: 'https://github.com/Quizball-trivia/web/pull/1' }, { repo: 'cms', url: 'javascript:alert(1)' }, null],
      job_red_green: true, job_reviews: 2, job_playtests: 1, ...over,
    });
    h.repo.listBuilds.mockResolvedValueOnce([row({}), row({ id: 'b2', job_prs: null, job_red_green: null, job_reviews: null, job_playtests: null, job_task_id: null })]);
    const [published, bare] = (await hqService.listBuilds('u1')).items;
    expect(published.job).toMatchObject({
      taskId: 't5', prs: [{ repo: 'web', url: 'https://github.com/Quizball-trivia/web/pull/1' }], proof: { redGreen: true, reviews: 2, playtests: 1 },
    });
    expect(bare.job).toMatchObject({ taskId: null, prs: [], proof: { redGreen: false, reviews: 0, playtests: 0 } });
  });

  it('a Builder task is never edited, run or sent back by hand', async () => {
    h.repo.getTask.mockImplementation(async () => h.task({ status: 'in_progress', kind: 'task', assignee_runtime: 'hq_code' }));
    await expect(hqService.updateTask('t1', { status: 'cancelled' } as never, 'u1')).rejects.toThrow(/This is a build/);
    await expect(hqService.runTask('t1', 'u1')).rejects.toThrow(/This is a build/);
    await expect(hqService.rejectTask('t1', { note: 'x' } as never, 'u1')).rejects.toThrow(/This is a build/);
  });
});

describe('hardening', () => {
  it("hiring an agent keeps its tier and limits", async () => {
    await hqService.createMember(
      { slug: 'shipper', name: 'Shipper', instructions: 'Ship.', tier: 'act', effort: 'high', dailyRunLimit: 5, maxRunCents: 300 } as never,
      'u1',
    );
    expect(h.repo.insertAgentWithStandup.mock.calls[0][0]).toMatchObject({ tier: 'act', effort: 'high', dailyRunLimit: 5, maxRunCents: 300 });
  });

  it('handling queued work the director assigned to an agent that changes things approves it', async () => {
    h.repo.getTask.mockImplementation(async () => h.task({ kind: 'task', status: 'todo', escalated_at: h.NOW }));
    await hqService.resolveEscalation('t1', 'u1');
    expect(patchOf()).toMatchObject({ escalated_at: null });
    expect(patchOf().founder_approved_at).toBeInstanceOf(Date);
  });
});
