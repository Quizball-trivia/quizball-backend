// Read-only. Run from the linked backend checkout: node scripts/jwks-shadow-report.mjs <UTC start> <initial deployment UUID>
import { execFileSync } from 'node:child_process';
const [, , iso, first] = process.argv;
const start = Date.parse(iso);
if (!Number.isFinite(start) || !first) throw Error('Expected UTC start and initial deployment UUID');
const end = start + 86400000;
const railway = (...args) => execFileSync('railway', [...args, '-s', 'quizball-backend', '-e', 'production', '--json'],
  { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 60000 });
const deployments = JSON.parse(railway('deployment', 'list', '--limit', '250'));
const index = deployments.findIndex(d => d.id === first);
if (index < 0) throw Error('Initial production deployment missing');
const runs = new Map();
const warnings = [];
for (const d of deployments.slice(0, index + 1).reverse()) {
  if (Date.parse(d.createdAt) > end) continue;
  try {
    const lines = railway('logs', d.id, '-n', '5000', '-f', '"JWKS shadow totals"', '--since', iso)
      .trim().split('\n').filter(Boolean);
    if (lines.length >= 5000) warnings.push('Log limit reached for ' + d.id);
    let seen = false;
    for (const line of lines) {
      const row = JSON.parse(line);
      if (row.message !== 'JWKS shadow totals' || Number(row.windowStart) !== start || !row.run) continue;
      seen = true;
      const current = runs.get(row.run);
      if (!current || Date.parse(row.timestamp) >= Date.parse(current.timestamp)) {
        runs.set(row.run, { deploy: d.id.slice(0,8), replica: row.replica?.slice(0,8),
          timestamp: row.timestamp, counts: row.counts, pending: row.pending });
      }
    }
    if (!seen && ['SUCCESS', 'REMOVED'].includes(d.status)) warnings.push('No reports for ' + d.id);
  } catch { warnings.push('Cannot read ' + d.id); }
}
const totals = {};
for (const {counts, pending} of runs.values()) {
  for (const [k, v] of Object.entries({...counts, pending})) totals[k] = (totals[k] ?? 0) + Number(v);
}
const cutoff = Math.min(Date.now(), end) - 150000;
if ([...runs.values()].filter(r => Date.parse(r.timestamp) >= cutoff).length < 2) warnings.push('Fewer than two recent reports');
console.log(JSON.stringify({ start: iso, end: new Date(end).toISOString(), warnings, totals, runs: [...runs.values()] }, null, 2));
