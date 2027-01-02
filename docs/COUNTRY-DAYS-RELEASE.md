# A country's own day in the daily games: release, switches, way back

**Read first: once the switch `local-content.game.<game>.on` of a game below was ever true, never run a backend from
before that game's country days again.** Such a server
moves an unfinished run of a country's day onto the world's board and starts it anew, puts all countries into one table, and deals the
countries' boards online although their answers are public. The way back is the switch, and a redeploy only of versions that have
`src/modules/daily/daily.countries.ts`.

## The order of switching on, step by step (decided by the owner on 1 January 2027: small tables yes; cup: Played for Both "counts", Top 10 and Horserace "apart" at first)

**A game has one switch for all countries that are on.** On 1 January these are eight: Brazil, England/Scotland, France, Georgia, Germany, Italy, Spain, Turkey. To begin with fewer, switch
countries off first, but that takes their question games away too. One game at a time: the next only when the one before had a good day. Days open at 07:00 Georgia time.

| Step | Do | Look at, and go on only if |
| --- | --- | --- |
| 1 | The migrations `20261231390700` (guests) and `20270102100000` to `20270102100900`, in their order; the release runner does it. They wait at most two or three seconds for a lock; "lock timeout" means: run again. Not between 19:00 and 01:00 | Query A says `t` four times. Players go on starting dailies |
| 2 | Backend, everything switched off | `/health` is well. Start each of the four games once: as before, no country in the answer |
| 3 | Wait until every older server is "Removed" on Railway (up to 30 minutes) | None is left. Not one switch before that |
| 4 | Website | The four games open. A guest at a link to today is asked to sign in. Horserace in Arabic runs from the names to the left |
| 5 | The two owner words and the one for Played for Both: statement B. They switch nothing on | Query C shows three words |
| 6 | **Tic Tac Toe** on: statement D with `grid-daily`. It has no cup | Within the hour query E shows days from tomorrow on for the countries with enough boards. After 07:00 next morning query F: runs with a country, some finished. The server's log on Railway has no "could not be made" |
| 7 | One good day later: **Played for Both**, `shared-player` | The Day Judge reads first, so the first days can take some hours. Query E, next morning query F. Who has the country's day sees two pairs of their own among the first three |
| 8 | One good day later: **Top 10**, `tenable` | Only Wednesdays. Lists were enough for England/Scotland, Germany, France, Spain and Italy; Turkey needs one more, Georgia and Brazil four. Query E by Monday evening, query F on Wednesday after 07:00 |
| 9 | After that Wednesday: **Horserace**, `football-race` | Only Saturdays, and only where the country plays in that day's tournament. Query E by Thursday evening, query F on Saturday after 07:00 |
| 10 | After two weeks of Played for Both and after four Saturdays | The two comparisons further down: solve rate (`AT_HOME`), and how often races are won. Then the owner decides the cup words of Top 10 and Horserace again; a new word counts from the next season |

The guests' switch (`local-content.guests`) is its own step, any time after step 4, and not on the same day as a game, so that it can be told what did what. It begins two days later.

