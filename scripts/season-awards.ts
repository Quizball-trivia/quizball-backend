/**
 * Season awards (docs/season3/SEASON2-AWARDS-BUILD-PLAN.md v2), run by hand per environment, after the season's
 * legacy reset has completed. Each step refuses out of order:
 *
 *   npx tsx scripts/season-awards.ts preview --season 2 [--exclude ids.txt]   # who would get what + digest; writes nothing
 *   npx tsx scripts/season-awards.ts freeze  --season 2 [--exclude ids.txt]   # stores the result once; prints it + digest
 *   npx tsx scripts/season-awards.ts approve --season 2 --digest <hex>        # the owner's sign-off of that printed list
 *   npx tsx scripts/season-awards.ts grant   --season 2 [--limit 2000] [--concurrency 4] [--rate 10]   # winners first; resumable; rate = members/s
 *   npx tsx scripts/season-awards.ts publish --season 2                       # the recap opens now, for 14 days
 *
 * --exclude: a file of member ids (one per line, # comments) left out of every individual award and the team — the
 * owner's list (team accounts, a duplicate account). Kept outside the repository. Reads DATABASE_URL (never a :6543
 * transaction pooler). Run off-peak: preview and freeze read the whole season.
 * Give it every SEASON3_* setting of the environment: without SEASON3_UNLOCKS_ENABLED the grants announce old rewards.
 */
import { readFileSync } from 'node:fs';
import { sql } from '../src/db/index.js';
import {
  SeasonAwardsRefused, approveSeason, formatResult, freezeSeason, grantSeason, previewSeason, publishSeason,
} from '../src/modules/season-awards/season-awards.service.js';

const USAGE = 'Usage: season-awards.ts <preview|freeze|approve|grant|publish> --season <n> [--exclude <file>] [--digest <hex>] [--limit <n>] [--concurrency <n>] [--rate <members/s>]';

function args(argv: string[]) {
  const [command, ...rest] = argv;
  const opts = new Map<string, string>();
  for (let i = 0; i < rest.length; i++) {
    const m = /^--(season|exclude|digest|limit|concurrency|rate)$/.exec(rest[i]!);
    const value = rest[i + 1];
    if (!m || value === undefined || value.startsWith('--')) throw new SeasonAwardsRefused('not_frozen', `Refused: bad argument "${rest[i]}". ${USAGE}`);
    if (opts.has(m[1]!)) throw new SeasonAwardsRefused('not_frozen', `Refused: --${m[1]} given twice`);
    opts.set(m[1]!, value);
    i++;
  }
  const season = Number(opts.get('season'));
  if (!['preview', 'freeze', 'approve', 'grant', 'publish'].includes(command ?? '') || !Number.isInteger(season) || season < 2) {
    throw new SeasonAwardsRefused('not_frozen', `Refused: ${USAGE}`);
  }
  const limit = opts.has('limit') ? Number(opts.get('limit')) : undefined;
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) throw new SeasonAwardsRefused('not_frozen', 'Refused: --limit needs a whole number of at least 1');
  const excluded = opts.has('exclude')
    ? readFileSync(opts.get('exclude')!, 'utf8').split('\n').map((l) => l.replace(/#.*/, '').trim().toLowerCase()).filter(Boolean)
    : [];
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  if (excluded.some((id) => !UUID.test(id))) throw new SeasonAwardsRefused('not_frozen', 'Refused: --exclude must list member ids (uuid), one per line');
  const concurrency = opts.has('concurrency') ? Number(opts.get('concurrency')) : undefined;
  if (concurrency !== undefined && (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8)) throw new SeasonAwardsRefused('not_frozen', 'Refused: --concurrency needs a whole number from 1 to 8');
  const rate = opts.has('rate') ? Number(opts.get('rate')) : undefined;
  if (rate !== undefined && (!Number.isFinite(rate) || rate <= 0 || rate > 200)) throw new SeasonAwardsRefused('not_frozen', 'Refused: --rate needs members per second, above 0 and at most 200');
  return { command: command!, season, digest: opts.get('digest'), limit, concurrency, rate, excluded };
}

async function main(): Promise<void> {
  if (/:6543\//.test(process.env.DATABASE_URL ?? '')) throw new Error('Use a direct or session connection, not the :6543 transaction pooler');
  const a = args(process.argv.slice(2));
  if (a.command === 'preview' || a.command === 'freeze') {
    const { result, digest } = a.command === 'preview' ? await previewSeason(a.season, a.excluded) : await freezeSeason(a.season, a.excluded);
    console.log(await formatResult(result, digest));
    console.log(a.command === 'preview' ? '\nPreview only: nothing written.' : `\nFrozen. After checking the list: approve --season ${a.season} --digest ${digest}`);
  } else if (a.command === 'approve') {
    if (!a.digest) throw new SeasonAwardsRefused('digest', 'Refused: --digest is required');
    await approveSeason(a.season, a.digest);
    console.log(`Season ${a.season} approved.`);
  } else if (a.command === 'grant') {
    const r = await grantSeason(a.season, { ...(a.limit ? { limit: a.limit } : {}), ...(a.concurrency ? { concurrency: a.concurrency } : {}), ...(a.rate ? { rate: a.rate } : {}), log: (l) => console.log(l) });
    console.log(`Granted ${r.granted}, skipped ${r.skipped} (became ineligible mid-run), left out ${r.ineligible} (no longer eligible), remaining ${r.remaining}.${r.completed ? ' Complete.' : ' Run again to continue.'}`);
  } else {
    const r = await publishSeason(a.season);
    console.log(`Published: the recap shows from ${r.opensAt.toISOString()} until ${r.closesAt.toISOString()}.`);
  }
}

main()
  .catch((error) => {
    if (error instanceof SeasonAwardsRefused) {
      console.error(error.message);
      process.exitCode = 2;
    } else {
      console.error(error);
      process.exitCode = 1;
    }
  })
  .finally(() => sql.end());
