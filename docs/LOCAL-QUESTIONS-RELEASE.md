# Local questions by the regular line: release and rollback

An order for a country, on the Local page or in HQ's "Ask for content" for Daily challenges, goes through the same agents as
every other question. It ends in the bank as `visibility = 'local'`: for players of that country, in the solo games, and
nowhere else. Players see nothing of it before the owner switches it on (`local-content.on`, the country, the places) and a
question has passed the country's gate.

**The order counts. Do not open `local_desk.orders_on` before step 5.** An old server cannot list a question that is
`local`, and an old worker does not hold a new question against the local ones.

| Step | Do | Look at, before the next step |
| --- | --- | --- |
| 1 | Backend (migrations `20261231390000`, `390100`, `390200`, `390250`) | `/health` is well. The four migrations are in `supabase_migrations.schema_migrations`. A migration that gave up on a lock changes nothing: run the release again. `SELECT count(*) FROM questions WHERE visibility = 'local'` is 0. |
| 2 | Wait until the old backend servers are gone (up to 30 minutes) | Railway: every older deployment is "Removed". |
| 3 | Agents: restart the one worker | `SELECT skill, seen_at FROM harness.worker_skills WHERE skill LIKE 'local_%'` has `local_line:moneyDrop`, seen in the last minutes. The next Kick Off question goes in as usual. |
| 4 | CMS | HQ, Local: the cards open, and a decision can be taken and undone. HQ, Ask for content, Daily challenges with a country: no category is asked for. |
| 5 | `local_desk.orders_on` = `"admins"` | One admin orders **one** question. Players' switches stay off. |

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

A decision taken between steps 1 and 4 on the old page counts for the text on the card at that moment. One taken on an old
server (before step 2 is over) opens nothing: the card comes back.

## The draw in the four solo games (migration `20261231390300`)

Money Drop, Career Path, Missing XI and Countdown can deal questions of the player's own country. It may go out with the
steps above or after them. The switches stay as they are, so no player sees anything new.

| Look at | It must say |
| --- | --- |
| `SELECT count(*) FROM questions q JOIN harness.local_desk_questions d ON d.id = q.id WHERE q.visibility = 'local'` | As many as stood ready on the desk's own shelf: they joined the bank under their own ids, so a report or a doubt finds them. |
| A Money Drop and a Career Path as a player | As before. |

Switching a country on (the owner alone): its questions need a Good first (gate `wait_for_good`), then
`local-content.market.<country>.on`, `local-content.places.<game>` = 1, and last `local-content.on`. A server learns of a
switch within a minute, the database at once. The country is the one in the player's profile. Guests get the world's set.

An old server beside a new one: it knows the draw for Money Drop alone, and gives way to the world's question in a game that a
new server has prepared.

## Rollback

1. `local_desk.orders_on` = `"off"`, and wait until no old question is being written.
2. CMS, then agents, then the backend, each to the release before. Wait until the new servers are gone.
3. The rollback files, the newest first: `20261231390300`, `20261231390250`, `20261231390200`, `20261231390000` (this one also undoes `390100`).

What was under way for a country, or was turned down, is closed for good, so it cannot come out for everybody. Questions that
are in the bank are archived. The regular line goes on as before.
