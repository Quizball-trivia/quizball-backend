# "People who can work here": release and rollback

An editor of HQ who is no admin has up to three pages, each a right of its own: local questions, goals, doubtful answers.
Rights are ticked in HQ, Local questions, tab Manage, box "People who can work here".

**Give no right until every old server is gone.** A server from before this release knows no rights: it opens local
questions to everybody who is active in the box, also to somebody who has goals alone. Old servers stay up to 30 minutes
after a deploy to end their games.

1. Release the backend (migration `20261231360000`), then the CMS.
2. Wait until no old backend server is left (Railway: every older deployment is "Removed").
3. Only then change rights in the box. Somebody who is an admin loses that role first: the box takes no admins.

Rollback: take goals and doubtful answers away from everybody in the box, and whoever has no local questions out of it.
Then the CMS, then the backend, and when no new server is left the migration's rollback file.
