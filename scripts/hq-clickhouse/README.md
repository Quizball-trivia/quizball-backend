# HQ board staging pilot

The existing authenticated board API serves 18 SEO, five Table Derby and 15 activity and conversion tiles from one private Storage object. The snapshot ID list is shared by the publisher and the API. No gameplay writes or ingestion handlers change. Other tiles, including the combined Derby and Quizball player count, still use their existing queries.

## Running the comparison

Use Node 20 or newer with the backend dependencies, an authenticated Railway CLI, and an SSH alias in HQ_SSH_HOST. The host must have the isolated qb-hq-pilot ClickHouse container (tested with 25.8, no network or exposed ports, two CPUs, 3 GiB of memory). The worker uses a single SSH session and temporary tables. It sends per-run numeric identity keys, tokenized labels, counts, timestamps, metrics and classification flags. Database credentials stay on the coordinator.

* Run `bash scripts/hq-clickhouse/fixture.sh` on macOS with PostgreSQL binaries on PATH to compare nonempty fixture data in a fresh private cluster against the same ClickHouse queries.
* Set HQ_STAGING_REF and HQ_RAILWAY_PROJECT to the staging Supabase reference and Railway project. Supply the Supabase CA with NODE_EXTRA_CA_CERTS if needed. The script checks the staging environment and pooler identity, uses one read-only transaction through port 6543 and closes it before SSH.
* Run `node --import tsx scripts/hq-clickhouse/stage.mjs --verify` for a one-time comparison against the original tile implementations. Add `--init --publish` to create the private bucket if absent, upload after parity, then verify a fresh read. Restrict bucket access to the service role. Check existing Storage policies before provisioning.
* On a trusted coordinator schedule the reviewed version every 120 seconds with only `--publish`. Keep a single publisher. The manual comparison runs 38 reference queries from the checkout and should stay out of the timer. A failed readback requires investigation because the write may have succeeded.
* After the first verified upload, set ANALYTICS_BOARD_SNAPSHOTS=true for the staging backend. Missing or corrupt snapshots never trigger a database refresh. The API retains its last known good copy, labels data older than five minutes, and reports an unavailable chart on cold start if storage is unreachable. A stopped coordinator leaves the private object intact. To roll back, unset the flag on staging and redeploy, then disable the timer.

This pilot rereads a bounded staging window (up to 10,000 qualifying events and 10,000 session samples, three seconds per statement). The source still classifies user agents and checks account exclusions. The Table Derby source has its own update interval. Do not use this loader on production. A production feed needs incremental ingestion, reconciliation for late commits, scoped credentials, and an always-on runner. No source retention changes are included.

## Production reader

The staging publisher cannot enable the production reader. Keep the production flag unset until an incremental producer has been verified against the source. In the production Supabase project, create the private bucket `hq-analytics-snapshots` and publish the complete board at its root as `board-v1.json`. The reader uses the fixed path `hq-analytics-snapshots/board-v1.json`. Restrict access to the service role.

The version 1 object requires two extra fields in production. Set `source` to `clickhouse-prod` and `fromDay` to the earliest complete Tbilisi day in YYYY-MM-DD format. It must cover at least the Tbilisi day of `computedAt` minus 90 days, inclusive. Use the ingestion watermark for `computedAt` so a delayed import remains visible. Never advance the watermark on a failed run or publish a partial backfill.

Enable with `ANALYTICS_BOARD_SNAPSHOTS=clickhouse-prod` only after checking a cold read, event reconciliation and subsequent refreshes. A failed read keeps the last timestamped result in memory. Unsetting the flag and redeploying restores the existing database queries. This setting only affects the listed tiles. It leaves the event writer and person timelines unchanged.
