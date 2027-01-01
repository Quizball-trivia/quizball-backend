# Local questions by the regular line: release and rollback

An order for a country, on the Local page or in HQ's "Ask for content" for Daily challenges, goes through the same agents as
every other question. It ends in the bank as `visibility = 'local'`: for players of that country, in the solo games, and
nowhere else. Players see nothing of it before the owner switches it on (`local-content.on`, the country, the places) and a
question has passed the country's gate.

**The order counts. Do not open `local_desk.orders_on` before step 5.** An old server cannot list a question that is
`local`, and an old worker does not hold a new question against the local ones.

| Step | Do | Look at, before the next step |
| --- | --- | --- |
| 0 | Before the release: how many stand ready on the desk's shelf | The query "Ready on the shelf" below. On 31 December: 74. |
| 1 | Backend (migrations `20261231390000`, `390100`, `390200`, `390250`, `390300`; in the release after that `390400` and `390500`) | `/health` is well. The migrations of this release are in `supabase_migrations.schema_migrations`. A migration that gave up on a lock changes nothing: run the release again. The query "In the bank" below says the number of step 0, three times. |
| 2 | Wait until the old backend servers are gone (up to 30 minutes) | Railway: every older deployment is "Removed". |
| 3 | Agents: restart the one worker | `SELECT skill, seen_at FROM harness.worker_skills WHERE skill LIKE 'local_%'` has `local_line:moneyDrop`, seen in the last minutes. The next Kick Off question goes in as usual. |
| 4 | CMS | HQ, Local: the cards open, and a decision can be taken and undone. HQ, Ask for content, Daily challenges with a country: no category is asked for. |
| 5 | `local_desk.orders_on` = `"admins"` | One admin orders **one** question. Players' switches stay off. |

```sql
-- Ready on the shelf (step 0)
SELECT count(*) FROM harness.local_desk_questions d
 WHERE d.state = 'ready' AND EXISTS (SELECT 1 FROM harness.local_desk_cards c WHERE c.question_id = d.id AND c.market = d.country AND c.out_at IS NULL);

-- In the bank (step 1): all three are the number of step 0, until the first order adds to the first two
SELECT count(*) AS local_questions,
       count(*) FILTER (WHERE EXISTS (SELECT 1 FROM daily_home_items h WHERE h.question_id = q.id AND h.ready_at IS NOT NULL AND h.out_at IS NULL)) AS ready,
       count(*) FILTER (WHERE EXISTS (SELECT 1 FROM harness.local_desk_questions d WHERE d.bank_question_id = q.id)) AS from_the_shelf
  FROM questions q WHERE q.visibility = 'local';
```

What the first order must look like:

- HQ, Local, Ideas and orders: "Waiting for its turn", "Being made", "Ready: 1 of 1".
- `SELECT status, visibility, ranked_eligible FROM questions` for its id: `published`, `local`, `false`.
- One row in `daily_home_items` with the country, and one card under "Questions to check".
- `SELECT harness.local_item_open('moneyDrop', '<country>', '<id>')` is false before somebody says Good (gate
  `wait_for_good`) and true after it. Changing a word of the question in the CMS makes it false again, and the card comes back
  with the new text.
- "This is wrong" on the card, or taking the question out in HQ, makes it false at once.

Only then `"editors"`.

"Waiting. New questions are kept back as drafts just now": `classic.release_status` is `draft`. A local question waits for
`published` and then goes in by itself.

Between steps 1 and 4 the old page can approve nothing: it answers "Reload the page". A no and a wish for a change work. An
approval given on an old server (before step 2 is over) opens nothing: the card comes back.

From the first morning on (05:00 to 09:00) HQ looks every night which questions of the countries are ready. This never ran
before: compare the ready numbers on the Local page with those of the day before. A question whose text was changed after its
checks is no longer ready.

## The draw in the four solo games (migration `20261231390300`)

Money Drop, Career Path, Missing XI and Countdown can deal questions of the player's own country. The switches stay as they
are, so no player sees anything new: a Money Drop and a Career Path played as a player are as before.

**PLAYERS' SWITCHES STAY OFF UNTIL EVERY OLD SERVER IS GONE (RAILWAY: EVERY OLDER DEPLOYMENT IS "REMOVED"). AN OLD SERVER DEALS
THE OLD WORDS AND THE OLD RIGHT ANSWER OF A QUESTION THAT WAS CORRECTED SINCE. THE SAME BEFORE A ROLLBACK: FIRST THE SWITCHES
OFF, THEN THE OLD SERVERS.**

What stood ready on the desk's own shelf joined the bank under its own id. Its place on the shelf is closed for good
(`bank_question_id`): archived or deleted in the bank, it never comes back from there.

