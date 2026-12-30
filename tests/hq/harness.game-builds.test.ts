import { describe, expect, it } from 'vitest';
import '../setup.js';

const { advance, branchOf, dispatchInputs, latestRuns, mergeKnown, mergePart, pullProblem, settle, stillBuilding } = await import('../../src/modules/harness/harness.game-builds.js');
type Github = import('../../src/modules/harness/harness.game-builds.js').Github;
type GameBuild = import('../../src/modules/harness/harness.game-changes.js').GameBuild;

const plan = { summary: 'Four lives in the daily game.', size: 'small' as const, changes: [{ area: 'server' as const, what: 'Lives go from 3 to 4.' }, { area: 'website' as const, what: 'The counter shows four.' }], risks: ['Scores rise.'], test: ['Give four wrong answers.'], questions: [] };
const T0 = Date.parse('2026-11-27T10:00:00Z');
const row = {
  id: 'c1', number: 12, game_key: 'tenable', title: 'Four  lives\ninstead of three', request: 'Give players four lives; keep "three" in rooms $(x).', source: 'person' as const, requested_by: 'Nika',
  status: 'building' as const, plan, error: null, decided_by: null, build_id: 'abcdef012345', build_started_at: new Date(T0).toISOString(), builds: {}, created_at: new Date(T0), updated_at: new Date(T0),
};
const SHA = 'a'.repeat(40);

/** A fake GitHub: answers by the first matching rule, and remembers what it was asked. */
function fake(rules: Array<[RegExp, { status: number; data?: unknown }]>) {
  const calls: string[] = [];
  const gh: Github = async (method, path) => {
    calls.push(`${method} ${path}`);
    const hit = rules.find(([re]) => re.test(`${method} ${path}`));
    return hit ? { status: hit[1].status, data: hit[1].data ?? null } : { status: 404, data: { message: 'Not Found' } };
  };
  return { gh, calls };
}
const ctx = (repo: 'web' | 'backend', now = T0 + 60_000) => ({ row, repo, now });

