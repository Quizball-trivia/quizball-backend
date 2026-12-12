# HQ analytics snapshots

The production option `ANALYTICS_BOARD_SNAPSHOTS=clickhouse-prod-v2` enables snapshot reads for the HQ home numbers, Website and Players for 7, 30 and 90 days, and all eight curated boards. The existing custom API periods and person drill-downs keep their existing read paths. The event collector continues to accept first-party events. There are no schema changes to the gameplay database.

The external publisher computes aggregates on Omarchy. It reads historical daily rollups, incremental activity, production events, and the dedicated Table Derby aggregate feed. It publishes to the private production Storage bucket `hq-analytics-snapshots`. The original `board-v1.json` still supplies the event charts. The `overview-v2.json` object supplies 77 additional charts, replaces the five Table Derby summaries with the more recent feed and supplies the overview data. Keep the two publishers running. The client displays the oldest chart time when a board spans both objects.

## Release and recovery

1. Verify both object readbacks over consecutive cycles. Confirm their source watermarks advance and the website, active player, registration and partner breakdowns pass the checks in the overview contract.
2. Deploy the reader with the existing setting. Change the production setting only after the new code is running on the target service. Older releases do not recognize the v2 value.
3. Compare an authenticated cold load with repeated reads, including manual refresh. All curated charts should return an engine of `clickhouse`. Inspect the source timestamps independently of response time.
4. On a publisher outage a running process retains its last validated response and timestamp. A cold process reports an unavailable result. Neither case should run the migrated queries on the gameplay pool. Check the coordinator, its source credentials, SSH reachability and ClickHouse resource pressure before restarting. A source rollup, delayed event, network interruption or sleeping coordinator can delay a publication.
5. Restore `clickhouse-prod` before rolling back the backend. This returns the additional charts and HQ overview to their previous PostgreSQL read paths. Keep the analytics warmer disabled.
