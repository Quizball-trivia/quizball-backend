import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

// Run as it is on a server: compiled, in a process of its own (the recorder needs a real main thread to watch).
it('names the function that made a server stand still', { timeout: 30_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'stall-'));
  try {
    writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
    writeFileSync(join(dir, 'logger.js'), 'export const logger = { warn() {} };');
    for (const name of ['stall-stacks', 'stall-recorder', 'stall-recorder.worker']) {
      const source = readFileSync(new URL(`../../src/core/${name}.ts`, import.meta.url), 'utf8');
      writeFileSync(join(dir, `${name}.js`), ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText);
    }
    writeFileSync(join(dir, 'server.js'), `
      import { startStallRecorder } from './stall-recorder.js';
      const keep = setInterval(() => undefined, 1_000);
      let hooks = 0;
      const hook = Error.prepareStackTrace = (error) => { hooks += 1; throw error; };
      const stop = startStallRecorder({ onReport: async (report) => { console.log(JSON.stringify({ ...report, hooks, back: Error.prepareStackTrace === hook })); clearInterval(keep); clearInterval(again); await stop(); } });
      function sortEveryName() { const end = Date.now() + 900; while (Date.now() < end) JSON.stringify(Array.from({ length: 500 }, (_, i) => ({ i }))); }
      const odd = { ['player|someone@example.test']() { sortEveryName(); return 1; }, ['two\\nlines@example.test']() { return this['player|someone@example.test']() + 1; } };
      // Again until it is reported: on a slow computer the recorder may not be watching yet the first time.
      const again = setInterval(function refreshTimer() { odd['two\\nlines@example.test'](); }, 1_500);
    `);
    const { stdout, stderr, status } = spawnSync(process.execPath, [join(dir, 'server.js')], { encoding: 'utf8', timeout: 25_000 });
    expect(stderr).toBe('');
    expect(status).toBe(0);
    expect(stdout).not.toContain('example.test');
    const report = JSON.parse(stdout) as { stoppedMs: number; under: string[]; hooks: number; back: boolean };
    // The process's own way of writing stacks is not run in the middle of its work, and is still there afterwards.
    expect(report).toMatchObject({ hooks: 0, back: true });
    expect(report.stoppedMs).toBeGreaterThanOrEqual(850);
    // The engine may have folded the function into the timer that called it: either name leads to the place.
    expect(report.under.join('\n')).toMatch(/(sortEveryName|refreshTimer) .*server\.js:/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('leaves the server alone when its thread cannot start, and never keeps it open', { timeout: 30_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'stall-'));
  try {
    writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
    writeFileSync(join(dir, 'logger.js'), 'export const logger = { warn(_data, text) { console.log(text); globalThis.told = true; } };');
    const source = readFileSync(new URL('../../src/core/stall-recorder.ts', import.meta.url), 'utf8');
    writeFileSync(join(dir, 'stall-recorder.js'), ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText);
    writeFileSync(join(dir, 'server.js'), "import { startStallRecorder } from './stall-recorder.js'; startStallRecorder(); const since = Date.now(); const look = setInterval(() => { if (globalThis.told || Date.now() - since > 15_000) { clearInterval(look); console.log('still serving'); } }, 50);");
    const run = spawnSync(process.execPath, [join(dir, 'server.js')], { encoding: 'utf8', timeout: 25_000 });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('Stall recorder stopped');
    expect(run.stdout).toContain('still serving');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
