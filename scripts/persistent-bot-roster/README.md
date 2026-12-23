# Persistent bot roster generator (PR5)

Generates 1,000 permanent synthetic "players" (persistent roster bots) with
realistic Georgian identities, activity schedules, and hidden skill — behind a
**dry-run approval gate**. Nothing writes to any database until a human approves
the generated report by its sha256. Spec: `PERSISTENT-BOTS-PLAN.md` §1.2/§1.3.

## Pipeline

```
measure.ts  ──▶  patterns.json  ──▶  generate.ts  ──▶  REPORT.md + roster.csv + roster.manifest.json
 (read-only)      (private)           (dry-run)          (human reviews REPORT.md, approves its sha256)
                                                                      │
                                              approved sha256 + seed ─┘
                                                                      ▼
                                                   create.ts ──▶ users + ranked_profiles + synthetic_player_profiles
                                                   (staging first)    (idempotent, batched, invariant-checked)
                                                                      │
                                                        rollback.ts ──┘  (delete exactly one batch by tag)
```

## Determinism

One master seed drives everything. Each bot attribute draws from its own
per-`(bot, field)` sub-stream, derived as `hash(masterSeed, botIndex, field)`
via an xmur3-mixed mulberry32 (see `prng.ts`). Regenerating with the same seed
against the same `patterns.json` reproduces the **identical** roster, so the
creation script rebuilds exactly what was approved. The report embeds the seed;
`create.ts` refuses to run unless `--seed` matches it and `--approved-report`
matches the report file's sha256.

The `patterns.json` freezes the case-insensitive nickname exclusion set
(all `users.nickname` ∪ `nickname_history` old+new) captured at measurement time.
The generator and the creation script use this frozen snapshot so a name free at
approval cannot silently become taken (by a live signup) before creation, which
would otherwise diverge the reproducible sequence. Creation additionally runs a
live final-collision check as a separate post-pass, skipping any name that became
taken and warning to re-measure.

## Private files

This repository is public, and these files name the bots or rebuild their names: `patterns.json`, `name-pools.json`
(the Georgian name lists), `locale-patterns.json`, `roster.manifest.json` (the seed), `REPORT.md`, `roster.csv` and
the receipts. They live only in the private store (`bot-roster/`, same layout as this folder) and git ignores them
here. Copy them next to the scripts before running generate, create or rollback.

A new localized seed also needs the full `out-locales/exclusion.json`: `locale-patterns.json` holds only the taken
names the earlier seed ran into, so without it creation can reject the approved roster. Measure again if no current
copy exists.

Never write a real seed into code or docs, and draw new seeds at random: a date can be guessed. Tests use the invented
measurements in `tests/persistent-bot-roster/fixtures.ts`.

## Commands

```bash
# 1. Measure real patterns (READ-ONLY; never touches DATABASE_URL).
#    Point at a read-only DB role; the wrapper runs BEGIN READ ONLY + verifies
#    SHOW transaction_read_only='on'.
ROSTER_MEASURE_DATABASE_URL='postgres://…pooler…' \
  npm run roster:measure -- --out scripts/persistent-bot-roster/patterns.json

# 2. Generate the dry-run report + CSV + manifest (no DB writes).
npm run roster:generate -- --seed <seed> --count 1000 \
  --patterns scripts/persistent-bot-roster/patterns.json \
  --out-dir scripts/persistent-bot-roster/out

# 3. HUMAN REVIEW: read out/REPORT.md, note its sha256.

# 4. Create on STAGING after approval. The MANIFEST is the single source of truth
#    (binds report/patterns/seed/count/exclusion + a digest of ALL rows). Creation
#    regenerates and matches the digest, runs the app nickname moderator over every
#    name, and inserts all 1,000 in ONE transaction (fail-closed on any collision).
#    It writes a per-environment RECEIPT next to the manifest.
DATABASE_URL='postgres://…staging…' \
  npm run roster:create -- \
    --manifest scripts/persistent-bot-roster/out/roster.manifest.json \
    --report   scripts/persistent-bot-roster/out/REPORT.md \
    --patterns scripts/persistent-bot-roster/patterns.json \
    --approved-report <sha256-of-REPORT.md> \
    --batch <id>

# 5. Roll back a batch (receipt-driven; deletes ONLY the receipt's ids).
DATABASE_URL='postgres://…staging…' \
  npm run roster:rollback -- \
    --receipt  scripts/persistent-bot-roster/out/receipt-<id>.json \
    --manifest scripts/persistent-bot-roster/out/roster.manifest.json \
    --patterns scripts/persistent-bot-roster/patterns.json
```

`--dry` on create/rollback verifies the gate and reports what WOULD happen
without writing. Typecheck the scripts with `npm run lint:roster`.

## What creation writes (per bot)

