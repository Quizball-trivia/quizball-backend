import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertFactGate } from '../../src/modules/harness/fact-gate.js';

describe('loader fact gate (Darts 501 and Top 10)', () => {
  let dir = '';
  let okScript = '';
  let wrongScript = '';
  let candidateFile = '';

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'fact-gate-test-'));
    okScript = join(dir, 'ok.py');
    wrongScript = join(dir, 'wrong.py');
    candidateFile = join(dir, 'invented.json');
    writeFileSync(candidateFile, JSON.stringify({ items: [] }));
    writeFileSync(okScript, 'import sys\nprint("checked 1 board: 1 right, 0 wrong")\nsys.exit(0)\n');
    writeFileSync(wrongScript, 'import sys\nprint("WRONG moon-board: Vento claimed=99 record=12", file=sys.stderr)\nsys.exit(2)\n');
    chmodSync(okScript, 0o700);
    chmodSync(wrongScript, 0o700);
  });

  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('passes when the independent verifier exits 0', () => {
    const res = assertFactGate({
      game: 'darts501',
      filePath: candidateFile,
      targetKind: 'production',
      write: true,
      env: { ...process.env, FACT_VERIFY_SCRIPT: okScript, FACTS_SQL: okScript },
    });
    expect(res.ran).toBe(true);
    expect(res.summary).toContain('1 right, 0 wrong');
  });

  it('stops the load when the independent verifier finds a wrong figure (exit 2)', () => {
    expect(() => assertFactGate({
      game: 'tenable',
      filePath: candidateFile,
      targetKind: 'production',
      write: true,
      env: { ...process.env, FACT_VERIFY_SCRIPT: wrongScript, FACTS_SQL: okScript },
    })).toThrow(/Fact gate stopped tenable load.*Vento claimed=99 record=12/s);
  });

  it('fails closed on production --write when the verifier is missing, but allows local dry-runs', () => {
    const missing = join(dir, 'missing.py');
    expect(() => assertFactGate({
      game: 'darts501',
      filePath: candidateFile,
      targetKind: 'production',
      write: true,
      env: { ...process.env, FACT_VERIFY_SCRIPT: missing, FACTS_SQL: missing },
    })).toThrow(/Fact gate blocked production write/);

    const dry = assertFactGate({
      game: 'darts501',
      filePath: candidateFile,
      targetKind: 'local',
      write: false,
      env: { ...process.env, FACT_VERIFY_SCRIPT: missing, FACTS_SQL: missing },
    });
    expect(dry.ran).toBe(false);
  });
});
