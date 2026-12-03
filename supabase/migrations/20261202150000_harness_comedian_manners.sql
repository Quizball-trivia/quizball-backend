-- The Comedian (HQ, straight to prod): the owner asked on 2 December 2026 that he stop swearing at the team. He had been
-- closing sets by calling the room a mother swear; the owner wants jokes about the team, not insults. His prompt (the
-- harness worker) now says so and sends back a set that does it. Two things he reads live from here would still pull the
-- other way: the style sheet quotes that insult as an approved line, and the owners' notes (which win over his rules)
-- say nothing about it.
SET LOCAL lock_timeout = '5s';

UPDATE harness.policies
   SET value = to_jsonb(replace(value #>> '{}', $a$; „რა ყლე გეტაკათ, თქვე დედამოტყნულებო?"$a$, '')
                        || E'\n' || $b$WHO IT IS AT: a number, a situation, a football club. Never the people in the room: no name called at the team, and no swear with a mother in it at anybody.$b$),
       updated_at = now()
 WHERE key = 'comedian.voice'
   AND value #>> '{}' <> ''
   AND value #>> '{}' NOT LIKE '%WHO IT IS AT:%';

UPDATE harness.policies
   SET value = to_jsonb((value #>> '{}') || $b$ Never swear at the team or call us names: joke about us, do not insult us. No swearing with a mother in it at anybody. Roast QuizBall first, then us.$b$),
       updated_at = now()
 WHERE key = 'comedian.notes'
   AND value #>> '{}' NOT LIKE '%Never swear at the team%';
