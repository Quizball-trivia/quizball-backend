import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export type FactGateGame = 'darts501' | 'tenable';

export interface FactGateOptions {
  game: FactGateGame;
  filePath: string;
  targetKind: 'local' | 'staging' | 'production';
  write: boolean;
  /** Optional path to the loader's undo file (also read from FACT_GATE_UNDO_FILE); defaults to scripts/.snapshots/undo-<game>-<target>-<ts>.json when FACT_GATE_SKIP=1. */
  undoFile?: string;
  /** Overrides for testing or custom private-store layouts. */
  env?: NodeJS.ProcessEnv;
}

export interface FactGateResult {
  ran: boolean;
  skipped?: boolean;
  undoFile?: string;
  summary: string;
}

const firstExisting = (candidates: readonly (string | undefined)[]): string | null => {
  for (const c of candidates) {
    if (c && existsSync(c)) return c;
  }
  return null;
};

function recordSkipInUndoFile(undoPath: string, record: Record<string, unknown>): void {
  mkdirSync(dirname(undoPath), { recursive: true });
  let base: Record<string, unknown> = {};
  if (existsSync(undoPath)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(undoPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        base = parsed as Record<string, unknown>;
      }
    } catch {
      // Unreadable or non-JSON file: overwrite with structured undo record rather than losing the audit trail.
    }
  }
  const next = { ...base, factGateSkipped: true, factGateSkipRecord: record };
  writeFileSync(undoPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
}

/**
 * Runs the private independent fact verifier against a candidate board file before any loader writes to the database.
 * Exits/throws on any figure mismatch (verifier exit code 2) or operational error. Fails closed on `--target production --write`
 * if the verifier or facts database helper is unavailable (unless FACT_GATE_SKIP=1 is explicitly set, in which case it warns
 * loudly on stderr and records the bypass in the undo file).
 */
export function assertFactGate(opts: FactGateOptions): FactGateResult {
  const env = opts.env ?? process.env;
  if (env.FACT_GATE_SKIP === '1') {
    const undoPath = resolve(
      opts.undoFile
        ?? env.FACT_GATE_UNDO_FILE
        ?? join('scripts', '.snapshots', `undo-${opts.game}-${opts.targetKind}-${Date.now()}.json`),
    );
    const record = {
      skippedAt: new Date().toISOString(),
      game: opts.game,
      filePath: resolve(opts.filePath),
      targetKind: opts.targetKind,
      write: opts.write,
      reason: 'FACT_GATE_SKIP=1',
    };
    recordSkipInUndoFile(undoPath, record);
    const banner = [
      '========================================================================',
      `WARNING: FACT_GATE_SKIP=1 — INDEPENDENT FACT GATE BYPASSED FOR ${opts.game.toUpperCase()}`,
      `  file: ${record.filePath}`,
      `  target: ${opts.targetKind}  write: ${String(opts.write)}`,
      `  recorded in undo file: ${undoPath}`,
      '========================================================================',
    ].join('\n');
    console.warn(banner);
    return { ran: false, skipped: true, undoFile: undoPath, summary: `skipped (FACT_GATE_SKIP=1; recorded in ${undoPath})` };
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
