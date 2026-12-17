# Production safety for language releases

Read this before planning a new locale, a translation backfill or a campaign republish. A successful deployment and a clean translation audit do not establish that production can absorb the import. These are operator checks. The current scripts do not enforce them automatically.

## Release checklist

1. **Rehearse on staging.** Use production-sized batches and representative gameplay traffic. Record the release SHA, expected counts, backup location, restart procedure and normal ranges for request latency, queue depth, connection headroom, lock waits, CPU and disk I/O. Check each backend replica separately. Agree on pause thresholds from the healthy baseline and existing alerts before starting.
2. **Separate backend deployment from imports.** Schedule distinct low-traffic windows. Stagger heavy startup loaders and workers where possible. Verify migrations and wait for both replicas to finish warming up. Exercise matchmaking and live gameplay. Defer writes if either replica stalls, logs arrive late or metrics have not returned to baseline.
3. **Start with one small batch.** Use one writer. Snapshot the affected data, check for concurrent edits and commit small transactions with bounded lock and statement timeouts. Record batch IDs, timestamps and row counts. Read back the first batch and check replica health before continuing. Pace later batches and verification reads. Monitor vacuum activity and I/O during and after the import.
4. **Publish campaign pages separately.** Verify the actual lock scope on staging first. In the December 17 implementation, `scripts/campaign-quiz-edition.ts` selects all eligible published pages with `FOR UPDATE` and only then filters by `--slugs` in JavaScript. Smaller slug lists alone still lock all eligible pages. Before the next bulk publish, restrict the SQL query to the current batch before locking, preserve source and question-set checks, and commit each batch separately. Confirm an unrelated page can be edited concurrently. Do not replay the single-transaction 90-page publish.
5. **Pause on degradation.** Stop starting batches if an alarm fires, the DB queue grows, lock waits or latency exceed the agreed limits, either replica times out, or monitoring becomes unreliable. Record the last confirmed commit and inspect both replicas and the database. After a disconnect, verify stored values against the reviewed package before retrying. Resume only missing rows after sustained recovery, starting with a small batch. Avoid a blanket rollback based on timing alone.
6. **Verify before exposing the locale.** Compare published questions, clues, game data and pages with the reviewed package. Check for missing fields and duplicate answers. Confirm stable gameplay on both replicas before web launch. Verify public URLs, canonicals, reciprocal language links and sitemap after launch. Record any untested paths.

## Arabic staging rehearsal

Keep production offline. For Arabic, the questions, games and goal choreography importers stop after one transaction by default. Exit code 2 signals remaining work. Check stored values, locks and replica health before raising `--max-transactions` (up to 1000). Use `touch scripts/.snapshots/PAUSE-AR` to stop these three importers before the next transaction. Check the database before clearing it. Investigate any connection error before restarting. Never run concurrent writers. The page publisher now requires an explicit list of at most five slugs per write and limits row locks in SQL.

## Indonesian release incident, 2026-12-17

Times are Asia/Tbilisi (UTC+4). Source is the owner's incident summary based on production Supabase records and Railway logs. The overlap warrants investigation. It does not establish a root cause.

| Local time | Reported event |
| --- | --- |
| 15:34:46 | Indonesian migrations completed. |
| 15:35–15:37 | New backend began serving. Both replicas slowed, with requests taking up to 24 seconds before question writes began. |
| 15:43–16:03 | 31,652 questions and their payloads updated. Autovacuum activity was observed during the translation window. |
| 16:09–16:13 | Game content and categories updated. |
| 16:17:40 | 220 room pool records had changed in the preceding three minutes. |
| 16:20:00 | 90 campaign pages updated in one transaction. |
| 16:20:10 | Production alarm reported 43 queued database operations. |
| 16:30 | Supabase compute upgraded and backend restarted. |
| 16:35 | Replica B again experienced severe timeouts. |

Startup work, bulk writes, index maintenance and vacuum activity may have contributed. The ten-second gap does not prove campaign publishing caused the alarm. Campaign page locks do not directly lock multiplayer match rows. Investigate Replica B's execution stalls and delayed logging independently, including whether latency began before database queries were issued. The incident recommendation was to retain Indonesian and keep Large compute pending investigation. Reassess capacity from current metrics before future releases.