- `users`: `is_ai=true`, `ai_kind='persistent'`, `coins=0`, `tickets=0`,
  `tickets_refill_started_at=NULL` (neutralized refill — the global refill cron
  already excludes `is_ai`), no `email`, no `user_identities` (bots can't auth).
- `ranked_profiles`: byte-for-byte the `ranked.repo.ensureProfile` unplaced
  defaults — `rp=450`, `tier='Youth Prospect'`, `placement_status='unplaced'`.
- `synthetic_player_profiles`: hidden `base_skill`/band, `consistency`,
  `speed_offset`, `category_affinities` (keyed on real hyphenated slugs),
  `schedule` (carries `{batch, manifestDigest}`), `daily_cap` (sampled jointly
  with the schedule archetype), city/coords, `favorite_club`, `rename_propensity`,
  JS-safe `personality_seed`.

## Rollback provenance

`create.ts` writes a **receipt** (`receipt-<batch>.json`) listing the created user
ids + the manifest digest. `rollback.ts` deletes ONLY those ids, and inside one
locking transaction verifies per id: `is_ai` + `ai_kind='persistent'`, no
identity, `schedule.batch` matches, and the nickname matches the regenerated
manifest row. It refuses any bot with an active reservation / hosted lobby / live
match, and refuses bots carrying gameplay history (match_players / friendships /
ranked_rp_changes) unless `--force`. **Receipts are per-environment** — a staging
receipt lists staging ids; use the prod receipt to roll back prod.

## Measured vs OVERRIDDEN

The report labels every distribution as MEASURED (mimics real data) or OVERRIDDEN
(a deliberate divergence from a contaminated/artifact signal):

- **Country — OVERRIDDEN.** Raw country is FI-dominated (geoip default on
  never-named signups); the product is Georgian-first, so the generator imposes a
  GE-dominant distribution.
- **Avatar hair — OVERRIDDEN.** Raw hair is ~92% the app default; flattened to a
  plurality for variety.
- **Rename propensity — OVERRIDDEN.** Staging under-samples renames (young data);
  uses the plan's ~12% lifetime target.
- **Name structure cohort.** Measured over the 122 real users who both chose a
  nickname AND played a match — the population bots impersonate. Rates under ~3%
  (Georgian-script, underscore) are treated as rare/presence-only given the small
  sample.

## Localized batches: the taken-names set

`measure-locales.ts` writes every taken nickname (salted hashes) to `out-locales/exclusion.json`, which is never
committed: with the salt public, anyone could test guesses against it. `generate-locales.ts` checks names against it
when present and narrows `locale-patterns.json` to the few hundred taken names this roster ran into, which is enough
to regenerate the same roster anywhere. Keep a copy of `exclusion.json` in the private store to measure again later.

## Localized batches: rollout order

Bots for one country mix (`locales/`, `locale-patterns.json`, `out-locales/`) go live per environment in this
order. Steps 3–5 check what they can (a batch label used once, a completed burn-in before activation, the batch's
member digest); steps 0, 1, 2 and 6 are the operator's to confirm, nothing enforces them.

0. **Human-only analytics (#1110) live on that environment** before anything else: its migrations applied and its
   backend deployed to every replica. Without it, a burned-in or active batch shows up in HQ health, growth reports,
   CMS tiles and PostHog as players and matches.

1. **Migrations, all of them** (`20261206120000` through `20261206120400`): the `staged` account kind, the nickname
   index that covers staged bots, a check that it built valid, the drop of the claimable-name index, and the
   country-affinity tuning columns.
   Confirm the migration runner finished through the last one before creating anything.
2. **Deploy the backend to every replica.** An old replica would show a staged bot in search or on a profile, and
   would not read the new tuning columns. Confirm no replica still runs the previous build.
3. **Create the batch, staged and hidden**: `create-locales.ts --manifest … --approved-report <sha> --batch <id>`.
   It writes the bots, their worn store parts as inventory (no purchases), and `receipt-<env>-<port>-<batch>.json`.
4. **Burn-in**: `bot-burnin/batch.ts --batch <id> --seed <seed> --season-end … --execute` (`--allow-remote` and
   `BURNIN_CONFIRM_ENV=<project ref>` for a remote database). The last transaction writes the achievements the
   history earned and the batch's member digest.
5. **Analytics must not move.** Take the analytics reports (HQ health and growth, CMS board tiles, admin person
   timelines) over their full date range, uncached and after any rollups have been recomputed, before the batch is
   created and again after its burn-in: they must be identical. Do it on staging first, together with a rollback
   rehearsal on a burned-in batch (`locale-batch.ts rollback --receipt …`, then create and burn in again); repeat
   the comparison on prod before activating there.
6. **Activate** only after steps 0–2 hold, step 4 reported complete and step 5 matched on that environment:
   `locale-batch.ts activate --batch <id>`. Prod needs the owner's explicit go for that release.

Kill switch: `locale-batch.ts deactivate --batch <id>` (rerun until it reports done). A batch that never went live is
removed with `locale-batch.ts rollback --receipt …`.
