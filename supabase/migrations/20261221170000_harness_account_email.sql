-- Which Claude/Codex login each agent seat is, so the team knows which account to
-- switch to. Set from the HQ Subscriptions cards; the address stays in the
-- database only (the code repos are public).
ALTER TABLE harness.accounts
  ADD COLUMN IF NOT EXISTS email text
    CHECK (email IS NULL OR (length(email) <= 254 AND email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'));