Switching a country on (the owner alone): its questions need a Good first (gate `wait_for_good`), then
`local-content.market.<country>.on`, `local-content.places.<game>` = 1, and last `local-content.on`. A server learns of a
switch within a minute, the database at once. The country is the one in the player's profile. Guests get the world's set.

An old server beside a new one: it knows the draw for Money Drop alone, and gives way to the world's question in a game that a
new server has prepared.

## The gate `spot_check` (migration `20261231390400`)

The owner decided on 31 December: an editor approves ideas; a question goes live after the regular checks, and an editor can
take any of them out. On `local_desk.gate.<country>` = `"spot_check"` a question is open only when all of this holds:

- everything a player reads of it, or is scored by, is what was checked (`daily_home_items.checked`, `harness.local_parts`): the
  words in every language, the answers, the clue, the level, the category, and in a line-up the score, the formation, every
  man's place, number, position and face. Any change closes it at once;
- nobody's "no" and nobody's wish for a change stands. It stands whatever the text says by now and whoever calls it fine: only
  "Bring it back" on the Local page (or the one who said it, by "Undo") takes it away, and only what stood on that page: a "no"
  that was said since still stands. This holds on `wait_for_good` too;
- no doubt and no report that the fact is wrong is open.

How a changed question opens again:

| What was changed | What opens it |
| --- | --- |
| Words of a multiple choice question, in any language | Both checkers of the Question Checker call the new text right. It asks edited questions again at night. HQ looks every half hour for the countries' own questions, and every morning for those of everybody |
| Only the level or the category | Nothing has to be handed in for a country's own question: it is open again within half an hour. That is meant to be so: HQ corrects levels from what players answer, and no fact changes with it. One of everybody is open again with the morning's look; if it was the level, its level point (`e`) has to be handed in again first, as before |
| The English or the answers of any other question | Its points handed in again (`harness.home_item_checks`), as before |
| The clue, a score, a formation, a number, a position, a face, a season, or another language of a career, line-up or list | A changed clue or fact, on the Local page: "Show why" beside the number that is not live, then "I read it, it is right" by an admin or an editor, for just the text on their screen; it is live at once, under their name. Its undo takes that word back whatever was changed since, and the question is closed unless another check covers it. There is no such button for changed words, in any language, and none in a question of everybody whose other points have to be made again. Or point `a` handed in again by a script that held it against our football database. The old checks do not count for it, and a check has to say which text it was made on (`whole`): handed in late, for a text that is another one by then, it counts for nothing. Until then the question stays closed; the Local page counts it under "not live" |

Nothing is dealt from the desk's own shelf any more. What is imported there joins the bank within half an hour, for its country
alone, with what was checked written beside it. An import and that round never run beside each other.

On the Local page a country on `spot_check` has no pile to approve: its number is said while it is on screen, and is that of the list below it. It shows its live questions, those the editor has not looked at
first, with "Fine, next" and "Take out"; what was looked at; and what was taken out, with "Bring it back". Whoever may use the
page sees and takes out every live question, whatever `local_desk.orders_on` says. The number in an editor's menu counts ideas
and the questions of the other countries. Release the backend before the CMS.

Every list is looked through with "Previous" and "Next". The next question is the one after the one on screen, whatever other
editors put in or take out meanwhile; "3 of 41" is only said. A decision and "Bring it back" are for the text on screen: with
another text by now the backend refuses, and the page shows the new text and says that it is new. A page opened before this
release cannot bring back until it is loaded again.

### Before the first country goes to `spot_check`

The players' switches stay off until step 4.

1. **Before the release**, write down what there is:

```sql
SELECT market, challenge_type, count(*) AS items, count(*) FILTER (WHERE ready_at IS NOT NULL) AS ready FROM daily_home_items WHERE out_at IS NULL GROUP BY 1, 2 ORDER BY 1, 2;
```

2. Release. Until HQ's first look in the morning (05:00 to 09:00) the questions of everybody (about 900) are closed on `spot_check`;
   the countries' own are open. `SELECT value FROM harness.policies WHERE key = 'home-checks.settled_on'` says the last morning it ran.
3. After that look, ask the gate each country WILL have, not the one it has now:

```sql
SELECT h.market, h.challenge_type, count(*) AS items, count(*) FILTER (WHERE h.ready_at IS NOT NULL) AS ready,
       count(*) FILTER (WHERE h.checked ->> 'v' = harness.local_whole(h.question_id)) AS checked_as_it_stands,
       count(*) FILTER (WHERE harness.local_item_open_at(h.challenge_type, h.market, h.question_id, 'spot_check')) AS would_be_open
  FROM daily_home_items h WHERE h.out_at IS NULL GROUP BY 1, 2 ORDER BY 1, 2;
```

   `items` has to be that of step 1, or more by what was made since. `ready` may be a few less than in step 1: which ones, and
   whether each lost it for a reason, is looked at one by one (`SELECT * FROM harness.home_item_checks WHERE question_id = ...`).
   `would_be_open` is what players would get: `ready` less what is doubted, reported or taken out.
