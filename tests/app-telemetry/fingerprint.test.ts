import { describe, expect, it } from 'vitest';
import '../setup.js';
import { maskMessage, problemFingerprint, usefulFrame } from '../../src/modules/app-telemetry/app-telemetry.fingerprint.js';

const base = { kind: 'js_error', name: 'TypeError', message: "Cannot read property 'glow' of undefined", stack: 'at spinZorb (address at index.android.bundle:1:12345)' };

describe('maskMessage', () => {
  it('masks numbers, ids and quoted parts, and keeps the sentence', () => {
    expect(maskMessage("Cannot read property 'glow' of undefined")).toBe('Cannot read property <text> of undefined');
    expect(maskMessage('Match 7b7e5a4c-1111-4222-8333-444455556666 has 12 of 20.5 zorbs')).toBe('Match <id> has # of # zorbs');
    expect(maskMessage('Room ab12cd34ef56gh is gone at 0x00ff12')).toBe('Room <id> is gone at <id>');
    expect(maskMessage('GET https://moon.test/a/1?x=2 failed')).toBe('GET <url> failed');
  });

  it('does not take the apostrophe of a word for a quote', () => {
    expect(maskMessage("Can't spin, it doesn't glow")).toBe("Can't spin, it doesn't glow");
    expect(maskMessage("Can't find variable: 'moon'")).toBe("Can't find variable: <text>");
  });

  it('uses the first line only', () => {
    expect(maskMessage('\nZorb stopped\n  in Moon (at Moon.tsx:3)')).toBe('Zorb stopped');
  });
});

describe('usefulFrame', () => {
  it('reads Hermes, JavaScriptCore, Java, iOS and Android native frames without line numbers', () => {
    expect(usefulFrame('Error: x\n    at spinZorb (address at index.android.bundle:1:12345)')).toBe('spinZorb');
    expect(usefulFrame('spinZorb@main.jsbundle:1:12345\nglobal code@main.jsbundle:1:1')).toBe('spinZorb');
    expect(usefulFrame('at com.moon.zorb.Spinner.spin(Spinner.java:120)')).toBe('com.moon.zorb.Spinner.spin Spinner.java');
    expect(usefulFrame('0   libsystem_kernel.dylib  0x00000001 __pthread_kill + 8\n1   Moon  0x0000000104a2 spinZorb + 128')).toBe('spinZorb Moon');
    expect(usefulFrame('0   libsystem_kernel.dylib  0x00000001 libsystem_kernel.dylib + 8\n1   Moon  0x0000000104a2 Moon + 4128')).toBe('Moon(+4128)');
    // Without a symbol the address stands there, another one at every start.
    expect(usefulFrame('0   Moon  0x0000000104a2 0x104a00000 + 4128')).toBe('Moon(+4128)');
    expect(usefulFrame('/lib/libmoon.so\nmoon::zorb::Spinner::spin(int)')).toBe('moon::zorb::Spinner::spin');
    expect(usefulFrame('0   libswiftCore.dylib  0x01 libswiftCore.dylib + 300\n1   Moon  0x0104a2 Moon + 4128')).toBe('Moon(+4128)');
    expect(usefulFrame('#00 pc 000000000001a2b4  libmoon.so')).toBe('libmoon.so(+1a2b4)');
    expect(usefulFrame('Error: view 1234 in moon::Zorb::spin(int)')).toBe('');
    expect(usefulFrame('0   libsystem_malloc.dylib  0x00000001 nano_free + 8\n1   Moon  0x0000000104a2 spinZorb + 128')).toBe('spinZorb Moon');
    expect(usefulFrame('#00 pc 000abc  /data/app/x/lib/arm64/libmoon.so (spinZorb+12)')).toBe('spinZorb libmoon.so');
  });

  it('skips the code every error passes through', () => {
    expect(usefulFrame([
      'at tryCatch (address at index.android.bundle:1:1)',
      'at anonymous (native)',
      'at renderWithHooks (http://localhost/node_modules/react-native/Renderer.js:1:2)',
      'at java.util.ArrayList.get(ArrayList.java:4)',
      'at MoonScreen (address at index.android.bundle:1:99)',
    ].join('\n'))).toBe('MoonScreen');
  });

  it('knows a system library by its name wherever it lies, and an ordinary name in our own file', () => {
    const game = '#02 pc 0000000000123456  /data/app/~~x==/moon-1/lib/arm64/libgame.so (spin+12)';
    expect(usefulFrame(`#00 pc 0000000000012345  /system/lib64/libc.so (moonwalk+12)\n#01 pc 0000000000012345  /apex/com.android.art/lib64/libart.so (orbit+1)\n${game}`)).toBe('spin libgame.so');
    expect(usefulFrame('#00 pc 0000000000123456  /data/app/moon-1/base.apk!libgame.so (spin+12)')).toBe('spin libgame.so');
    for (const name of ['next', 'value', 'apply']) expect(usefulFrame(`    at ${name} (src/QuestionFlow.ts:1:2)\n    at spin (src/moon.ts:1:2)`)).toBe(`${name} QuestionFlow.ts`);
    expect(usefulFrame('    at next (node_modules/moon/index.js:1:2)\n    at next (InternalBytecode.js:1:2)\n    at value (index.bundle:1:2)\n    at spin (src/moon.ts:1:2)')).toBe('spin moon.ts');
  });

  it('knows the libraries of iOS', () => {
    expect(usefulFrame('0  libsystem_kernel.dylib  0x0000000104 libsystem_kernel.dylib + 1\n1  Foundation  0x0000000104 Foundation + 2\n2  Moon  0x0000000104 Moon + 3')).toBe('Moon(+3)');
  });

  it('falls back to any frame, and to nothing', () => {
    expect(usefulFrame('at tryCatch (address at index.android.bundle:1:1)')).toBe('tryCatch');
    expect(usefulFrame('no frames here')).toBe('');
  });
});

describe('problemFingerprint', () => {
  it('is one for the same problem with other values, line numbers and bundle names', () => {
    expect(problemFingerprint(base)).toMatch(/^[0-9a-f]{20}$/);
    expect(problemFingerprint({ ...base, message: "Cannot read property 'spin' of undefined", stack: 'at spinZorb (address at main-77.hbc:1:9)' }))
      .toBe(problemFingerprint(base));
  });

  it('differs by kind, name, sentence and frame', () => {
    const other = [{ kind: 'promise' }, { name: 'RangeError' }, { message: 'Moon is full' }, { stack: 'at stopZorb (address at index.android.bundle:1:1)' }];
    const all = new Set([base, ...other.map((o) => ({ ...base, ...o }))].map(problemFingerprint));
    expect(all.size).toBe(5);
  });
});

it('reads hostile stacks quickly', () => {
  const started = performance.now();
  for (const line of ['at ' + 'a '.repeat(6000), 'at ' + '('.repeat(12_000), ' '.repeat(12_000) + '(', 'a@'.repeat(6000), 'at x\n'.repeat(3000), '1 a 0x1 ' + ' + 1'.repeat(3000)]) usefulFrame(line);
  expect(performance.now() - started).toBeLessThan(200);
});
