# Supabase verification rollout

Default traffic is 0%. Keep SUPABASE_JWKS_URL unset. That legacy setting selects direct verification and bypasses these controls. The gradual path derives its public key endpoint from SUPABASE_URL. No setting promotes traffic automatically.

Before starting, review the full shadow window, account and session checks, database capacity, keys and issuer. The operator and the replicas reject a plan issued before the configured shadow window ends. Staging currently uses HS256. Keep it on the existing path and use isolated ES256 tests in the builder.

Run the compiled command inside the target backend environment with its normal private Redis connection. Use the exact NODE_ENV (staging or prod). The first command only reads the plan. The second clears it immediately in Redis.

```sh
node dist/ops/jwks-rollout.js staging status
node dist/ops/jwks-rollout.js staging off
```

For an approved change, use `node dist/ops/jwks-rollout.js <environment> <percent> <minutes>`. Start at 5, then 25, 50 and 100. Raise only one step at a time. Renew the same step before expiry if needed. Each plan lasts 1 to 1440 minutes. Expiry returns to 0%, including at 100%. A new login or token refresh keeps the same account bucket.

Read the per-replica "JWKS rollout interval" log every minute. Check percent, selected, verified, rejected and fallback counts against HTTP 401/5xx, socket failures, database queueing and latency. Check that cached and refreshed tokens work. A local signature check also requires an active matching Supabase session and an account that is neither banned nor deleted. This adds a database query per selected verification. Measure cost before increasing exposure.

On unexpected rejection, authentication drift, or degraded health use `off` in the affected environment. Replicas reread the setting every five seconds and ignore a stale read after 15 seconds. A key-service or session database error suspends the failing revision locally, attempts to clear the same revision across replicas and falls back to the normal Supabase path. Check both replicas even if Redis reports the plan cleared. Invalid tokens and revoked sessions are rejected and do not trigger a global rollback. Existing open sockets are not force-disconnected.