describe('building a game change', () => {
  it('sends the plan to the workflow as base64, with a one-line title', () => {
    const inputs = dispatchInputs(row, 'abcdef012345');
    expect(inputs).toMatchObject({ change_number: '12', build_id: 'abcdef012345', title: 'Four lives instead of three' });
    const brief = JSON.parse(Buffer.from(inputs.brief_b64, 'base64').toString('utf8'));
    expect(brief.request).toBe(row.request);
    expect(brief.game).toMatchObject({ key: 'tenable', name: 'Football Tenable' });
    expect(brief.plan.changes).toHaveLength(2);
    expect(branchOf(12)).toBe('hq/change-12');
  });

  it('settles the change from its parts', () => {
    expect(settle({ web: { state: 'ready' }, backend: { state: 'running' } }).status).toBe('building');
    expect(settle({ web: { state: 'ready' }, backend: { state: 'ready' } })).toEqual({ status: 'ready', error: null });
    // One part failed while the other still runs: wait, then fail with the part named.
    expect(settle({ web: { state: 'failed', error: 'The build stopped at "Check the code (tests)".' }, backend: { state: 'running' } }).status).toBe('building');
    expect(settle({ web: { state: 'failed', error: 'The build stopped at "Check the code (tests)".' }, backend: { state: 'ready' } })).toEqual({ status: 'failed', error: 'The website part: The build stopped at "Check the code (tests)".' });
    expect(settle({}).status).toBe('failed');
  });

  it('finds its run by the build id, and waits while it runs', async () => {
    const { gh } = fake([
      [/GET .*\/workflows\/hq-build-change\.yml\/runs/, { status: 200, data: { workflow_runs: [{ id: 5, display_title: 'HQ change 12 (ffffffffffff)', html_url: 'u5' }, { id: 7, display_title: 'HQ change 12 (abcdef012345)', html_url: 'https://github.com/run/7' }] } }],
      [/GET .*\/actions\/runs\/7$/, { status: 200, data: { status: 'in_progress', conclusion: null } }],
    ]);
    expect(await advance(gh, { state: 'starting' }, ctx('web'))).toEqual({ state: 'running', runId: 7, runUrl: 'https://github.com/run/7' });
  });

  it('opens the pull request into staging when the run succeeds', async () => {
    const posted: unknown[] = [];
    const calls: string[] = [];
    const gh: Github = async (method, path, body) => {
      calls.push(`${method} ${path}`);
      if (/\/actions\/runs\/7$/.test(path)) return { status: 200, data: { status: 'completed', conclusion: 'success' } };
      if (path.endsWith('/git/ref/heads/hq/change-12')) return { status: 200, data: { object: { sha: SHA } } };
      if (method === 'GET' && path.includes('/pulls?')) return { status: 200, data: [] };
      if (method === 'POST' && path.endsWith('/pulls')) { posted.push(body); return { status: 201, data: { number: 900, html_url: 'https://github.com/pr/900' } }; }
      return { status: 404, data: null };
    };
    const done = await advance(gh, { state: 'running', runId: 7, runUrl: 'u' }, ctx('web'));
    expect(done).toMatchObject({ state: 'ready', headSha: SHA, prNumber: 900, prUrl: 'https://github.com/pr/900' });
    expect(posted[0]).toMatchObject({ title: 'HQ change 12: Four lives instead of three', head: 'hq/change-12', base: 'staging' });
    expect(calls.find((c) => c.includes('/pulls?'))).toContain(encodeURIComponent('Quizball-trivia:hq/change-12'));
  });

  it('reuses the pull request a rebuild already has, and the one another instance just opened', async () => {
    const existing = fake([
      [/\/actions\/runs\/7$/, { status: 200, data: { status: 'completed', conclusion: 'success' } }],
      [/\/git\/ref\/heads\//, { status: 200, data: { object: { sha: SHA } } }],
      [/GET .*\/pulls\?/, { status: 200, data: [{ number: 41, html_url: 'p41' }] }],
    ]);
    expect(await advance(existing.gh, { state: 'running', runId: 7 }, ctx('backend'))).toMatchObject({ state: 'ready', prNumber: 41 });
    expect(existing.calls.some((c) => c.startsWith('POST'))).toBe(false);

    let lists = 0;
    const race: Github = async (method, path) => {
      if (/\/actions\/runs\/7$/.test(path)) return { status: 200, data: { status: 'completed', conclusion: 'success' } };
      if (path.includes('/git/ref/')) return { status: 200, data: { object: { sha: SHA } } };
      if (method === 'GET' && path.includes('/pulls?')) return { status: 200, data: lists++ === 0 ? [] : [{ number: 42, html_url: 'p42' }] };
      if (method === 'POST') return { status: 422, data: { message: 'A pull request already exists' } };
      return { status: 404, data: null };
    };
    expect(await advance(race, { state: 'running', runId: 7 }, ctx('backend'))).toMatchObject({ state: 'ready', prNumber: 42 });
  });

  it("finds the website's preview, not the host's dashboard", async () => {
    const status = (...urls: string[]) => ({ status: 200, data: urls.map((url) => ({ state: 'success', environment_url: url })) });
    const { gh } = fake([
      [/\/deployments\?sha=/, { status: 200, data: [{ id: 3, environment: 'web-previews / web-pr-900' }, { id: 4, environment: 'preview' }] }],
      [/\/deployments\/3\/statuses/, status('https://railway.com/project/p1?environmentId=e1')],
      [/\/deployments\/4\/statuses/, status('https://web-web-pr-901.up.railway.app', 'https://web-web-pr-900.up.railway.app')],
    ]);
    expect(await advance(gh, { state: 'ready', headSha: SHA, prNumber: 900 }, ctx('web'))).toMatchObject({ previewUrl: 'https://web-web-pr-900.up.railway.app' });
  });

  it('says where a failed run stopped', async () => {
    const { gh } = fake([
      [/\/actions\/runs\/7$/, { status: 200, data: { status: 'completed', conclusion: 'failure' } }],
      [/\/actions\/runs\/7\/jobs/, { status: 200, data: { jobs: [{ steps: [{ name: 'The agent writes the change', conclusion: 'success' }, { name: 'Check the code (tests)', conclusion: 'failure' }] }] } }],
    ]);
    expect(await advance(gh, { state: 'running', runId: 7 }, ctx('web'))).toMatchObject({ state: 'failed', error: 'The build stopped at "Check the code (tests)".' });
    const cancelled = fake([[/\/actions\/runs\/7$/, { status: 200, data: { status: 'completed', conclusion: 'cancelled' } }]]);
    expect(await advance(cancelled.gh, { state: 'running', runId: 7 }, ctx('web'))).toMatchObject({ state: 'failed', error: 'The build was cancelled.' });
  });

  it('judges the checks by the newest run of each workflow', () => {
    const runs = [
      { workflow_id: 1, run_number: 4, created_at: '2026-11-27T10:00:00Z', conclusion: 'cancelled' },
      { workflow_id: 1, run_number: 5, created_at: '2026-11-27T10:05:00Z', conclusion: 'success' },
      { workflow_id: 2, run_number: 9, created_at: '2026-11-27T10:01:00Z', conclusion: 'failure' },
    ];
    expect(latestRuns(runs).map((r) => [r.workflow_id, r.conclusion])).toEqual([[1, 'success'], [2, 'failure']]);
    expect(latestRuns([])).toEqual([]);
  });

  it('starts nothing more once the change was dropped or built again', () => {
    expect(stillBuilding({ build_id: 'abcdef012345', status: 'building' }, 'abcdef012345')).toBe(true);
    expect(stillBuilding({ build_id: 'abcdef012345', status: 'cancelled' }, 'abcdef012345')).toBe(false);
    expect(stillBuilding({ build_id: 'ffffffffffff', status: 'building' }, 'abcdef012345')).toBe(false);
    expect(stillBuilding(undefined, 'abcdef012345')).toBe(false);
  });

  it('counts a pull request as merged only when the approved code went into staging', () => {
    const good = { state: 'closed', merged: true, base: { ref: 'staging' }, head: { sha: SHA } };
    expect(pullProblem(good, SHA, 'server')).toBeNull();
    expect(pullProblem({ ...good, state: 'open', merged: false }, SHA, 'server')).toBeNull();
    expect(pullProblem({ ...good, base: { ref: 'main' } }, SHA, 'server')).toContain('merged on GitHub into "main", not into staging');
    expect(pullProblem({ ...good, head: { sha: 'b'.repeat(40) } }, SHA, 'server')).toContain('code other than what was built and approved');
    expect(pullProblem({ state: 'open', base: { ref: 'main' }, head: { sha: SHA } }, SHA, 'website')).toBe('The website pull request no longer goes into staging. Build it again.');
    expect(pullProblem({ state: 'open', base: { ref: 'staging' }, head: { sha: 'b'.repeat(40) } }, SHA, 'website')).toContain('code changed on GitHub');
    expect(pullProblem({ state: 'closed', merged: false, base: { ref: 'staging' }, head: { sha: SHA } }, SHA, 'website')).toBe('The website pull request was closed on GitHub.');
    expect(pullProblem(null, SHA, 'website')).toContain('closed');

    const unsure: GameBuild = { state: 'ready', headSha: SHA, prNumber: 4, mergeUnsure: true };
    // GitHub answered: the doubt is over either way.
    expect(mergeKnown(unsure, good, 'now')).toEqual({ state: 'ready', headSha: SHA, prNumber: 4, mergedAt: 'now' });
    expect(mergeKnown(unsure, { ...good, state: 'open', merged: false }, 'now')).toEqual({ state: 'ready', headSha: SHA, prNumber: 4 });
    expect(mergeKnown(unsure, { ...good, base: { ref: 'main' } }, 'now')).toEqual({ state: 'ready', headSha: SHA, prNumber: 4 });
  });

  describe('merging one part', () => {
    const ready: GameBuild = { state: 'ready', headSha: SHA, prNumber: 4, prUrl: 'p' };
    const open = { state: 'open', merged: false, base: { ref: 'staging' }, head: { sha: SHA } };
    const landed = { state: 'closed', merged: true, base: { ref: 'staging' }, head: { sha: SHA } };
    const green = { status: 200, data: { workflow_runs: [{ workflow_id: 1, run_number: 1, status: 'completed', conclusion: 'success' }] } };
    /** A fake GitHub whose pull request reads are answered in order (the last one repeats). */
    function github(pulls: Array<{ status: number; data?: unknown } | Error>, merge: { status: number; data?: unknown } | Error = { status: 200, data: { merged: true } }) {
      const calls: string[] = [];
      let read = 0;
      const gh: Github = async (method, path) => {
        calls.push(`${method} ${path}`);
        const answer = method === 'PUT' ? merge : path.includes('/actions/runs?') ? green : pulls[Math.min(read++, pulls.length - 1)]!;
        if (answer instanceof Error) throw answer;
        return { status: answer.status, data: answer.data ?? null };
      };
      return { gh, calls };
    }
    const at = () => 'now';

    it('looks again right before merging, and checks afterwards that it landed in staging', async () => {
      const g = github([{ status: 200, data: open }, { status: 200, data: open }, { status: 200, data: landed }]);
      expect(await mergePart(g.gh, ready, 'backend', at)).toEqual({ build: { ...ready, mergedAt: 'now' }, failure: null });
      expect(g.calls.map((c) => c.split(' ')[0])).toEqual(['GET', 'GET', 'GET', 'PUT', 'GET']);
    });

    it('does not merge a pull request that was pointed away from staging while the checks were read', async () => {
      const g = github([{ status: 200, data: open }, { status: 200, data: { ...open, base: { ref: 'main' } } }]);
      const res = await mergePart(g.gh, ready, 'backend', at);
      expect(res.failure).toBe('The server pull request no longer goes into staging. Build it again.');
      expect(res.build).toEqual(ready);
      expect(g.calls.some((c) => c.startsWith('PUT'))).toBe(false);
    });

    it('accepts a pull request someone already merged only with the approved code, in staging', async () => {
      const fine = github([{ status: 200, data: landed }]);
      expect(await mergePart(fine.gh, ready, 'backend', at)).toMatchObject({ build: { mergedAt: 'now' }, failure: null });
      expect(fine.calls).toHaveLength(1);
      for (const pull of [{ ...landed, base: { ref: 'main' } }, { ...landed, head: { sha: 'b'.repeat(40) } }]) {
        const elsewhere = github([{ status: 200, data: pull }]);
        const res = await mergePart(elsewhere.gh, ready, 'backend', at);
        expect(res.failure).toMatch(/someone has to look at it on GitHub/i);
        expect(res.misplaced).toBe(true);
        expect(res.build.mergedAt).toBeUndefined();
      }
    });

    it('remembers a merge it got no answer about, and settles it the next time by asking GitHub', async () => {
      // The merge call got no answer, or GitHub could not show the pull request afterwards: the outcome is unknown.
      const silent = github([{ status: 200, data: open }], new Error('timeout'));
      const first = await mergePart(silent.gh, ready, 'backend', at);
      expect(first.build).toEqual({ ...ready, mergeUnsure: true });
      expect(first.failure).toContain('could not find out whether it did');
      const blind = github([{ status: 200, data: open }, { status: 200, data: open }, { status: 502 }]);
      expect((await mergePart(blind.gh, ready, 'backend', at)).build.mergeUnsure).toBe(true);
      const crashed = github([{ status: 200, data: open }, { status: 200, data: open }, { status: 502 }], { status: 502 });
      expect((await mergePart(crashed.gh, ready, 'backend', at)).build.mergeUnsure).toBe(true);

      // Approving again: it had merged. Nothing is merged twice.
      const had = github([{ status: 200, data: landed }]);
      expect(await mergePart(had.gh, first.build, 'backend', at)).toMatchObject({ build: { ...ready, mergedAt: 'now' }, failure: null });
      expect((await mergePart(had.gh, first.build, 'backend', at)).build.mergeUnsure).toBeUndefined();
      expect(had.calls.some((c) => c.startsWith('PUT'))).toBe(false);
      // Approving again: it had not. The doubt is gone and the merge is done now.
      const hadNot = github([{ status: 200, data: open }, { status: 200, data: open }, { status: 200, data: landed }]);
      expect(await mergePart(hadNot.gh, first.build, 'backend', at)).toEqual({ build: { ...ready, mergedAt: 'now' }, failure: null });
      // GitHub still cannot be asked: the doubt stays.
      const still = github([{ status: 502 }]);
      expect((await mergePart(still.gh, first.build, 'backend', at)).build.mergeUnsure).toBe(true);
    });
  });
});
