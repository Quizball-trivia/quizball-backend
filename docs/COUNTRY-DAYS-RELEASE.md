# A country's own day in the daily games: release, switches, way back

Built for: the daily Tic Tac Toe. A player opens the same card and the same page. At the start the server gives the day of the
player's country if there is one, else the world's. The run keeps it to the end, whatever is switched off or moved to meanwhile.

- **Member:** the country of the profile. **Without an account:** the country of the address, and only the day that has just closed.
- **The world's day** for everybody else: no country, no day there, the board was met online, or a switch is off.

## Order

1. After `feat/local-guests` (this branch stands on it). Migration `20261231391000`: one column on `grid_daily_runs`, one view, one
   trigger function. No long lock, nothing switched on.
2. Backend. Everything behaves as before while the switches are off.
3. Wait until the old servers are gone (30 minutes). A server from before does not know the countries' boards: it would deal them
   online, and would move a country's run onto the world's board.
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
at most two thirds of them: the rest stays for online play. When they are used up it is the world's day again; HQ's list of days
per country is red under ten days.

## To look (read only)

```sql
SELECT market, count(*) FILTER (WHERE day > current_date) AS ahead, max(day) AS last, count(*) FILTER (WHERE content ? 'reserved') AS reserved, count(*) FILTER (WHERE out_at IS NOT NULL) AS out
  FROM public.daily_country_days WHERE game = 'grid-daily' GROUP BY 1 ORDER BY 1;
SELECT market, day, count(*) AS runs, count(*) FILTER (WHERE done) AS finished FROM public.grid_daily_runs WHERE day >= current_date - 7 GROUP BY 1, 2 ORDER BY 2, 1;
```

## Take one day out

An opened day is never changed. Taken out, nobody new gets it, and who has begun plays on. It is a production write: the owner's yes first.

```sql
UPDATE public.daily_country_days SET out_at = now() WHERE game = 'grid-daily' AND market = 'tr' AND day = '2027-01-10' AND out_at IS NULL;
```

## Way back

1. `local-content.game.grid-daily.on` = false. New starts get the world's board within half a minute; who has begun plays on.
2. Only if the backend has to go back too: wait until the last day that was played in a country has closed, or its runs lose their board.
3. The rollback file refuses while there are runs of a country's day. Then leave the column: a server from before does not mind it.
