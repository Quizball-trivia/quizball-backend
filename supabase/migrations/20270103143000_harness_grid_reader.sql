INSERT INTO harness.policies (key,value,note) VALUES
 ('days.grid-daily.judge','false','Read daily Tic Tac Toe boards and a nightly online sample. Two independent readers can quarantine online boards. Changing future days also needs days.readers.replace.')
ON CONFLICT (key) DO NOTHING;
