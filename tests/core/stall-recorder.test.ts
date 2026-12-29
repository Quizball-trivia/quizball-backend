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
    for (const name of ['stall-profile', 'stall-recorder', 'stall-recorder.worker']) {
      const source = readFileSync(new URL(`../../src/core/${name}.ts`, import.meta.url), 'utf8');
      writeFileSync(join(dir, `${name}.js`), ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText);
    }
    writeFileSync(join(dir, 'server.js'), `
      import { startStallRecorder } from './stall-recorder.js';
      const keep = setInterval(() => undefined, 1_000);
      const stop = startStallRecorder({ stallMs: 400, onReport: async (report) => { console.log(JSON.stringify(report)); clearInterval(keep); await stop(); } });
      function sortEveryName() { const end = Date.now() + 900; while (Date.now() < end) JSON.stringify(Array.from({ length: 500 }, (_, i) => ({ i }))); }
      setTimeout(function refreshTimer() { sortEveryName(); }, 1_500);
    `);
    const { stdout, stderr, status } = spawnSync(process.execPath, [join(dir, 'server.js')], { encoding: 'utf8', timeout: 25_000 });
    expect(stderr).toBe('');
    expect(status).toBe(0);
    const report = JSON.parse(stdout) as { stoppedMs: number; under: string[] };
    expect(report.stoppedMs).toBeGreaterThanOrEqual(400);
    expect(report.under.join('\n')).toMatch(/sortEveryName.*server\.js:5[\s\S]*refreshTimer|refreshTimer[\s\S]*sortEveryName/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
