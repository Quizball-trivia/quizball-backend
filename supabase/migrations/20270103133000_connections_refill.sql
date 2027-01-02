INSERT INTO harness.policies (key, value, note) VALUES
  ('rooms.conexiones.refill', 'false', 'Make missing Connections room boards at night. Both independent checkers must solve each group and approve the level.')
ON CONFLICT (key) DO NOTHING;
