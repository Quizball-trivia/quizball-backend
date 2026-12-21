# When Tic Tac Toe should ask Sonnet

## First implementation

The normal answer list and game rules run first. A recognized unused player missing from the square can reach the live checker. Preserve an existing command decision and reuse any eligible cached result for the same player, answer version and pair of clues, in either order. Ranked acceptance still requires a ranked result backed by a search source.

The server checks both clues. A single contradiction suffices. A missing club, manager, trophy, country or teammate record proves nothing by itself. Missing or conflicting player data leaves the existing Sonnet path intact. The screen and clock only enter the checking state if a fresh check starts.

- Compare birth decade only when the recorded date agrees with a decade in the match's answer version.
- For a goalkeeper clue, check whether the player's outfield position agrees across the source record, player record and answer list. These fields can share an upstream source. Audit former keepers before enforcing this rule.
- For other roles, start with reviewed exclusions bound to a source ID and date of birth. The initial defender exclusions cover Messi and Cristiano Ronaldo. Preserve any positive membership. A forward label alone would mishandle former defenders. Vinagre is listed in midfield but played left-back.
- A local refusal leaves the ordinary wrong-answer path intact, consumes no model allowance and sends no checking event. Transposed cache reuse is independent of the new rule switch.

## Staging rollout

Set FOOTBALL_GRID_CONTRADICTIONS to shadow first. The default is off. In shadow, match the commandInboxId in the Football Grid clue contradiction log to football_grid_live_checks.command_inbox_id. Compare the proposed reason with the outcome and inspect the sources of every accepted conflict. Exclude cached answers and timeouts when calculating avoided calls. Track the number of submitted answers, checks, searches, accepted rescues, reported misses and elapsed time separately by ranked and friendly play.

Before enforce, replay past accepted checks and review every contradiction against verified answers. Exercise both axes, translated names, reconnects, clock behavior, multiple roles and current transfers. Leave uncertain rules off if valid answers would be lost. Use off to stop the local refusals. No production configuration change is part of this work.

## Extending coverage

1. Group repeated checks and missing-answer reports by canonical player and individual clue. Prioritize the combinations causing the most calls. Never infer which clue failed from a rejected two-clue answer.
2. Replace the small reviewed list with versioned evidence published by the content pipeline. Store the player, criterion, evidence URL, reviewer, effective period and coverage scope. Only explicitly reviewed exclusions or genuinely complete records may establish a negative. Expire time-sensitive evidence on transfers and invalidate affected caches on corrections.
3. Promote verified positive findings into the next answer version across all boards and languages. Check prior accepted answers before activating a new version. Matches in progress keep their original answer version.
4. Keep the existing report option. Show a specific reason only to the submitting player when the evidence establishes one. Never expose a pending typed answer to the opponent.
