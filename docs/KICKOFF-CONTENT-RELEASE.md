# Kick Off content: release and rollback

Covers the content checks (`content_checks`, `content_changes`, daily check rounds), the question writer
(`content_write_requests` / `_items`) and the new Kick Off pool. Questions and answers never enter this repo: the
pool and the check records come from the private store (`kickoff/`), loaded per environment with `--file`.

The new dealer needs number questions that carry their category (tag `stat`); the old one used `numeric`. So Kick Off
is **paused for the switch-over**: no match starts between the new backend and a checked new pool.

## Production before Season 3 (HQ only)

Production gets the HQ view, the check records and the checked pool ahead of the Season 3 dealer, with Kick Off kept
off (`ROOM_GAMES_DISABLED` keeps `zone_match`). Production's dealer is older: it cannot deal the new pool (its number
questions are strict `numeric` items), so **never lift the pause on production before the Season 3 backend is live
there**. Steps 1–3, 5 and 6 below apply as written. Step 4 (agents) and step 8 wait: nothing queues a check or a write while both switches are off. The dealing checks (the pool verifier and `zone-match-deal-check.ts`) come
with the Season 3 backend and are run then.

Production held **no** Kick Off rows before this release (`SELECT count(*) FROM room_pool WHERE game = 'zone_match'`
was 0 on 2026-12-21): check that again just before step 5. While it is still 0 there is no old pool to keep: **skip
the snapshot in step 5** (its checks refuse an empty pool), and the way back is to take the new rows out (the game being off, nobody plays them), then the migration rollbacks below:
```
psql "$MIGRATION_DATABASE_URL" -v ON_ERROR_STOP=1 -c "BEGIN; SET LOCAL lock_timeout = '5s'; DELETE FROM room_pool WHERE game = 'zone_match'; COMMIT;"
```
To put the release's rows back after that way back, seed the same release build again (step 5): there is no
at-rollback copy on this path, and switches or daily-check changes made after the load are not kept.

Run the migrations when the job queue is quiet: `20261221120000` and `20261221130000` hold `harness.jobs` while they
also change `room_pool` and add tables. Their lock timeout applies to each lock they wait for, not to the whole file,
so the queue can wait for a few of those in a row; on a timeout run them again.

Production keeps its own show and Weekend League draws until Season 3, so a show can take a question Kick Off has in
the meantime. **Before switching Kick Off on there**, seed the pool again (dry run first): the seed switches off every
question a show or the league holds by then.

## Release order (staging first, then the same on prod)

1. **Pause Kick Off.** Add `zone_match` to `ROOM_GAMES_DISABLED` on the backend service (Railway variable; keep what
   is already in the list). New searches and starts stop; matches already running finish on the old replicas.
2. **Migrations** with `npm run migrate:deploy` and `MIGRATION_DATABASE_URL` on the **session pooler, port 5432**
   (`scripts/migration-safety.mjs` refuses 6543). In order:
   `20261221120000` → `120100` → `120200` (indexes, `CONCURRENTLY`, one per file) → `130000` → `130100` → `140000`
   (validates the two job rules added `NOT VALID`) → `150000` (one live copy per wording: a trigger on `room_pool`)
   → `150100` (its index, `CONCURRENTLY`) → `150200` (the every-language wording function) → `150300` (its index on
   `room_pool`, `CONCURRENTLY`). Every file sets its own lock and statement timeouts; on a lock timeout,
   run it again when the queue is quiet.
   **After a failed or interrupted `CONCURRENTLY` file** the index can be left INVALID, and `IF NOT EXISTS` would then
   skip it on the retry. Before retrying, check and drop it:
   ```sql
   SELECT c.relname FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
    WHERE NOT i.indisvalid AND c.relname IN ('harness_jobs_one_live_per_content_round', 'harness_jobs_content_round',
                                             'harness_jobs_one_live_per_write_request', 'room_pool_zone_prompt',
                                             'room_pool_zone_wordings');
   -- for each one listed:  DROP INDEX CONCURRENTLY <schema>.<name>;   (harness.… or public.room_pool_zone_prompt / public.room_pool_zone_wordings)
   ```
3. **Backend.** Wait until every replica runs the new code (Kick Off still paused).
4. **Agents (omarchy).** Deploy the agents branch **before anything can queue `content_check` or `content_write`
   jobs**: an old worker would claim them and fail them. Nothing queues them while `content_check.zone_match.on` is
   off (the default) and nobody asks HQ for questions.