4. Only then the gate, then the country, the places, and last `local-content.on`.

## What the home page is told (migration `20261231390500`)

`GET /api/v1/local-content/me` gives `{ "country": "tr", "games": { "moneyDrop": 1, "careerPath": 0, "missingXi": 0, "countdown": 0 } }`: of
how many places today's set has questions of this player's own country, never more than the game plays (a Countdown is two
rounds). Everything is 0 and `country` is null for a player of a country that is off, for a visitor without an account while
guests are off (see below), and while the switches are off
(then nobody is even looked up). It is kept for ten minutes per player and day, so a tile can say it for that long after a
question was taken out or a country was switched off; a game's places are followed within a minute, and a player's own set as
soon as it is made. What stands open in a country is worked out once a minute for all its players, by one server for all. A Redis
that hangs is waited for 0.3 seconds a word, and whatever hangs, the answer is there after two seconds: then it says 0.

Measured on 31 December on a busy laptop with 1,000 questions in one country: the first morning look 1.9 s, the later ones 0.8 s,
the half-hour round 3 ms with nothing changed and 2.4 s with all 1,000 changed; what stands open in a country at most 1.4 s, once
a minute, and then 1 to 2 ms a player, also when nearly all are closed; a draw when nearly all are closed 0.23 s. A round
that takes over 60 seconds is stopped and leaves nothing behind, and only one server does it at a time.

## Players without an account (migration `20261231390700`)

`local-content.guests` = `true` opens the four games to guests, in the countries that are switched on and nowhere else. It is
`false` after the release, and then nothing of this runs. Everywhere else a guest gets the answer of today: 404. The old way of
these four games, without the server's own record of a play, is closed to guests in every case.

**All guests of a country get one set a day and game**: the same questions in the same order in every language and from every server.
A guest costs nothing to make, so whatever guests get is known to everybody. That is why these games were closed to them. So
a set is written down two days before (`harness.guest_days`), once and never changed, with what stands in for a question that is taken
out, and no member is dealt a question of it from then until three days after its day, neither from the bank nor as one of their country.
The home page promises members none of them either. The list comes with the switches, in one statement, once a minute; a
server whose list is older than ten minutes reads it with the player's history. When that fails too, the daily does not fail for the member: the
server goes by the last list it had. A set is written two days ahead, so a list of yesterday still holds the sets of today. Only a server that
could not read it once since it started has none; then a member can meet a question that a guest had, and the log says so.

A set keeps its own number of questions, also when the game's settings change after it was written. What the game cannot deal any more (a picture in
Money Drop, a line-up without its second source) counts as taken out, and the spare comes.

**SWITCH IT ON ONLY WHEN EVERY SERVER RUNS A BACKEND THAT KNOWS THIS MIGRATION AND THE LAST OLD ONE IS GONE.** An older server deals
members what guests get.

- **Switched on, it begins two days later**, at 04:00 Georgia time, and so does a country that is switched on later.
- A game is open only while a question of the country in today's set may be played. When the last one is taken out, or nothing is left to
  stand in for one of the world's, it closes.
- A guest who has begun can finish. A question that was taken out or changed gives way when it is opened. A country or the guests
  switched off: what was begun stays as it is. `local-content.on` off: the world's question comes.
- With a small stock: each set keeps its questions of the country from the members for six days. With 40 questions and one place, 34 are
  left. Guests get a question again after 30 days, or sooner when there are no others. A set that would leave the members less than four
  times what a day needs is not made.
- No coins, no rank, no streak, no board. What waits for a sign-up is what Stat Sniper gives: the first game that is really finished puts
  the welcome coins, the first Matchday and Debut on the guest's tray, once. What a guest had is not written into the account.
- Not covered: Kick Off, ranked games and rooms draw from the same bank. A Money Drop question of a guests' set can be asked there.

**What we keep of an address.** The country is looked up in the server's own list, in memory; for that nothing is stored, logged or sent
anywhere. What guests already had before this stays: the limits for guests count calls per address in Redis, with the address itself
in the key (IPv6 only its first half), for an hour; and a new guest session stores a keyed hash of the address, for as long as the
session is kept (45 days after its last use).

Measured on 31 December on a laptop, with 1,000 questions in each of three countries: writing down a day 1.8 s, once a day; the
switches with five days of sets 18 ms, with none 1 ms; the numbers of the home page nothing at all; a guest's start 1 to 5 ms, against 14 ms of
a member's; 500 guests in ten seconds, 95 of 100 under 10 ms.

