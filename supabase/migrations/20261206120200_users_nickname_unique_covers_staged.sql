-- migrate:no-transaction
-- Staged roster bots keep their names reserved: without this a player could take a staged bot's nickname and the
-- batch's activation would then hit the unique index. Replaces uq_users_lower_nickname_claimable (dropped next).
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS uq_users_lower_nickname_reserved
  ON public.users (lower(nickname))
  WHERE (is_ai = false OR ai_kind IN ('persistent', 'staged'))
    AND is_deleted = false
    AND deleted_at IS NULL
    AND pending_deletion_at IS NULL
    AND nickname IS NOT NULL
    AND length(nickname) > 0;
