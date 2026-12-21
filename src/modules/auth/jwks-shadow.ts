import { randomUUID } from 'node:crypto';
import { logger } from '../../core/logger.js';
import { AuthenticationError } from '../../core/errors.js';
import type { AuthIdentity } from '../../core/types.js';

const DAY = 86_400_000;
const MAX_PENDING = 32;
type Outcome = { status: 'valid'; identity: AuthIdentity } | { status: 'invalid' | 'unavailable' };

async function outcome(check: Promise<AuthIdentity>): Promise<Outcome> {
  try {
    return { status: 'valid', identity: await check };
  } catch (error) {
    return { status: error instanceof AuthenticationError ? 'invalid' : 'unavailable' };
  }
}

// One fixed UTC window across restarts and replicas. Never store tokens or identity values.
export class JwksShadow {
  private readonly counts: Record<string, number> = {};
  private readonly run = randomUUID();
  private pending = 0;
  private readonly start = Date.parse(process.env.SUPABASE_JWKS_SHADOW_START ?? '');
  private readonly end = this.start + DAY;
  private timer?: NodeJS.Timeout;

  private increment(key: string, amount = 1) {
    this.counts[key] = (this.counts[key] ?? 0) + amount;
  }

  private readonly report = () => {
    logger.info({
      run: this.run, windowStart: this.start, windowEnd: this.end, replica: process.env.RAILWAY_REPLICA_ID,
      pending: this.pending, counts: { ...this.counts },
    }, 'JWKS shadow totals');
    if (Date.now() >= this.end && !this.pending) {
      clearInterval(this.timer);
      process.off('exit', this.report);
    }
  };

  observe(primary: Promise<AuthIdentity>, verify: () => Promise<AuthIdentity>) {
    const now = Date.now();
    if (!(now >= this.start && now < this.end)) return;
    if (!this.timer) {
      this.timer = setInterval(this.report, 60_000).unref();
      process.once('exit', this.report);
      setImmediate(this.report);
    }
    this.increment('attempts');
    if (this.pending >= MAX_PENDING) {
      this.increment('skipped');
      return;
    }
    this.pending++;
    const live = outcome(primary);
    // Start on the next event-loop turn. The caller only awaits the original promise.
    setImmediate(() => {
      const started = performance.now();
      const candidate = outcome(Promise.resolve().then(verify)).then(result => {
        this.increment('jwksMs', Math.round(performance.now() - started));
        return result;
      });
      void Promise.all([live, candidate]).then(([actual, shadow]) => {
        this.increment(actual.status + '_' + shadow.status);
        if (actual.status === 'valid' && shadow.status === 'valid') {
          const a = actual.identity;
          const b = shadow.identity;
          if (a.subject !== b.subject) this.increment('subjectMismatch');
          if ((a.email || '') !== (b.email || '')) this.increment('emailMismatch');
          if ((a.phoneNumber || '') !== (b.phoneNumber || '')) this.increment('phoneMismatch');
          if (Boolean(a.phoneVerifiedAt) !== Boolean(b.phoneVerifiedAt)) this.increment('phoneVerifiedMismatch');
        }
      }).catch(() => this.increment('observerErrors')).finally(() => { this.pending--; });
    });
  }
}