**To open:** `UPDATE harness.policies SET value = 'true', updated_at = now() WHERE key = 'local-content.guests'`. The next day look at `SELECT day, game,
country, cardinality(questions), cardinality(own) FROM harness.guest_days ORDER BY 1 DESC, 2, 3`: for each game a line with an empty country and one
for each country. **To close:** `false`; new starts end within a minute, within two on a server that cannot read the switches again; who has begun goes on, and what guests have seen stays away from the members.

## If a database already has another version of `20261231390400` or `20261231390500`

Both were changed before their first release, up to the evening of 31 December. No server ever had them, only databases of tests:
make those anew. `SELECT version FROM supabase_migrations.schema_migrations WHERE version IN ('20261231390400', '20261231390500')` has to
come back empty before this release; if it does not, stop and undo them with the rollback files they came with.

## Rollback

0. When guests were switched on: `local-content.guests` = `false` first. The backend that knows it keeps what they have seen from the members until the last set is OLDER than three days (four days past its date, UTC; the last set is for two days after the switch-off): wait for that, or accept that a member may meet such a question.
1. `local-content.on` = `false`, every `local_desk.gate.<country>` = `"wait_for_good"`, `local_desk.orders_on` = `"off"`, and wait until no old question is being written.
2. CMS, then agents, then the backend, each to the release before. Wait until the new servers are gone.
3. The rollback files, the newest first: `20261231390800` (the morning's ideas, its own part below; only `20261231390300` and older need it gone first), then `20261231390700`, then the others. **Never while a backend that knows it still runs**: it reads the guests' table in
   the statement that reads the switches, and without the table it reads neither. **To take back only the gate and the home page: `20261231390500`, then `20261231390400`, and
   STOP.** The backend then goes to the release that ended with `390300`. Going on takes the whole line and the draw away: `20261231390300`, `20261231390250`, `20261231390200`, `20261231390000` (this one also undoes `390100`).

What was under way for a country, or was turned down, is closed for good, so it cannot come out for everybody. Questions that
are in the bank are archived with every word somebody corrected, those of the desk's shelf too; nothing is deleted. The shelf
stands alone again with its own words, and one that was corrected, taken out or deleted in the bank is not dealt from it. The regular line goes on as before.

## The morning's ideas country by country (migration `20261231390800`)

While `local_desk.ideas.by_country` is true every country of `local-content.countries` has a run of its own: those of
`local_desk.ideas.every_day` each morning, the others every second one. Three AI runs a country, so 15 a morning, and up to three
times as many when tries fail. Off, everything is as before.

| Step | Do | Look at, before the next step |
| --- | --- | --- |
| 1 | Backend, everything switched off | `/health` is well. The Local page opens. |
| 2 | Wait until the old backend servers are gone (up to 30 minutes) | Railway: every older deployment is "Removed". |
| 3 | Agents: restart the worker | `SELECT skill, seen_at FROM harness.worker_skills WHERE skill = 'ideas:country'` is of the last minutes. |
| 4 | CMS | The page shows two more reasons to decline an idea. |
| 5 | `local_desk.ideas.by_country` = `true`, in the evening | The next morning: `SELECT * FROM harness.local_idea_mornings ORDER BY day DESC LIMIT 1` says `country` and the countries. |

- **`local_desk.per_night` (20) and `local_desk.per_country_night` (5) stay as they are until step 2 is over.** An old server does
  not know them and goes on allowing 20 and 5, so a lower limit would not hold.
- A morning has one way. It is written down in `harness.local_idea_mornings` at seven o'clock in Georgia, or when orders are
  opened later that day. The switch counts for the next morning. A job of the other way does nothing that day.
- From noon on HQ says whose ideas did not come and why, on its page of alarms and on the Local page
  (`SELECT * FROM harness.local_ideas_missing()`).
- What was thrown away: `SELECT idea_day, country, dropped FROM harness.local_desk_jobs WHERE kind = 'local_ideas' ORDER BY idea_day DESC`.
  `forbidden`: a word that is never asked about. `doubt`: the second reader did not say a plain no. `club`: the club rests.

### Back

**FIRST THE SERVER, THEN THE SQL.** The new backend reads `harness.local_desk_ideas.place` and `harness.local_ideas_missing()` also while
everything is switched off. Without them the Local page does not open.

1. `local_desk.ideas.by_country` = `false`. Often this is all that is needed, from the next morning on.
2. The backend from before, and wait until every newer deployment is "Removed" (up to 30 minutes).
3. Only then `supabase/rollbacks/20261231390800_local_ideas_by_country_rollback.sql`. The file cannot check step 2. It takes away the
   jobs of single countries, the mornings, what was thrown away, and the reasons "one club" and "wrong date" of declined ideas.
