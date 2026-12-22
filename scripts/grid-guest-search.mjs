import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

function github(path) {
  return JSON.parse(execFileSync('gh', ['api', `repos/${process.env.GITHUB_REPOSITORY}/${path}`], {
    encoding: 'utf8', timeout: 20_000,
  }));
}

export async function checkGuestSearch(branch, sha, api = github, wait = delay) {
  if (!['staging', 'main'].includes(branch) || !/^[a-f0-9]{40}$/.test(sha ?? '')) {
    throw new Error('Expected staging or main and the full backend commit SHA');
  }
  const host = branch === 'staging' ? 'api-staging.quizball.io' : 'api.quizball.io';
  // Railway includes the environment in target_url even for generic pending and failure messages.
  const environmentId = branch === 'staging'
    ? '8eb31d59-ff31-4fee-9468-a747b8d29de4'
    : '94f8b811-f383-4782-ad10-bfed29316dc5';
  const deadline = Date.now() + 600_000;
  while (true) {
    // The same SHA can be deployed to both environments. GitHub's combined
    // status hides earlier entries with the same context, so read the history.
    const statuses = api(`commits/${sha}/statuses?per_page=100`);
    const latest = statuses.find(s => s.creator?.login === 'railway-app[bot]' &&
      s.context === 'Quizball - quizball-backend' &&
      URL.canParse(s.target_url) &&
      new URL(s.target_url).searchParams.get('environmentId') === environmentId);
    if (api(`git/ref/heads/${branch}`).object.sha !== sha) {
      console.log(`Skipping superseded ${branch} deployment. No guest request sent.`);
      return;
    }
    if (latest?.state === 'success') {
      if (latest.description !== `Success - ${host}`) throw new Error('Unexpected Railway deployment host');
      break;
    }
    if (latest && latest.state !== 'pending') throw new Error(`Railway deployment: ${latest.state}`);
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for Railway to deploy ${sha} to ${host}`);
    await wait(15_000);
  }

  const res = await fetch(`https://${host}/api/v1/football-grid/suggest?q=mes&locale=en`, {
    signal: AbortSignal.timeout(12_000), redirect: 'error', credentials: 'omit', cache: 'no-store',
  });
  if (res.status !== 200) throw new Error(`Guest search returned HTTP ${res.status}. No retry.`);
  const { items } = await res.json();
  if (!Array.isArray(items) || !items.length || items.length > 6 ||
      !items.every(item => typeof item?.id === 'string' && item.id.trim() &&
        typeof item.nameEn === 'string' && item.nameEn.trim())) {
    throw new Error('Expected one to six footballer suggestions');
  }
  console.log(host, sha.slice(0, 8), 'guest search HTTP 200, suggestions:', items.length);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await checkGuestSearch(process.env.GITHUB_REF_NAME, process.env.GITHUB_SHA);
}
