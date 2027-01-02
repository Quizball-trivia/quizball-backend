ALTER TABLE harness.doubt_checks ADD COLUMN report_complaint_id uuid;
CREATE UNIQUE INDEX doubt_report_once ON harness.doubt_checks (report_complaint_id) WHERE report_complaint_id IS NOT NULL AND state <> 'dropped';
INSERT INTO harness.policies (key, value, note) VALUES
 ('reports.evidence', 'false', 'Look up identifiable factual reports within the existing daily doubt budget.'),
 ('reports.groups', 'false', 'Group picture and app reports in HQ by day, game and known item.')
ON CONFLICT DO NOTHING;