**Switch a game off again at once when** its starts fail (query F stays empty two hours after 07:00 while the world's runs come in), when players get no table, or when the server's log says "Days of the countries could not be made"
(or "Pairs of the countries") two rounds in a row. Nobody loses a game by it.

```sql
-- A: the migrations are there
SELECT (SELECT count(*) = 4 FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'market' AND table_name IN ('grid_daily_runs', 'shared_player_runs', 'tenable_runs', 'football_race_runs')) AS runs_know_a_country,
       to_regclass('harness.guest_days') IS NOT NULL AS guests,
       (SELECT count(*) = 4 FROM pg_constraint WHERE contype = 'c' AND convalidated AND conname LIKE 'chk%market%' AND conrelid::regclass::text IN ('grid_daily_runs', 'shared_player_runs', 'tenable_runs', 'football_race_runs')) AS rules_hold,
       NOT EXISTS (SELECT 1 FROM harness.policies WHERE key ~ '^local-content\.(game\..*\.on|guests)$' AND value = 'true') AS all_off;

-- B: the cup words (a write on production: the owner said them on 1 January 2027)
INSERT INTO harness.policies (key, value, note) VALUES
  ('local-content.game.shared-player.cup', '"counts"', 'Owner, 1 January 2027'), ('local-content.game.tenable.cup', '"apart"', 'Owner, 1 January 2027'), ('local-content.game.football-race.cup', '"apart"', 'Owner, 1 January 2027')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, note = EXCLUDED.note, updated_at = now();

-- C: what is said and what is on
SELECT key, value FROM harness.policies WHERE key LIKE 'local-content.game.%' OR key = 'local-content.on' ORDER BY key;

-- D: one game on ('true') or off ('false'): grid-daily, shared-player, tenable, football-race
INSERT INTO harness.policies (key, value) VALUES ('local-content.game.grid-daily.on', 'true') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();

-- E: the days that are ready
SELECT game, market, count(*) AS days, min(day) AS first, max(day) AS last FROM public.daily_country_days
 WHERE day > (now() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date AND out_at IS NULL AND NOT content ? 'reserved' GROUP BY 1, 2 ORDER BY 1, 2;

-- F: who plays what today ('' is the world's)
SELECT game, market, count(*) AS runs, count(*) FILTER (WHERE done) AS finished FROM (
  SELECT 'grid-daily' AS game, market, done, day FROM public.grid_daily_runs UNION ALL SELECT 'shared-player', market, done, day FROM public.shared_player_runs
  UNION ALL SELECT 'tenable', market, done, day FROM public.tenable_runs UNION ALL SELECT 'football-race', market, done, day FROM public.football_race_runs) r
 WHERE day = (now() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date GROUP BY 1, 2 ORDER BY 1, 2;
```

**The way back, smallest step first**

1. One game: statement D with `false`. Each server knows it within a minute; one that cannot read the switches within ten. New starts get the world's day, who has begun plays on, tables and links stay. Days
   that are ready stay stored and open again when the switch is on again.
2. One country in everything: `local-content.market.<code>.on` = `false`. It switches its question games off too.
3. One wrong day: see "Take one day out".
4. The website alone can go back at any time: an old one plays the countries' days, but shows the wrong table after a switch-off and shares links without the country.
5. The backend: **after the first `true` only to versions that have `daily.countries.ts`.** Before it: back to the release before, then the rollback files, the newest first: the six files `20270102100800`, `100600`, `100500`, `100400`,
   `100200`, `100000` (each is one transaction, and the release runner then runs its migrations again). **Not one further**: the guests' `20261231390700` belongs to the release before, whose backend needs it. No deployment meanwhile: the release runner must not read its list
   while these files change it. They refuse while there is a run of a country's day.

Built for: the daily Tic Tac Toe (a whole board), Played for Both (two of ten pairs), Top 10 (a whole list on Wednesdays) and Horserace (a whole race on Saturdays), each with a part of its own below. A player opens the same card and the same page. At the start the server gives the day of the
player's country if there is one, else the world's. The run keeps it to the end, whatever is switched off or moved to meanwhile.

- **Member:** the country of the profile. **Without an account:** the country of the address, and only the day that has just closed.
- **The world's day** for everybody else: no country, no day there, the country's board was met online, or a switch is off. A country never
  has a day where the world has none of that date.
- **What is not promised:** the world's board is given without a look at who met it online, as it always was. So a player can see a
  board again: one who met both the country's and the world's, or one who opens a link to the world's.
- A table or a review asked for under a country's name is that country's, also after a switch-off, or "not available" (never kept by
  the CDN). It is never the world's under a country's address. When a read of the days fails, a server goes on with the copy it has, which was right
  when it was read, and the CDN may keep an answer made from it.
- After a switch-off a shared link gives somebody new the world's day; who has begun the country's goes on with it.
- Every server reads each minute, in one statement with the switches, which games a country ever had a day of; a game that was on or had one stays in it until the server ends. It knows this before it takes players. Only one
  that could not read it for ten minutes is let in without, and acts as if there were none until it can; a request there may wait up to 0.3 seconds for that. Days are made for later dates only, so a minute hides nothing.
- A server's copy of the world's days and of the countries' can be of different age. When the two do not go together, both are read again before a start gives somebody the world's day.
- **Accepted:** an insert begun a moment before midnight may commit a moment after it. Days are stored about 30 days ahead, so it can only meet a day that was missing until the last minute.
- The world's seed commands and makers keep away from what the countries have. Where the table `daily_country_days` does not exist they work as before; where it is there and cannot be read they
  stop and write nothing.
- While everything is off, and the server has read the days and seen neither the game on nor a country's day of it, no country's day is read, no request asks the database for more than before, and every answer looks as it did. After that an empty start page and a member's table cost one more look at the player's run, also when the game is off again.

## Order

1. After `feat/local-guests` (this branch stands on it). Two migrations, nothing switched on:
   - `20270102100000`: one column and one rule on `grid_daily_runs`, one view, one trigger function. It takes ACCESS EXCLUSIVE on
     `grid_daily_runs`: nobody can start or move a run until it commits. No row is read. Measured on a local table of 2,000 runs
     (production has 1,826): about 9 ms. It gives up after two seconds of waiting for the lock and is run again.
   - `20270102100100`: holds the old rows against the rule, in a transaction of its own, while players go on. Measured: 1 ms.
2. Backend. Everything behaves as before while the switches are off.
3. Wait until every old server is gone (30 minutes). The same servers fill the days, so the old filler, which could give a country's
   board to the world, is gone with them. Nor may anybody run `scripts/grid-daily-seed-days.ts` from an older checkout after that.
   Only then the switch. It is off by default, and while it is off no day of a country is written either.
4. Website: the shared link with its country and the small table. Not needed for the switches: an old website works.

## Switches (HQ settings)

| Key | Means |
| --- | --- |
| `local-content.on` | Everything for countries. Shared with the four question games |
| `local-content.market.<code>.on` | One country. Shared with them too |
| `local-content.game.grid-daily.on` | The daily Tic Tac Toe. **This one turns the days on**: false until the owner says so |
| `days.grid-daily.store`, `.ahead`, `.min-score` | As for the world's days |

With all of them on HQ fills the days by itself, from tomorrow on, up to `.ahead` days, in the same round as the world's days. The first
country board is therefore played the next day. A country gets boards of its own theme only, the best and least met ones first, and
at most two thirds of those that can be played (certified, not switched off): the rest stays for online play. What HQ is asked for on
the world's days ("content wishes") takes from the same allowance while the country is on; a wish that is too big is refused with "Not enough
boards", and a day that no longer fits gets an ordinary board, with a warning in HQ's log. While the switch is off wishes are filled as before. When they are used up it is the world's day again; HQ's list of days
per country is red under ten days.

## To look (read only)

```sql
SELECT market, count(*) FILTER (WHERE day > current_date) AS ahead, max(day) AS last, count(*) FILTER (WHERE content ? 'reserved') AS reserved, count(*) FILTER (WHERE out_at IS NOT NULL) AS out
  FROM public.daily_country_days WHERE game = 'grid-daily' GROUP BY 1 ORDER BY 1;
SELECT market, day, count(*) AS runs, count(*) FILTER (WHERE done) AS finished FROM public.grid_daily_runs WHERE day >= current_date - 7 GROUP BY 1, 2 ORDER BY 2, 1;
```

## A mistake in a stored day

Nobody has to do anything. When a board of a country's day is switched off, or the answers in use now no longer fill its squares, HQ
notices in its next round: a day that has not opened gets another board, and an opened one is taken out, so whoever starts from then on gets
the world's board and who has begun plays on. HQ's log says so. A board the new answers have not been checked against yet stays.

## Take one day out

An opened day is never changed, nor one that somebody has a run of, whatever the clock says: the database refuses it. Taken out, nobody new gets it from that moment on, on any server, and who has begun plays on. It is a production write: the owner's yes first.

```sql
UPDATE public.daily_country_days SET out_at = now() WHERE game = 'grid-daily' AND market = 'tr' AND day = '2027-01-10' AND out_at IS NULL;
```

## Way back

1. `local-content.game.grid-daily.on` = false. Each server reads the switches once a minute: new starts get the world's board within a
   minute. If a server cannot read them it keeps the last ones for up to **ten minutes**; then it is off there too. Who has begun plays on.
2. Redeploy only versions that know country days (see the top).
3. The rollback file is only for a release that was never switched on. It refuses while there is a run of a country's day.

## Played for Both: two of ten pairs

A country's day is the world's day of the same date with two of its first three pairs, the easy places, changed for pairs with a club of the
country. **The other eight are the world's own of that very day**: only the two are stored, with the version of the world's day they were
made beside. If the world's day is changed, nobody starts the country's any more: the world's version is looked at in the database at the
very start, not in a server's memory. Before the day opens HQ then puts the pairs beside the new one. **Who has begun plays the ten pairs they began
with to the end**, by the same list of footballers: the database writes the old world's day beside the country's in the moment of the change.
A correction by the seed command unranks and counts only the world's runs: everybody in a country's table played the same ten pairs, and nobody new can start
them. **A world's day that has opened is never deleted, only corrected**: the website lists the days of the world, so a run beside a deleted one would not be found.
The day opens and closes with the world's, by the same clock: without an account nobody gets a pair or an answer of the open day,
neither of the two nor of the eight. The promise is about the **open day itself**. A pair may come back after its rest (60 or 120 days), as
in the world's game today, and the answers of its old, closed day are public then as they are now. Within that rest neither HQ, when it makes or swaps days, nor the
seed command puts a pair of a country into the world's days or the other way round. Swaps and the seed keep 60 days, also for a pair that would rest 120: the longer rest is about
variety, and secrecy needs only closed days.

**The season cup is the owner's decision, and without it the game cannot be switched on.**

| `local-content.game.shared-player.cup` | Means |
| --- | --- |
| not there, or anything else | The countries' pairs are off, whatever the switch says. Nothing is made, nobody gets one |
| `"counts"` | A run of a country's day counts for the cup like any other |
| `"apart"` | It does not count for the cup. Coins, streak and the day's table are the same |

- **It holds for a whole season.** Changed once a country's day of the game has opened, the new word counts from the next season on: the database keeps
  the old one for the running season in `local-content.game.shared-player.cup.until`. Before that it changes at once.
  Runs of the day that is open at a reset and finished after it belong to the new season, so a word changed on that day holds from the season after.
- Taken away, the game is off at once: every start of a country's day asks for the word in the database, once before and once under the day's lock, and unreadable means the world's day.
- With `"apart"` only the points stay out. The day is a finished daily all the same (Daily Hero, the days shown beside the cup). What is made
  of cup points (All-Rounder, Team of the Season) follows the points.

1. Migrations `20270102100200` (one column and one rule on `shared_player_runs`, about 22,000 runs; no row is read under the lock) and
   `20270102100300` (holds the old rows against the rule while players go on). `20270102100400` (one trigger on HQ's settings, for the cup word)
   and `20270102100500` (one trigger on `shared_player_days`, for what a run was begun with): a moment each, no row is read. Then the
   backend, then wait until the old servers are gone. Then the website: an old one shows the wrong table after a switch-off and
   shares links without the country.
2. The owner's word: `local-content.game.shared-player.cup`. Then `local-content.game.shared-player.on` = true.
3. In its next rounds HQ makes the pairs of the coming days, ten days a round. The Day Judge reads them before they are stored, as it
   reads the world's (its reading is called `shared-player:tr`). The first country day is played the day after it is stored.

- "Easy" means easy for the country's own players: they solve such pairs far more often than others do (Turkey: 67 of 100 against 28).
  That is measured on 151 answers only, so the maker counts on less. **After two weeks switched on, compare the solve rate of the countries' pairs and of the
  world's pairs in the same places again** (query below) **and correct `AT_HOME`** in `harness.days.pairs.countries.ts`: it is right when both are solved about equally often.
- A pair rests 60 days in a country's days and after the world had it. The world's own days leave a country's pairs alone for their usual 120 (easy: 60).
- A pair of the country that the world's day has in an easy place already counts as one and stays.
- Two pairs are the aim, not a promise. When too few go with the day it has one, and with none it is the world's day. A pair whose best answers are not all in
  the list of footballers the world's day was made from is not taken.
- `local-content.places.shared-player`: 1 to 3 pairs instead of two.
- The separate table on the public game page shows the world's while the game is off for countries. The result of a run shows its own.
- Way back: the switch off, as above. The rollback file is only for a release that was never switched on.
- Finding pairs gives way to the players on the same server: about 11 ms at most at a time.

**A mistake in a country's pairs corrects itself; nobody has to be there.** A day that has not opened is deleted and made anew, and an opened one is taken
out: whoever starts from then on gets the world's day, and who has begun plays on. It happens when
- the facts of today rule a shown answer out. Looked at every night with the world's days, under `hurt.auto`. The world's wrong days and the countries' of one night count together: with more than `hurt.most`
  nothing is changed on either side, and HQ's log says that a person has to look at the facts. It is a brake against bad data, not an exact count: a few days that a second
  server finishes in the same minute can be missing in it, and a look at the countries that fails does not hold up the world's corrections;
- players reported the pair and both checkers call it wrong, or somebody marks it Bad in HQ. That pair is not given to any country again.

A refused answer that turns out right is still added by a person here.

Solve rate after two weeks (read only; `at` counts from 0):

```sql
WITH runs AS (
  SELECT r.market, r.day, x.n::int - 1 AS at, (x.res->>'pid') IS NOT NULL AS right_ FROM public.shared_player_runs r, jsonb_array_elements(r.state->'res') WITH ORDINALITY AS x (res, n)
   WHERE r.market <> '' AND r.done AND r.ranked AND r.day >= current_date - 14 AND x.n <= 3)
SELECT runs.market, EXISTS (SELECT 1 FROM jsonb_array_elements(d.content->'pairs') p WHERE (p->>'at')::int = runs.at) AS of_the_country, count(*) AS answers, round(100.0 * avg(right_::int), 1) AS right_of_100
  FROM runs JOIN public.daily_country_days d ON d.game = 'shared-player' AND d.market = runs.market AND d.day = runs.day GROUP BY 1, 2 ORDER BY 1, 2;
```

## Top 10: a list of the country on Wednesdays

On Wednesdays the whole list is about the country's own league or footballers; on the other six days it is the world's. Everything said of the daily
Tic Tac Toe holds here (one run a day, whole day the country's, guests only the day that is over, begun runs stay).

- **As hard as the world's list of that Wednesday** (easy, medium or hard), because the season cup adds both up. When no list of that level is left the country
  has the world's day that week.
- **None for a country with fewer than four weeks of lists**, counting those already on its coming days. It is counted before the lists are chosen and once more when they are stored. The lists are the ones that wait in HQ for the world's days; a country
  uses them up like the world does, so no day and no room ever has them again. Counted on production on 1 January 2027, unused: England/Scotland 34 and more, Germany 14,
  Netherlands 10, France 7, Spain 5, Italy 4, **Turkey 3, Portugal 2, Argentina, Brazil and Georgia none**: these five get no day until lists are added.
- The world's days still draw from the same lists. A country with few of them can lose its days that way; HQ's table of days per country shows it.
- `local-content.game.tenable.cup`: the owner's word, as for Played for Both: `"counts"` or `"apart"`, for a whole season, and without it the game cannot be switched on.
- A correction of the world's list by its seed command leaves a country's runs alone, with their place and rewards.
- If the world's list of an open Wednesday is corrected to an easier or harder one, nobody new starts the country's; who has begun goes on.
- The seed command refuses a list that is on a country's day, one that stands in the place of such a list, and one with the same ten answers.
- Mistakes correct themselves in the same way: a list that was corrected, taken out or called bad in HQ since, or that players reported and both checkers call wrong. Its wrong days count
  against the same `hurt.most` of a night.
- The Day Judge reads each list before it is stored (its reading is called `tenable:tr`).

1. Migrations `20270102100600` (one column and one rule on `tenable_runs`; no row is read under the lock) and `20270102100700` (holds the old rows against the rule).
   Then the backend, then wait until the old servers are gone, then the website.
2. The owner's word, then `local-content.game.tenable.on` = true. `days.tenable.store`, `.ahead` and `.judge` as for the world's days.
3. Way back: the switch off. Never a backend from before this one once it was on. The rollback file is only for a release that was never switched on.

## Horserace: a race with the country's own team on Saturdays

On Saturdays one of the four nations is the country's own; on the other six days it is the world's race. Whole day the country's, one run a day, guests only the day that
is over, begun runs stay, as in Top 10.

- **The level of the world's race**, as far as a program can tell: the same tournament, dealt by the game's own dealer, and the strongest of the four leads about the same share of
  the numbers (at most 5 in 100 apart). Where no such race exists the country has the world's.
- **That is likeness, not a measured level.** Over 30 days of December 2026 that share had nothing to do with how often a race was really won (correlation 0.01; races were won by 0 to 85 of 100).
  And players of a country can know their own team better. So before the cup word is `"counts"`, remember that; and **after four Saturdays compare how often the country's race and the world's were won** (query below).
- **The country itself is in its race**, not a neighbour. For the United Kingdom it is England, Scotland, Wales or Northern Ireland.
- **For the eleven countries the server knows a player's country by** (Argentina, Brazil, France, Georgia, Germany, Italy, the Netherlands, Portugal, Spain, Turkey, the United Kingdom).
  Everybody else gets the world's race, Austria and Belgium too. `local-content.market.<code>.on` decides for each.
- Tried on the real races of December and January (9 Saturdays): Italy and the United Kingdom get a race on 8, Germany, France, Portugal and the Netherlands on 7, Turkey on 6, Brazil on 5,
  Argentina and Georgia on 4, Spain on 3. The rest is the world's race: a tournament the country does not play in, or nothing even enough.
- If the world's race of an open Saturday is corrected to one of another tournament, nobody new starts the country's; who has begun races on.
- **Accepted:** a race of the same tournament may be somewhat easier or harder than a world's race that was corrected later the same day.
- Rooms deal from a tournament and a random number and look at no day, the world's or a country's: the same four can come up there, as before.
- No four nations race twice, in the world's days or any country's: HQ's makers, repairs and the undo of a repair keep to it, and ask the database each time. The seed command keeps away from the countries' races; that the days in its own file differ is up to whoever makes the file.
- `local-content.game.football-race.cup`: the owner's word, `"counts"` or `"apart"`, for a whole season; without it the game cannot be switched on.
- Nobody reads these days; they are numbers. A race whose numbers were corrected since is taken out or made anew by itself, and counts against `hurt.most`. A correction of the world's race by its
  seed command leaves a country's runs alone.
- HQ keeps no race as an item, so a report says whose race of which day it is about, and a person looks.

1. Migrations `20270102100800` (one column and one rule on `football_race_runs`; no row is read under the lock) and `20270102100900`. Then the backend, then wait until the old servers are gone, then the website.
2. The owner's word, then `local-content.game.football-race.on` = true.
3. Way back: the switch off. Never a backend from before this one once it was on.

```sql
SELECT (market <> '') AS of_a_country, count(*) AS runs, round(100.0 * avg((score >= 900)::int), 1) AS won_of_100
  FROM public.football_race_runs WHERE done AND ranked AND extract(dow FROM day) = 6 AND day >= current_date - 28 GROUP BY 1;
```
