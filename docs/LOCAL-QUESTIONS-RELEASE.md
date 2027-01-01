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
| The English, the level, the answers of any other question | Its points handed in again (`harness.home_item_checks`), as before |
| The clue, a score, a formation, a number, a position, a face, a season, or another language of a career, line-up or list | Point `a` handed in again by a person or by a script that held it against our football database. The old checks do not count for it, and a check has to say which text it was made on (`whole`): handed in late, for a text that is another one by then, it counts for nothing. Until then the question stays closed; the Local page counts it under "not live" |

Nothing is dealt from the desk's own shelf any more. What is imported there joins the bank within half an hour, for its country
alone, with what was checked written beside it. An import and that round never run beside each other.

On the Local page a country on `spot_check` has no pile to approve and no number: its live questions, those the editor has not looked at
first, with "Fine, next" and "Take out"; what was looked at; and what was taken out, with "Bring it back". Whoever may use the
page sees and takes out every live question, whatever `local_desk.orders_on` says. The number in an editor's menu counts ideas
and the questions of the other countries. Release the backend before the CMS.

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
rounds). Everything is 0 and `country` is null for a guest, for a player of a country that is off, and while the switches are off
(then nobody is even looked up). It is kept for ten minutes per player and day, so a tile can say it for that long after a
question was taken out or a country was switched off; a game's places are followed within a minute, and a player's own set as
soon as it is made. What stands open in a country is worked out once a minute for all its players, by one server for all. A Redis
that hangs is waited for 0.3 seconds a word, and whatever hangs, the answer is there after two seconds: then it says 0.

Measured on 31 December on a busy laptop with 1,000 questions in one country: the first morning look 1.9 s, the later ones 0.8 s,
the half-hour round 3 ms with nothing changed and 2.4 s with all 1,000 changed; what stands open in a country at most 1.4 s, once
a minute, and then 1 to 2 ms a player, also when nearly all are closed; a draw when nearly all are closed 0.23 s. A round
that takes over 60 seconds is stopped and leaves nothing behind, and only one server does it at a time.

## If a database already has another version of `20261231390400` or `20261231390500`

Both were changed before their first release, up to the evening of 31 December. No server ever had them, only databases of tests:
make those anew. `SELECT version FROM supabase_migrations.schema_migrations WHERE version IN ('20261231390400', '20261231390500')` has to
come back empty before this release; if it does not, stop and undo them with the rollback files they came with.

## Rollback

1. `local-content.on` = `false`, every `local_desk.gate.<country>` = `"wait_for_good"`, `local_desk.orders_on` = `"off"`, and wait until no old question is being written.
2. CMS, then agents, then the backend, each to the release before. Wait until the new servers are gone.
3. The rollback files, the newest first. **To take back only the gate and the home page: `20261231390500`, then `20261231390400`, and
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

## Campaigns (migration `20261231390900`)

An idea can be a campaign: questions on 2 to 6 days around a day in the country's calendar. A yes makes one order for each day and
game. A question with a day is never dealt before that day and comes first on it; after it, it is a question like any other. The
migration replaces `harness.local_draw` and `harness.local_open_now` (now with a day, today when none is given). It needs nothing of the
guests' migration `20261231390700`, nor that one of this: either may come first.

1. Backend, then CMS, then agents, all of it switched off. Wait until every older deployment is "Removed" and the old worker is gone
   (`SELECT skill, seen_at FROM harness.worker_skills WHERE skill LIKE 'local_%'` has only fresh rows of the new one). A match that an old
   worker still hands in has one page: it is left out without a word, and the other ideas of that morning come.
2. `local_desk.ideas.by_country` has to be `true` already. Then `local_desk.ideas.campaigns` = `true`.
3. The next morning `SELECT * FROM harness.local_big_days ORDER BY day` has days with the page that says each. Look at two of them. A match
   needs two pages of two websites, so with 8 pages a country and morning at most four matches are found; the card in HQ links both pages.

A campaign takes its questions from the night's limit (`local_desk.per_night`), all at once, and not from the limit of its country.
In a country whose gate is `wait_for_good` its questions need a Good before their day, like all others there.

Off again: `local_desk.ideas.campaigns` = `false`. No new ones are suggested or taken; those that run go on. "Stop all of it" on the
Local page ends one: its questions have no day any more, and what is not written yet is not made.

A campaign's day is the day of the daily games: from 04:00 to 04:00 in Georgia. It can be stopped until its last day is over.

**BACK: FIRST THE SERVER, THEN THE SQL**, `20261231390900_local_campaigns_rollback.sql` before that of `390800`. The file refuses while a
question waits for a day that is still to come: without its day it would be dealt at once. Either stop those campaigns on the Local
page (their questions may then come on any day), or wait until the last of these days has begun:

