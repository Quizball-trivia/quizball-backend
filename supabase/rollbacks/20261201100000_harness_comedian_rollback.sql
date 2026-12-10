DROP TABLE IF EXISTS harness.report_reactions;
DELETE FROM harness.policies WHERE key IN ('comedian.name', 'comedian.notes', 'comedian.voice');
DELETE FROM harness.jobs WHERE agent_slug = 'comedian' AND kind = 'report';
DELETE FROM harness.reports WHERE agent_slug = 'comedian' OR department = 'home';
DELETE FROM harness.agents WHERE slug = 'comedian' AND NOT EXISTS (SELECT 1 FROM harness.runs WHERE agent_slug = 'comedian');
ALTER TABLE harness.reports DROP CONSTRAINT IF EXISTS harness_reports_department;
ALTER TABLE harness.reports
  ADD CONSTRAINT harness_reports_department CHECK (department IN ('content', 'games', 'competitions', 'marketing', 'partners', 'investors'));

NOTIFY pgrst, 'reload schema';
