-- Local Desk (HQ -> Local content): master switch starts OFF, no Claude seat is connected until chosen in HQ, and
-- every country starts on wait_for_good (first two weeks wait for Tato's Good after checks a-g pass).
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

INSERT INTO harness.policies (key, value, note) VALUES
  ('local_desk.on', 'false', 'Master switch for the HQ Local Desk endpoints. Starts off; nothing here can switch a country live.'),
  ('local_desk.report_live', 'false', 'When true, marking a fact wrong on Local Desk also sends a report to public.game_reports for live questions. Starts OFF.'),
  ('local_desk.agent_seat', 'null', 'Subscription seat id in harness.accounts for Tato''s local agent (null: none connected yet; chosen in HQ after owner approves).'),
  ('local_desk.gate.ge', '"wait_for_good"', 'Georgia review gate: wait_for_good (first 2 weeks) or spot_check.'),
  ('local_desk.gate.tr', '"wait_for_good"', 'Turkey review gate: wait_for_good (first 2 weeks) or spot_check.'),
  ('local_desk.gate.es', '"wait_for_good"', 'Spain review gate: wait_for_good (first 2 weeks) or spot_check.'),
  ('local_desk.gate.it', '"wait_for_good"', 'Italy review gate: wait_for_good (first 2 weeks) or spot_check.'),
  ('local_desk.gate.uk', '"wait_for_good"', 'UK review gate: wait_for_good (first 2 weeks) or spot_check.'),
  ('local_desk.gate.fr', '"wait_for_good"', 'France review gate: wait_for_good (first 2 weeks) or spot_check.'),
  ('local_desk.gate.de', '"wait_for_good"', 'Germany review gate: wait_for_good (first 2 weeks) or spot_check.'),
  ('local_desk.gate.br', '"wait_for_good"', 'Brazil review gate: wait_for_good (first 2 weeks) or spot_check.')
ON CONFLICT (key) DO NOTHING;
