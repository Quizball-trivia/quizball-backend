import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export type FactGateGame = 'darts501' | 'tenable';

export interface FactGateOptions {
  game: FactGateGame;
  filePath: string;
  targetKind: 'local' | 'staging' | 'production';
  write: boolean;
  /** Overrides for testing or custom private-store layouts. */
  env?: NodeJS.ProcessEnv;
}

const firstExisting = (candidates: readonly (string | undefined)[]): string | null => {
  for (const c of candidates) {
    if (c && existsSync(c)) return c;
  }
  return null;
};

/**
 * Runs the private independent fact verifier against a candidate board file before any loader writes to the database.
 * Exits/throws on any figure mismatch (verifier exit code 2) or operational error. Fails closed on `--target production --write`
 * if the verifier or facts database helper is unavailable (unless FACT_GATE_SKIP=1 is explicitly set).
 */
export function assertFactGate(opts: FactGateOptions): { ran: boolean; summary: string } {
  const env = opts.env ?? process.env;
  if (env.FACT_GATE_SKIP === '1') {
    return { ran: false, summary: 'skipped (FACT_GATE_SKIP=1)' };
  }
  const home = homedir();
  const explicitScript = env.FACT_VERIFY_SCRIPT;
  const script = explicitScript
    ? (existsSync(explicitScript) ? explicitScript : null)
    : firstExisting([
        join(home, 'quizball-private', 'fact-verify', 'verify.py'),
        join(home, 'dev', 'quizball-private', 'fact-verify', 'verify.py'),
      ]);
  const factsSql = firstExisting([
    env.FACTS_SQL,
    join(home, 'quizball-private', 'facts', 'sql'),
    join(home, 'dev', 'quizball-private', 'facts', 'sql'),
  ]);

  if (!script || (!explicitScript && !factsSql)) {
    const missing = !script ? 'verify.py' : 'facts/sql';
    if (opts.targetKind === 'production' && opts.write) {
      throw new Error(
        `Fact gate blocked production write for ${opts.game}: ${missing} not found. Run from the data server where the independent facts database lives (or set FACT_VERIFY_SCRIPT / FACTS_SQL).`,
      );
    }
    const note = `Fact gate skipped (${opts.targetKind}, ${opts.write ? 'write' : 'dry-run'}): ${missing} not present on this machine.`;
    console.log(note);
    return { ran: false, summary: note };
  }

  const args = [script, '--game', opts.game, '--file', resolve(opts.filePath), '--gate', '--ignore-window'];
  if (factsSql) args.push('--facts-sql', factsSql);

  const res = spawnSync(env.FACT_VERIFY_PYTHON ?? 'python3', args, { encoding: 'utf8', env });
  if (res.error) {
    throw new Error(`Fact gate failed to launch for ${opts.game}: ${res.error.message}`);
  }
  const out = (res.stdout ?? '').trim();
  const err = (res.stderr ?? '').trim();
  if (res.status === 0) {
    if (out) console.log(`Fact gate passed: ${out}`);
    return { ran: true, summary: out };
  }
  if (res.status === 2) {
    throw new Error(`Fact gate stopped ${opts.game} load — wrong figure(s) against independent records:\n${err || out}`);
  }
  throw new Error(`Fact gate error (exit ${res.status ?? 'null'}) for ${opts.game}: ${err || out}`);
}
