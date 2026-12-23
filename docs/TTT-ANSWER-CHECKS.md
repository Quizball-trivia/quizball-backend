# When Tic Tac Toe should ask Sonnet

## First implementation

The normal answer list and game rules run first. A recognized unused player missing from the square can reach the live checker. Preserve an existing command decision and reuse any eligible cached result for the same player, answer version and pair of clues, in either order. Ranked acceptance still requires a ranked result backed by a search source.

The server checks both clues. A single contradiction suffices. A missing club, manager, trophy, country or teammate record proves nothing by itself. Missing or conflicting player data leaves the existing Sonnet path intact. The screen and clock only enter the checking state if a fresh check starts.

- Compare birth decade only when the recorded date agrees with a decade in the match's answer version.
- For a goalkeeper clue, check whether the player's outfield position agrees across the source record, player record and answer list. These fields can share an upstream source. Audit former keepers before enforcing this rule.
- For other roles, start with reviewed exclusions bound to a source ID and date of birth. Read reviewed defender exclusions from the private facts table. Preserve any positive membership. A forward label alone would mishandle former defenders. Vinagre is listed in midfield but played left-back.
- A local refusal leaves the ordinary wrong-answer path intact, consumes no model allowance and sends no checking event. Transposed cache reuse is independent of the new rule switch.

## Staging rollout

Set FOOTBALL_GRID_CONTRADICTIONS to shadow first. Staging and production default to verified; only a local run defaults to off. In shadow, match the commandInboxId in the Football Grid clue contradiction log to football_grid_live_checks.command_inbox_id. Compare the proposed reason with the outcome and inspect the sources of every accepted conflict. Exclude cached answers and timeouts when calculating avoided calls. Track the number of submitted answers, checks, searches, accepted rescues, reported misses and elapsed time separately by ranked and friendly play.

Before enforce, replay past accepted checks and review every contradiction against verified answers. Exercise both axes, translated names, reconnects, clock behavior, multiple roles and current transfers. Leave uncertain rules off if valid answers would be lost. Use off to stop the local refusals. No production configuration change is part of this work.

## Clues a career rules out

football_grid_ruled_out holds, per footballer, the clues his dated career makes impossible. The private career store computes and publishes it every night; rows expire after a few days, and no row means unknown. FOOTBALL_GRID_RULED_OUT is off by default and separate from FOOTBALL_GRID_CONTRADICTIONS; on refuses at once. FOOTBALL_GRID_CONTRADICTIONS=off also skips it. Nothing about it runs during a game while it is off: publish the rows first, then compare them with the checks already stored in football_grid_live_checks, and read every accepted check they would have refused before switching it on.

There is no per-match limit and players never see a limit. An abuse guard of 300 model checks per player per day, far above real play, makes later moves be judged by our lists alone.

## Extending coverage

1. Group repeated checks and missing-answer reports by canonical player and individual clue. Prioritize the combinations causing the most calls. Never infer which clue failed from a rejected two-clue answer.
2. Replace the small reviewed list with versioned evidence published by the content pipeline. Store the player, criterion, evidence URL, reviewer, effective period and coverage scope. Only explicitly reviewed exclusions or genuinely complete records may establish a negative. Expire time-sensitive evidence on transfers and invalidate affected caches on corrections.
3. Promote verified positive findings into the next answer version across all boards and languages. Check prior accepted answers before activating a new version. Matches in progress keep their original answer version.
4. Keep the existing report option. Show a specific reason only to the submitting player when the evidence establishes one. Never expose a pending typed answer to the opponent.

## Reviewing all-time lists and player histories

Run `npx tsx scripts/football-grid-coverage.ts export <private-file.json>` against the desired database. Each list has a definition ID, exact rule key, label and canonical player IDs. Each player points back to their lists. Country groups are deduplicated by football confederation for inspection only. Multiple historical rules may have the same display label. Use IDs when reviewing them.

Review against independent records. For clubs include all senior appearances, including cups, loans and early seasons. For managers verify actual periods in charge and player appearances. For country rules check other citizenships and national sides. A single primary position or a league-only history cannot establish a career. If there are gaps, keep the scope uncertified.

The review file is a single JSON object with the following fields.

- `version` is the sealed answer version UUID.
- For `scope` of `list`, `subject` is the definition UUID and `members` is the independently verified full set of player UUIDs.
- For `scope` of `career`, `subject` is the canonical player UUID and `members` is the complete set of definition UUIDs applicable to that player in the specified family. Review all definitions, including legacy rules. A position review alone cannot certify the entire wildcard family.
- Include `family`, `coverage` set to `all-years`, a traceable `source`, the `reviewer`, and UTC `expiresAt` within 31 days. Never generate the review from the export alone.

Run `npx tsx scripts/football-grid-coverage.ts check <review.json>` to compare sets. The tool checks equality, not the reliability of the source. Missing or extra members require a content correction first. After the coverage migration, appending `--apply` records a matching review. A new version requires fresh evidence. Remove an invalid review immediately. When a review expires, the list stops proving exclusions. The ordinary answer path remains authoritative. Keep FOOTBALL_GRID_CONTRADICTIONS off until shadow testing.

## Shared staging pilot for Tic Tac Toe and Sky Shot

Tic Tac Toe reads football_answer_facts on staging and production, Sky Shot on staging only. Set FOOTBALL_CAREER_PILOT=off to bypass it in both games. This pilot is separate from the broader FOOTBALL_GRID_CONTRADICTIONS switch.

Publish from the private career store using a stable player ID and matching birth date. Keep only unique exact full names across the sealed version. Use NFC lowercase keys. Bind each reviewed negative to a grid clue key prefixed with grid: or to questionKey for a Sky Shot question. Keep the same exclusions on each alias of a player. Expire every row within 31 days. Refresh after review or let it lapse. Never copy answer lists or the source export into Git.