```sql
SELECT k.id, k.country, k.title ->> 'en' AS title, max(o.play_day) AS last_day FROM harness.local_campaigns k JOIN harness.local_desk_orders o ON o.campaign_id = k.id
 WHERE k.stopped_at IS NULL GROUP BY k.id HAVING max(o.play_day) > (now() AT TIME ZONE 'UTC')::date;

**BACK: FIRST THE SERVER, THEN THE SQL**, `20261231390900_local_campaigns_rollback.sql` before that of `390800`.

## Kick Off categories of one country

A category with `market` and `market_only` is offered in Kick Off only when every person in the match is from that country. A computer
player has no say; with a guest, or somebody whose country is not known within 0.8 seconds, it does not come. While no such category is
open nobody is asked where the players are from. The draw itself asks the table
who sees a category, in the same statement that reads the questions, so an old list in a server's memory gives it to nobody else. A
change in HQ or the CMS is told to all servers at once. It needs what every other category needs
(30 questions, 12 number questions) and `is_active`: that is its switch. No migration.

**NO SUCH CATEGORY GOES ON BEFORE EVERY OLD SERVER IS GONE (RAILWAY: EVERY OLDER DEPLOYMENT IS "REMOVED"). AN OLD SERVER OFFERS IT TO THE
WHOLE WORLD. THE SAME BEFORE A ROLLBACK: FIRST `is_active` = false FOR ALL OF THEM AND THEIR QUESTIONS IN `room_pool` OFF, THEN THE OLD
SERVER: IT DOES NOT ASK `is_active` EITHER.** Which ones there are:

```sql
SELECT c.slug, c.market, c.is_active, (SELECT count(*) FROM room_pool p WHERE p.game = 'zone_match' AND p.enabled AND p.payload->'category'->>'id' = c.id::text) AS in_kick_off
  FROM categories c WHERE c.market_only AND c.slug NOT LIKE 'local-football-%';

```

## Kick Off topics as ideas (migration `20261231391200`)

Tato can be offered a Kick Off topic for one country: one that was switched off (its old questions come back through today's checks) or a
new one. The list is prepared by hand and lies in `harness.local_topics`, its number questions in `harness.local_topic_numbers`; both are
loaded from a private file, never from this repository. A topic is suggested only with a picture, its name in every language and 12
number questions at least. A yes makes its category the country's own and still closed (`market_only`, `is_active` = false) and puts its slug
into `classic.kick_off.next`, so the ordinary line writes its four-option questions. The backend hands its number questions to the daily check
by itself; nobody writes them, and the checkers never see our number. With 30 questions and 20 number questions (or all it can get, 12 at
least) it opens by itself.

**Who gets its questions.** What the line writes for a topic goes into the bank hidden (`visibility` = `local`, never ranked), from the yes on and
also after a stop. No other game reads those; only Kick Off's daily check does, and only while the topic is filled or open. The number questions
are in no bank at all, only in Kick Off's pool. Old questions of a revived topic were public before and stay so. Kick Off and every
other game go by the category alone (`market`, `market_only`, `is_active`), and the database itself keeps those three right from the yes on, for
good: triggers on `categories`, `harness.local_topics` and `questions` refuse whoever writes something else, HQ and the CMS with a sentence. An
open topic can only be switched off and on again; its category cannot be deleted, and a hidden question cannot move into or out of it.
A category on the list, also one nobody said yes to yet, is not deleted together with its questions: take the topic off the list first
(`--remove`). One gap is known and accepted: a topic that is loaded, suggested and said yes to, all while one such deletion is running.

**A topic belongs to a market, not to a state on the map:** `de` is Germany and Austria, and the page says so.

**States** (`harness.local_topics.state`): `ready`, `filling`, `open`, `stopped` (by a person), `short` (fewer than 12 number questions passed or are left:
it makes room for another by itself). Stop cancels what waits and turns down what is not in the bank yet; what an agent is writing at that moment
is finished, and taken out by the next step a few minutes later or stays hidden. Stop works while orders are switched off, too.

1. Everything of "Kick Off categories of one country" above first: every older server is "Removed".
2. **Migration first, then the backend, then the CMS.** All of it is switched off. Kick Off deals without the new tables; the daily check, the
   writer's list and the players' complaints read them.
3. `npx tsx scripts/local-topics-load.ts --target production --file <private file>`: read what it would do, then the same with `--write`. Twice
   changes nothing; a topic somebody was shown already stays as they saw it. `--remove <slug>` takes one topic out again.
4. **One hour after the new CMS is out**, so that no tab with the old page is open (that page breaks on a topic): `local_desk.ideas.by_country` has
   to be `true`, then `local_desk.ideas.topics` = `true`. The first ideas come within a few minutes.

Settings (`harness.policies`): `local_topics.at_once` (2 topics filled at a time, one a country), `local_topics.numbers` (20 a topic),
`local_topics.numbers_per_day` (40 in all), `content_check.zone_match.written_per_round` (10 of the 20 places of a round at most, for all written
questions; the daily writer counts with the same; the other half always stays for questions that are live). Set far below 10, the daily writer
still writes as many four-option questions as before, and they wait longer for their check. What the checkers refused, and why:

```sql
SELECT w.item_id, w.note, w.decided_at FROM harness.content_write_items w JOIN harness.content_write_requests r ON r.id = w.request_id
 WHERE r.requested_by = 'country topics' AND w.status = 'turned_down' ORDER BY w.decided_at DESC;
```

Off: `local_desk.ideas.topics` = `false`. Nothing is suggested, handed in or opened any more. The line still writes for a topic that is on its
list: "Stop" at the topic on the Local page takes it off. To close one that is open: `is_active` = false in the CMS.

**BACK, ONCE SOMEBODY SAID YES TO A TOPIC: THE SWITCH, NOT SQL.** `local_desk.ideas.topics` = `false`, "Stop" at each topic that is being filled, and
`is_active` = false for each that is open. The tables stay: the topic's row is what keeps its questions hidden and its category the country's
own. The rollbacks of the migrations before this one are closed with it, too, and the backend does not go back behind this release.

Only while every topic is still `ready`: first the server, then `20261231391200_local_topics_rollback.sql`, before all others here. It refuses as soon
as one topic was ever begun, also a stopped one.