5. **Check records, then the pool.** First keep a full copy of the pool as it is now (the way back, see Rollback). It
   is the pool's content, questions and answers: save it **in the private store only**, never in a repo. Every
   command below runs from the backend checkout and names its files by absolute paths in the private store:
   ```
   KO=~/dev/quizball-private/kickoff                     # the private Kick Off store (on omarchy: ~/quizball-private/kickoff)
   PRIVATE=$KO/releases/<environment>-<date>             # this release's copies; never inside a repo
   RELEASE=<environment>-<date>                          # names the release in the seal
   scripts/release/kickoff-pool-snapshot.sh before-release "$RELEASE" "$PRIVATE"
   ```
   The copy goes to `$PRIVATE/before-release/` (`pool.csv` and `pool.seal`; owner-only; never over an existing one).
   The script writes it to a temporary directory, requires psql's only other output to be one well-formed seal, runs the
   restore's own checks on it without writing (`-v check_only=yes`: the seal matches the file, this database, the
   counts), then deals 200 matches from the file with the old backend's own schemas and sampling
   (`kickoff-pool-verify.ts`); every one must deal. Only then does the directory get its name, in one rename (both
   files or neither). Anything else ends non-zero with nothing under that name: then stop (the same command can be run
   again). It refuses a directory inside a git checkout (these repos are public). The copy is checked as a copy of what
   is live now (`capture`): a wording live on more than one row, or a question a show or the Weekend League also holds,
   is printed as a `WARNING` and the copy is kept; both only matter if it is ever restored (below).
   The `.seal` file goes with it: what the copy is for (before-release) and which release, its rows, live rows of each
   kind, a checksum of every row, and which database. The restore checks the copy against it before changing anything:
   an empty or cut copy, the other copy (at-rollback), another release's or the other environment's is refused, and so
   is a copy with fewer than 100 live questions of a kind. Go on only after `snapshot OK`.
   Then each command as a dry run first (read the counts), then with `--write`:
   ```
   npx tsx scripts/content-checks-load.ts --file "$KO/checks.json" --target staging|production --write
   npx tsx scripts/content-checks-load.ts --file "$KO/../kickoff-review/blind/checks.json" --target staging|production --write
   npx tsx scripts/content-checks-load.ts --file "$KO/../kickoff-review/blind2/checks.json" --target staging|production --write
   npx tsx scripts/content-checks-load.ts --file "$KO/../kickoff-review/blind3/checks.json" --target staging|production --write
   npx tsx scripts/room-seed-pool.ts --game zone_match --file "$KO/zone-pool.json" --manifest "$KO/zone-pool.manifest.json" --target staging|production --write
   ```
   - **Order matters.** The blind files go after the first-review file, oldest run first: `blind2` is the re-check of
     the 1,824 number questions reworded as real questions on 12-20 and replaces the first run's records of them.
     The blind file goes second. It is one run (`supersede.run`): it deletes every earlier AI check
     of the questions it re-checked (made before the run began) and both blind checkers' earlier records of them, and
     puts this run's two records in their place, so a question never counts an answer of one run with one of another.
     The loader refuses a run file without both blind records for every question it lists, and a run older than one
     already loaded. A run loads once: the very same file again changes nothing; another file under its run id is
     refused (each run's fingerprint is kept in `content_check_runs`). A checker without an answer is written down as
     unsure. The daily check's own checkers (`codex`, `claude`) are never loaded from a file.
   - **The loader refuses a file** with an approval that names no evidence (known, or a real page: an http(s) address
     with a real host, not a placeholder) or whose model is not of the checker's family.
   - **The pool file is the whole Kick Off pool**, and it must match its manifest (the private assembler writes both:
     the file's hash, its counts, categories and input files with their hashes, which the seed prints; the assembler
     stops when an input file is missing, or when a category of its last build is gone unless named with
     `--drop-category`). In one transaction the seed switches on a new or reworded question only when `loadable()`
     allows it (two families agree with it as it reads now, nobody objects; a question of the blind re-check only when
     both blind checkers of one run agree). A question live now and unchanged stays live (`keepsLive()`) unless a
     person said no, or nothing the daily check did vouches for it and what let it in (the blind pair, the first
     review) no longer does. Switching live questions off on objections is the daily check's alone, under its limit.
     A question it stores off only for want of agreement, with nobody objecting (for example a translation corrected
     after the language review), goes on the daily check's waiting list (`content_pending`; the seed prints "Off and
     waiting for the daily check: N"); the daily check asks about a few each round and switches one on only when both
     of its checkers agree, in one round. A later pair after a blind run counts only from one daily round. It switches off every live Kick Off
     question not in the file, except one a person kept as it reads now or one the daily check added.
   - **The seed refuses (writes nothing)** when two questions going live share a wording, or one takes the wording of a
     question that stays live outside the file (both by the database's own normalising); unless 12 categories have 10+
     four-option and 4+ number questions live and no wording is live twice; and, without `--allow-shrink`, when more
     than 100 live questions would go off (counted one by one, so new ones coming on cannot hide it), when a category
     that was playable would stop being playable (the old pool's categories count, its `numeric` questions included).
     **The first release trips the shrink rule** (the old pool's questions are retired): read the dry run's "Live
     questions … before, … after (… went off, … came on)" and the category list, and only if that is the intent, run
     again with `--allow-shrink`.
   - **The seed's dry run** does the whole load in a transaction and rolls it back, so it needs `DATABASE_URL` and shows
     exactly what would change. The separate `retire.sql` from the private builder is **not** used any more.
6. **CMS.** HQ's switch now sends the version the editor saw; an older HQ page gets a 400 until reloaded.
7. **Smoke test while still paused, then reopen.** (Production before Season 3: not run, and Kick Off stays paused; see the top.)
   - `npx tsx scripts/zone-match-deal-check.ts --deals 50` with the environment's backend variables. It deals drafted
     and random matches from the live pool exactly as a room does, without creating one (reads only), and exits 1 on
     any fault (`zone-match.pack-check.ts`): a deal that fails; a draft whose categories differ from the pack; not 12
     categories in a random deal; a category without exactly 10 four-option and 4 number questions of its own; a
     question twice; a dealt question that is not live in the pool under that category and kind; a question, option,
     unit or category name missing a language.
   - HQ's Kick Off page: the counts as expected, the categories in the draft.
   - Remove `zone_match` from `ROOM_GAMES_DISABLED` (the restart also empties each replica's category cache), then
     play one match against the bot from the current web app (drafted). A random deal is what an older app gets; the
     script above is its test.
8. **Switching on** the daily check, the daily writer and the facts writer comes after the release has been watched
   (owner, 12-20: questions then go live by themselves when both checkers agree; a person in HQ is only an override).

## Rollback

**Prefer fixing forward.** The new pool and matches dealt from it are read only by the new backend: the old one
cannot deal from the new pool (its number questions are tagged `stat`, the old dealer wants `numeric`), and it cannot
show a match the new one dealt (its packs carry fields the old reader refuses), so after a backend rollback those
finished matches show as unavailable in match history.

**If the backend must go back:** pause Kick Off (step 1) and wait until no Kick Off match is running. Stop the facts
writer and switch both HQ switches off (see "Everything" below), so nothing changes the pool meanwhile.

1. **Keep the pool as it is now** for the way forward again, beside the first copy in the private store (it holds what
   the daily check added and what people switched on or off since the release):
   ```
   scripts/release/kickoff-pool-snapshot.sh at-rollback "$RELEASE" "$PRIVATE"
   ```
   (`KO`, `PRIVATE`, `RELEASE` as in release step 5.) Before it copies anything it checks the before-release copy again,
   as step 3 will need it: against its seal and this database, the old backend dealing from it, and, with the
   one-live-copy trigger installed, no wording live twice in it (if it stops there, roll back only the trigger, below,
   and run it again), and no question live in it that a show or the Weekend League now holds. If it stops on held
   questions (it lists their ids and prints a checksum of that set), decide with the owner: wait until the show has been
   played, or run it again with `KICKOFF_LEAVE_HELD_OFF=<checksum>` and restore with `-v leave_held_off=<checksum>`
   (exactly those questions come back switched off, listed in a `WARNING`; if the held set has changed since, it stops
   and prints the new set to agree again). It refuses to write over an earlier copy and ends non-zero on any failure: then stop and
   ask, do not go on to step 2.
2. Deploy the old backend (Kick Off still paused).
3. **Put the old pool back, row for row**, from the copy kept in step 5:
   ```
   HELD=${KICKOFF_LEAVE_HELD_OFF:-no}   # the agreed checksum, or no
   KICKOFF_LEAVE_HELD_OFF=$HELD npx tsx scripts/release/kickoff-pool-verify.ts before-release "$PRIVATE/before-release/pool.csv" \
   && psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -v purpose=before-release -v release=$RELEASE -v leave_held_off="$HELD" \
     -v seal="$(cat "$PRIVATE/before-release/pool.seal")" -f scripts/release/kickoff-pool-restore.sql < "$PRIVATE/before-release/pool.csv"
   ```
   It first checks the copy against its seal, the purpose and the release named here, and the database (nothing
   written on a mismatch, nor for a copy with fewer than 100 live questions of a kind, nor one the old dealer cannot
   deal from: 12 categories of 10 four-option questions in its format and 10 old-style number questions within its
   per-difficulty draw; `-v small=yes` restores anyway). Then, in one transaction under the publish lock, it gives every row of the copy its payload, difficulty, fingerprint, tags
   and on/off state back, switches every other Kick Off row off, then compares every row with the copy and commits
   only if all match, and ends `restore OK`. A reused id gets its old question back, not the new one. With the
   one-live-copy trigger in place a wording the old pool held twice cannot be live twice: the restore says so before
   changing anything (nothing written); roll the trigger back first (below). A question live in the copy that a show
   or the Weekend League holds now (a stored pack, or a question the league has dealt) is refused the same way, with
   their ids and the set's checksum; `-v leave_held_off=<checksum>` (agreed in step 1) restores exactly those switched
   off instead. The verifier deals from what will be live after that (it reads the held set itself and stops if it is
   not the agreed one), and the restore's dealer checks run on it too; if nothing is held any more, a given checksum is
   refused (run it again with `no`). It holds the show, Weekend League and publish locks while it runs, so no pack
   can take a question meanwhile.
4. Check the counts it prints against the copy's, then reopen and play one match against the bot on the old app.

`supabase/rollbacks/` holds one script per feature migration, newest first:

```
psql "$MIGRATION_DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/rollbacks/20261221150000_zone_prompt_once_rollback.sql
psql "$MIGRATION_DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/rollbacks/20261221130000_content_write_requests_rollback.sql
psql "$MIGRATION_DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/rollbacks/20261221120000_content_checks_rollback.sql
```

- **Only the one-live-copy trigger** (`150000`): safe with the new backend running; it keeps `zone_prompt_key()`,
  which the pool load, HQ and the daily check call. HQ and the seed also refuse a second live copy themselves, so the
  rule holds without the trigger.
- **Everything** (all three): first stop everything that writes to these tables:
  1. both facts timers on omarchy (the writer, and the nightly count that feeds it):
     `systemctl --user stop kickoff-facts-writer.timer kickoff-facts-writer.service kickoff-facts-nightly.timer kickoff-facts-nightly.service`;
  2. both HQ switches off (daily check, daily writer), and wait until no `content_check` / `content_write` job is
     queued or running;
  3. the old backend deployed, Kick Off paused.
  Then export every decision and its history, which go with the tables (the ids of checks and changes are left out:
  the new tables number their own rows; write requests keep theirs, their items point at them). The block refuses while
  a daily-check round or a `content_check` / `content_write` job is still open (step 2 drains them). What was cut off
  midway comes back to wait again: a request the stopped writer was writing exports as waiting (its claim is not kept),
  a handed-in item that was out with the checkers exports as waiting for the next round; a request whose items wait
  for the daily check stays checking and carries on once the check is back on:
  ```
  ( set -o noclobber; umask 077
    out() { psql "$MIGRATION_DATABASE_URL" -X -q -v ON_ERROR_STOP=1 -c "\\copy ($1) TO STDOUT CSV HEADER" > "$PRIVATE/$2"; }
    open=$(psql "$MIGRATION_DATABASE_URL" -X -q -At -v ON_ERROR_STOP=1 -c "SELECT (SELECT count(*) FROM harness.content_rounds WHERE status = 'checking') + (SELECT count(*) FROM harness.jobs WHERE kind IN ('content_check', 'content_write') AND status IN ('queued', 'running'))")
    [ -d "$PRIVATE" ] && [ "$open" = 0 ] \
    && out "SELECT game, item_id, checker, model, content_hash, verdict, how, note, source_url, checked_at, review_run FROM content_checks" content-checks.csv \
    && out "SELECT game, run, before, digest, loaded_at FROM content_check_runs" content-check-runs.csv \
    && out "SELECT game, item_id, content_hash, since FROM content_pending" content-pending.csv \
    && out "SELECT game, item_id, action, actor, reason, payload_md5, at FROM content_changes WHERE actor IS NOT NULL AND actor <> 'content load'" content-changes.csv \
    && out "SELECT id, game, category_id, kind, wanted, CASE WHEN status = 'writing' THEN 'waiting' ELSE status END, written, passed, note, requested_by, request_key, asked_as, requested_at, updated_at, finished_at FROM harness.content_write_requests" content-write-requests.csv \
    && out "SELECT game, item_id, request_id, tag, difficulty, fingerprint, payload, writer, CASE WHEN status = 'asked' THEN 'waiting' ELSE status END, note, created_at, decided_at FROM harness.content_write_items" content-write-items.csv
  ) && echo "exports OK" || echo "STOP: work still open, an export failed or a file exists; do not run the rollback scripts"
  ```
  Each export runs only if the one before it worked, and `noclobber` refuses to write over an earlier export; run the
  rollback scripts only after `exports OK`.

Each script removes its tables, functions, columns (their indexes and rules go with them) and policy keys, and puts the
job rules back as they were. They **do not touch the migration ledger**, so a plain redeploy afterwards would skip
everything. To apply the feature again after a rollback:

1. Remove the ledger rows of the rolled-back versions, in one transaction:
   ```sql
   BEGIN;
   DELETE FROM supabase_migrations.schema_migrations
    WHERE version IN ('20261221120000', '20261221120100', '20261221120200', '20261221130000', '20261221130100', '20261221140000',
                      '20261221150000', '20261221150100', '20261221150200', '20261221150300');
   COMMIT;
   ```
   Only the trigger rolled back: delete just `20261221150000` and `20261221150100` (the wording function and index of
   `20261221150200`/`20261221150300` stay; only the full rollback removes them).
2. Run `npm run migrate:deploy` again (same order as above, including the validation in `140000`).
3. Grant the restricted writer role EXECUTE again, and check it has exactly `content_write_take_stat`,
   `content_write_stat_context`, `content_write_submit`, `content_write_fail` and `content_write_stock` (the grant is
   in the private `kickoff/systemd/README.md`); a dropped function loses its grants. Then send HQ the fact count again with
   `python3 writer_stats.py --report` on omarchy (the count went with the dropped table).
4. Restore the exports **before** any pool load, all six in one transaction (a failure leaves none of them, so the same
   command can run again), naming the columns so the change log numbers its own rows (requests before their items):
   ```
   psql "$MIGRATION_DATABASE_URL" -X -1 -v ON_ERROR_STOP=1 \
     -c "\copy content_checks (game, item_id, checker, model, content_hash, verdict, how, note, source_url, checked_at, review_run) FROM '$PRIVATE/content-checks.csv' CSV HEADER" \
     -c "\copy content_check_runs (game, run, before, digest, loaded_at) FROM '$PRIVATE/content-check-runs.csv' CSV HEADER" \
     -c "\copy content_pending (game, item_id, content_hash, since) FROM '$PRIVATE/content-pending.csv' CSV HEADER" \
     -c "\copy content_changes (game, item_id, action, actor, reason, payload_md5, at) FROM '$PRIVATE/content-changes.csv' CSV HEADER" \
     -c "\copy harness.content_write_requests (id, game, category_id, kind, wanted, status, written, passed, note, requested_by, request_key, asked_as, requested_at, updated_at, finished_at) FROM '$PRIVATE/content-write-requests.csv' CSV HEADER" \
     -c "\copy harness.content_write_items (game, item_id, request_id, tag, difficulty, fingerprint, payload, writer, status, note, created_at, decided_at) FROM '$PRIVATE/content-write-items.csv' CSV HEADER" \
     -c "UPDATE harness.content_write_requests SET resumed_at = now() WHERE status IN ('waiting', 'checking')"
   ```
   The last line marks open requests as resumed: a request waits for a writer, and its questions for the daily check,
   7 days from the later of when they started and `resumed_at`, so the time the feature was rolled back does not use
   those days up (`requested_at` and the items' `created_at` keep their history).
5. **Put the pool back as it was at the rollback**, with Kick Off paused, the new backend deployed again:
   ```
   HELD=${KICKOFF_LEAVE_HELD_OFF:-no}   # the agreed checksum, or no
   KICKOFF_LEAVE_HELD_OFF=$HELD npx tsx scripts/release/kickoff-pool-verify.ts at-rollback "$PRIVATE/at-rollback/pool.csv" \
   && psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -v purpose=at-rollback -v release=$RELEASE -v leave_held_off="$HELD" \
     -v seal="$(cat "$PRIVATE/at-rollback/pool.seal")" -f scripts/release/kickoff-pool-restore.sql < "$PRIVATE/at-rollback/pool.csv"
   ```
   The same refusals as rollback step 3 apply (a wording live twice, a question a show or the Weekend League holds now,
   with `-v leave_held_off=<checksum>` as the agreed way past the second).
   That brings back exactly what was live then: the daily check's additions, people's switch-offs and switch-ons. Do
   not seed the old files over it; a new pool load comes only with a new build from the private store (release
   step 5). Then the smoke test (step 7), reopen, and switch the checks and writers back on (step 8).
