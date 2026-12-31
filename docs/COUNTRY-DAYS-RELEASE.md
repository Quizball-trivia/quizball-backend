# A country's own day in the daily games: release, switches, way back

**Read first: once `local-content.game.grid-daily.on` or `local-content.game.shared-player.on` was ever true, never run a backend from
before that game's country days again.** Such a server
moves an unfinished run of a country's day onto the world's board and starts it anew, puts all countries into one table, and deals the
countries' boards online although their answers are public. The way back is the switch, and a redeploy only of versions that have
`src/modules/daily/daily.countries.ts`.

Built for: the daily Tic Tac Toe (a whole board) and Played for Both (two of ten pairs, see its own part below). A player opens the same card and the same page. At the start the server gives the day of the
player's country if there is one, else the world's. The run keeps it to the end, whatever is switched off or moved to meanwhile.

- **Member:** the country of the profile. **Without an account:** the country of the address, and only the day that has just closed.
- **The world's day** for everybody else: no country, no day there, the country's board was met online, or a switch is off. A country never
  has a day where the world has none of that date.
- **What is not promised:** the world's board is given without a look at who met it online, as it always was. So a player can see a
  board again: one who met both the country's and the world's, or one who opens a link to the world's.
- A table or a review asked for under a country's name is that country's, also after a switch-off, or "not available" (never kept by
  the CDN). It is never the world's under a country's address.
- While everything is off, no country's day is read or waited for, and every answer looks as it did before.

## Order

1. After `feat/local-guests` (this branch stands on it). Two migrations, nothing switched on:
   - `20261231391000`: one column and one rule on `grid_daily_runs`, one view, one trigger function. It takes ACCESS EXCLUSIVE on
     `grid_daily_runs`: nobody can start or move a run until it commits. No row is read. Measured on a local table of 2,000 runs
     (production has 1,826): about 9 ms. It gives up after two seconds of waiting for the lock and is run again.
   - `20261231391100`: holds the old rows against the rule, in a transaction of its own, while players go on. Measured: 1 ms.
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

An opened day is never changed. Taken out, nobody new gets it from that moment on, on any server, and who has begun plays on. It is a production write: the owner's yes first.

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
made beside. If the world's day is changed before it opens, nobody starts the country's until HQ has put its pairs beside the new one.
The day opens and closes with the world's, by the same clock: without an account nobody gets a pair or an answer of the open day,
neither of the two nor of the eight.

**The season cup is the owner's decision, and without it the game cannot be switched on.**

| `local-content.game.shared-player.cup` | Means |
| --- | --- |
| not there, or anything else | The countries' pairs are off, whatever the switch says. Nothing is made, nobody gets one |
| `"counts"` | A run of a country's day counts for the cup like any other |
| `"apart"` | It does not count for the cup. Coins, streak and the day's table are the same |

The cup is worked out at the end of the season by the word that stands then, for all runs of the season. So say it once and leave it.

1. Migrations `20261231391200` (one column and one rule on `shared_player_runs`, about 22,000 runs; no row is read under the lock) and
   `20261231391300` (holds the old rows against the rule while players go on). Then the backend, then wait until the old servers are gone.
2. The owner's word: `local-content.game.shared-player.cup`. Then `local-content.game.shared-player.on` = true.
3. In its next rounds HQ makes the pairs of the coming days, ten days a round. The Day Judge reads them before they are stored, as it
   reads the world's (its reading is called `shared-player:tr`). The first country day is played the day after it is stored.

- "Easy" means easy for the country's own players: they solve such pairs far more often than others do (Turkey: 67 of 100 against 28).
- A pair rests 60 days in a country's days and after the world had it. The world's own days leave a country's pairs alone for their usual 120 (easy: 60).
- A pair of the country that the world's day has in an easy place already counts as one and stays.
- When a country has too few pairs left a day has one, or none: then it is the world's day.
- `local-content.places.shared-player`: 1 to 3 pairs instead of two.
- Way back: the switch off, as above. The rollback file is only for a release that was never switched on.
- What HQ corrects in the world's days (a refused answer added, a doubt repaired) it does not correct in a country's two pairs: that waits for a person.
