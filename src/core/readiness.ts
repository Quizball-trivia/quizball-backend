import { logger } from './logger.js';

/**
 * Deploy readiness: work a new replica should finish before it takes traffic (Railway switches a deploy over once its
 * health check passes; the previous replicas serve until then). Liveness (/health) never waits on any of this.
 * A gate that never settles cannot hold a deploy back: past READINESS_CAP_MS of uptime the replica is ready anyway.
 * A normal boot needs 55 to 80 s. On an overloaded machine one list alone took 346 s (2026-12-29): with a cap of 200 s
 * that server took players without it, and refused their searches for six minutes. Must stay well below
 * healthcheckTimeout in railway.json, which fails the deploy.
 */
export const READINESS_CAP_MS = 600_000;
/** A list that could not be loaded at boot is asked for again this soon, while the replica still waits outside. Longer than FAILED_RETRY_MS of the lists. */
export const BOOT_RETRY_MS = 6_000;

let openedCold = false;

const gates = new Map<string, () => boolean>();

export function registerReadinessGate(name: string, isReady: () => boolean): void {
  gates.set(name, isReady);
}

const COLD_RETRY_MS = 60_000;

/** Repeats a boot load until it reports that everything is loaded. Never settles before that: only the cap opens a replica without it. */
export async function untilLoaded(load: () => Promise<boolean>): Promise<void> {
  while (!(await load())) {
    const wait = process.uptime() * 1000 < READINESS_CAP_MS ? BOOT_RETRY_MS : COLD_RETRY_MS;
    await new Promise((resolve) => { setTimeout(resolve, wait).unref?.(); });
  }
}

// Boot loaders log their own errors. A failed first attempt must not prevent
// retry on demand. The same uptime cap applies to all warm-ups together.
export function registerWarmup(name: string, first: Promise<void>): void {
  let settled = false;
  const done = () => { settled = true; };
  registerReadinessGate(name, () => settled);
  void first.then(done, done);
}

/** Gates must be cheap and synchronous; one that throws counts as pending (and the cap still applies). */
export function readinessState(uptimeMs: number): { ready: boolean; waiting: string[] } {
  const waiting = [...gates].filter(([, isReady]) => {
    try { return !isReady(); } catch { return true; }
  }).map(([name]) => name);
  if (uptimeMs >= READINESS_CAP_MS) {
    if (waiting.length > 0 && !openedCold) {
      openedCold = true;
      logger.error({ waiting, uptimeMs: Math.round(uptimeMs) }, 'Replica takes traffic before its content is loaded');
    }
    return { ready: true, waiting: [] };
  }
  return { ready: waiting.length === 0, waiting };
}

const backgroundLoads = new Map<string, () => boolean>();
/** A heavy load players need not wait for, but the next server should. */
export function registerBackgroundLoad(name: string, isDone: () => boolean): void {
  backgroundLoads.set(name, isDone);
}

/** Everything a start loads is there. Not before the server has said what that is: 'boot' (main.ts) settles after the last gate is registered. */
export const everythingLoaded = (): boolean => gates.has('boot') && readinessState(0).waiting.length === 0 && [...backgroundLoads.values()].every((isDone) => isDone());

/** Tests only. */
export function resetReadinessGates(): void {
  gates.clear();
  backgroundLoads.clear();
  openedCold = false;
}