Sky Shot only maps to a uniquely named answer already on the question and reuses its tier. A changed English question, rule or open setting invalidates negative evidence. A failed lookup falls through to normal checking. Test both games again when publishing a new version.

The separate football_career_snapshot table holds one row per verified player and version. The private publisher checks the active version, identity and date of birth, atomically replaces that version, and expires evidence five days after the underlying release. A match ID represents observed playing minutes. The game verifies both clue bindings, then requires a unique exact or orthographic identity or a verified spelling, plus evidence for both axes before awarding a new unranked answer. Ranked additions still require web verification. Birth-decade exclusions require agreement with the sealed membership. A player cannot be their own teammate. Missing career records never prove a negative.

Tenable and Darts 501 use the same full-name spellings in the staging player directory. Only an unknown text can be rescued. The release must agree on both player ID and canonical name. Existing ambiguous matches and suggestion lists stay unchanged. A previously unknown spelling can now identify a wrong player and incur the normal penalty.

Tic Tac Toe runs both career reads in parallel with a shared 400 ms limit. Timeouts, conflicting evidence and errors fall through to the existing checks. Set FOOTBALL_CAREER_PILOT=shadow to log proposed grid decisions without applying them. This disables the other games' career integrations. Teammate evidence requires minutes on the same club side in two distinct matches. Title evidence requires a confirmed winning campaign and minutes for that team in the competition.

The shared short-list matcher uses exact career spellings as a fallback for its existing typo veto. This covers Pistas, Último, Squad Spin and Pass Chain. A known footballer should never become a typo of another footballer. The index does not award extra points or invent new answers. Letter games and games with immutable releases must import and validate spellings at release time.

## Names we could not settle

A refused text whose footballer we cannot tell (football-grid-name-check.ts) is looked at before it costs the move: no name of ours is near it, it is near somebody else's name, or several footballers share it.

- Shared name: the likeliest namesake (most clues on the list, then rank) whom no clue is ruled out for goes to the live check, identified by birth year. With no clue on the list for any of them, only one the model itself reads out of the text is asked about.
- Otherwise the model reads which footballers the text names, without seeing the question. A name on the square's list is credited at once and costs no web search; an unlisted one goes to the live check. Asked about one of several namesakes, the model has to give his birth year back, or its verdict settles nothing.
- His career sheet is read first, as for any other footballer. What it leaves open the model's own "no" settles in ranked too (the answer used to be refused unasked); a yes in ranked still needs a searched page, and a disputed or unread sheet, or a match sheet that speaks for him, goes to the web.

FOOTBALL_GRID_NAME_CHECK=off switches it off; it also needs the live check on. Readings are counted in open_answer_checks under football_grid_names. A player gets 100 fresh readings a day per server. Reading and live check share one wait. Nothing found, no budget or no reply in time means the answer is refused as before; a check cut off by a restart lets the player answer again.

## Ranked exception handling

After local checks, the footballer's stored career sheet (football_grid_sheets, a copy of his Wikipedia page's career, published by the private career store) is read first, in every game. It accepts only when both clues are proven, refuses when one is ruled out, and cites his page. A sheet never refuses a clue that our own list or a match sheet speaks for: that goes to the web. A yes about a manager, a teammate, a trophy or a treble never comes from a sheet: it gives years and league games, not the matches he played, so those go to the web; the sheet can still refuse them. A sheet counts only when its birth date (or, without a full date, his name and year) is his. A missing or expired sheet, or one that leaves the square open, falls through to the steps below. Sheet decisions are stored as model = career with check_details.decidedBy = sheet, so no version of the code reuses them from the 30-day cache. FOOTBALL_GRID_SHEETS=off switches the step off. Its daily count is in open_answer_checks under football_grid_sheets.

What remains of the ranked exceptions goes directly to web search. A memory-only rejection from another game cannot decide a ranked move unless HQ confirmed it. A fresh yes or no needs a source and the same player. Unranked checks ask recall beside the sheet: a sheet that decides wins, a disputed one goes to the search, and an open one leaves the rest to recall as before.

A timeout or an uncertain result cancels the answer through the existing retryable judge error. Replaying the command returns the same error. A new submission uses a new command and remains subject to the clock and check limits. No automated retry runs during play. Staging also cancels a lookup that runs out of allowance.

Watch search consumption per UTC day in open_answer_checks for football_grid_ranked. Direct searches may use its allocation sooner. Separate unavailable results from sourced rejections, timeouts and uncertain results when measuring accuracy.

## Staging evidence checks

Staging uses the pinned version and exact clue bindings. A single missing club or league can be proved by a match sheet when the other clue already lists the player. The ranked path requires an exact identity and records the match URL under model career with searched false. Multi-clue additions, managers and aggregate facts still need independent ranked verification. When the model disagrees with positive match evidence, the player can retry. A primary position alone cannot rule out another role in verified mode.

The staging publisher can include staging-prefixed proof keys for two separate senior match sheets spanning different coaches or competitions. The production publisher filters them out. Distinct appearances across three major leagues or title-winning campaigns in two countries can fill an unranked gap. The snapshot expiry and identity checks apply to all of these paths.

HQ-confirmed, sourced positive checks take priority in the 30-day cache for the same version, player and unordered clue pair. Reused decisions never extend the original expiry. Corrections to the permanent lists still go through the content pipeline.

Use check_details.route to group fallbacks. The sheet, recall and search objects record provider usage when returned. A null step means the request was attempted with no usage response. Sum estimatedMicroUsd across all three steps and report missing usage separately. The estimate uses the standard price of the model in use, without caching. No new player text is collected.
