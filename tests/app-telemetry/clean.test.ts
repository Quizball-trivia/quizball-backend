import { describe, expect, it } from 'vitest';
import '../setup.js';
import { safeField, safeStack, safeText, screenName, scrubSecrets } from '../../src/modules/app-telemetry/app-telemetry.clean.js';
import { telemetrySchema } from '../../src/modules/app-telemetry/app-telemetry.schemas.js';
import { batch, phone, problem } from './fixtures.js';

const MIXED = 'aB3dE6gH9jK2mN5pQ8sT1vW4';

describe('safeText', () => {
  it.each([
    ['for zed@moon.test with key', 'for <email> with key'],
    ['email=zed%40moon.test&x=1', 'email=<email>&x=1'],
    ['mail жед@луна.рф', 'mail <email>'],
    ['GET https://moon.test/a/1?token=zorb&x=2 failed', 'GET https://moon.test/a/1 failed'],
    ['GET /api/v1/zorbs?mail=zed%40moon.test', 'GET /api/v1/zorbs'],
    ['https://zed:zorb@moon.test/x#frag', 'https://moon.test/x'],
    ['value eyJhbGciOiJI.eyJzdWIi.c2ln call +100 200 300 400', 'value <token> call <phone>'],
    [`key ${MIXED} rest`, 'key <token> rest'],
    [`hash ${'0a'.repeat(20)}`, 'hash <token>'],
    ['{"code":"482913","x":1}', '{"code":"<token>","x":1}'],
    ['host 192.168.1.40:8081 or 10.0.0.7.', 'host <ip>:8081 or <ip>.'],
    ['from 2001:db8::8a2e:370:7334, ::1 and fe80:0:0:0:1:2:3:4', 'from <ip>, <ip> and <ip>'],
    ['from ab:cd:ef:ab:cd:ef:ab:cd', 'from <ip>'],
    ['from fdab::beef and FEBA::dead', 'from <ip> and <ip>'],
    ['ip:2001:db8::8a2e:370:7334', 'ip:<ip>'],
    ['call 555 123 456 or 555123456 or 555.123.4567 or 0555 12 34 56', 'call <phone> or <phone> or <phone> or <phone>'],
    ['{"phone":5551234567}', '{"phone":<phone>}'],
  ])('cleans %j', (dirty, clean) => {
    expect(safeText(dirty, 200)).toBe(clean);
  });

  /** "zorb" is the secret. */
  it.each([
    'password=zorb1, access_token: "zorb"', 'password=my zorb  moon, room 4', '{"password":"my zorb, moon","room":4}', 'password = correct, zorb; moon) zorb',
    String.raw`{\"passwd\":\"my \\" zorb\",\"room\":4}`, String.raw`secret: "my \" zorb" left`, `password: "it's my zorb" left`, "client_secret='my zorb",
    'Bearer abc.zorb', 'Bearer "zorb"', 'Authorization: Basic zorb\nzorb', 'Authorization Basic zorb=', 'authorization: Bearer abc.def; api key = a zorb&x=1', 'refresh-token: zorb,moon;one)',
    'Invalid token: 1zorb', 'Invalid password: my zorb moon', 'invalid token: zorb', 'Unexpected token: zorb', 'Unexpected token: ) zorb', 'Unexpected token u zorb', 'Invalid Token: zorb=1',
    'password: "zorb\nmoon" left', 'password: "never closed\nzorb', 'token:\nzorb', 'password: true zorb', 'password=null,zorb', 'password:                         zorb',
    'secretKey: a, private_key=zorb, tokens: zorb, passwordHash=zorb, pwd=zorb, jwt=zorb', 'Set-Cookie: sid=zorb; path=/', 'Cookie: a=1; b=zorb',
    'Token "zorb" is invalid', "Invalid token 'zorb'", 'Invalid password "zorb"', 'Refresh token zorb3dE6gH9jK2mN5pQ is revoked', 'Unexpected char 0x0a at 12 in apikey value: zorb',
    'password_confirmation=zorb', 'password2=zorb', '{"password":"a","passwordConfirm":"zorb"}', '{"otp":"zorb"}', '{"pin": "zorb"}', 'pass=zorb', 'session_id=zorb', 'access_key=zorb', 'code_verifier: zorb',
    'contraseña: zorb', 'contrase%C3%B1a=zorb', 'senha: zorb', 'пароль: zorb', 'Passwort: zorb', 'mot de passe : zorb', 'şifre: zorb', 'parola: zorb', 'kata sandi: zorb', 'პაროლი: zorb', 'κωδικός: zorb', 'كلمة المرور: zorb',
    '{"set-cookie":["a=zorb; Path=/","b=zorb; Path=/"]}', '{"access_token":["zorb","zorb"]}', '[["password","zorb"]]', '{"name":"apikey","value":"zorb"}',
    '[{"code":"invalid_type","received":"zorb","path":["password"],"message":"Bad"}]', '[{\n  "received": "zorb",\n  "path": ["password"]\n}]', '"zorb99" is a bad password', 'zorb99 is a bad password',
    'password%3Dzorb%26email%3Dzed%40moon.test', String.raw`{\u0022password\u0022:\u0022zorb\u0022}`, '{&quot;password&quot;:&quot;zorb&quot;}',
  ])('hides the secret in %j', (dirty) => {
    const [text, stack] = [safeText(dirty, 200), safeStack(`${dirty}\n    at moon (index.bundle:1:2)`, 2000)];
    expect([text, stack]).toEqual([expect.not.stringContaining('zorb'), expect.not.stringContaining('zorb')]);
    expect(stack.endsWith('\n    at moon (index.bundle:1:2)')).toBe(true);
  });

  it.each(['0.52,0.81', '6100 ms', '503', 'Buy 500', 'Answer 2 of 10', 'Is it on/off?', '2026-12-22 07:31:46', '7b7e5a4c-1111-4222-8333-444455556666', 'Round 3: 2-1', 'version 1.2.3', 'abc::Add at 12:34:56',
    'token expired', 'token: null, id: undefined'.slice(0, 11), 'Invalid Refresh Token: Already Used', 'Invalid Refresh Token: Refresh Token Not Found', 'JSON Parse error: Unexpected token: < at line 3', 'Unexpected token u in JSON at position 0',
    'JSON Parse error: Unexpected token: }', "Property 'token' doesn't exist", "Cannot read property 'token' of undefined", "undefined is not an object (evaluating 'session.access_token')", 'Forgot password?', 'POST /auth/social-login-token 500',
    '{"token":null}', 'Wrong password or name', 'secretary: Zorb', 'Pass the ball', 'Failed to allocate 123456789 bytes', 'react@19.1.0', 'TokenExpiredError: jwt expired', 'https://moon.test:8081',
  ])('leaves %j', (value) => {
    expect(safeText(value, 200)).toBe(value);
  });

  it('keeps nothing that goes on after a harmless sentence', () => {
    for (const sentence of ['Refresh Token Not Found', 'not found', 'Already Used', 'expired', 'malformed', '<', 'undefined', 'end of input', '< at line 3']) {
      expect(safeText(`Invalid token: ${sentence}`, 200)).toBe(`Invalid token: ${sentence}`);
      for (const joint of [' ', '  ', '\t', '\n', '.', ',', ', ', ';', '; ', ':', ': ', '-', ')', ') ', '} ', '&', '/', '7', '"', '=', '%', '']) {
        expect(safeText(`Invalid token: ${sentence}${joint}zorbmoon`, 200)).not.toMatch(/zorb|moon/);
      }
    }
    expect(safeText('Invalid password: expired', 200)).toBe('Invalid password: <token>');
  });

  it('finds a secret the cut would have halved', () => {
    expect(safeText(`${'x '.repeat(35)}${MIXED}`, 80)).not.toContain('aB3d');
  });

  it('takes no build number for a phone, nor a version for an address', () => {
    expect(safeField('1.2.3.4', 40)).toBe('1.2.3.4');
    expect(safeField('2026122201', 40)).toBe('2026122201');
  });
});

describe('safeStack', () => {
  it('keeps names, files and positions, and cleans the message and the URLs', () => {
    expect(safeStack([
      'Error: 555123456 is no zorb', 'at spinZorb (http://moon.test/index.bundle?platform=ios&token=1:12:345)', 'spinZorb@main.jsbundle:1:12345',
      '#00 pc 000000012345  /lib/libmoon.so (_ZN4moon9spinZorb3Ev1234567AbC+12)',
    ].join('\n'), 12_000)).toBe([
      'Error: <phone> is no zorb', 'at spinZorb (http://moon.test/index.bundle:12:345)', 'spinZorb@main.jsbundle:1:12345',
      '#00 pc 000000012345  /lib/libmoon.so (_ZN4moon9spinZorb3Ev1234567AbC+12)',
    ].join('\n'));
  });

  it('hides a secret that runs over lines, and leaves the frames', () => {
    const frames = '\n    at getAccessToken (index.bundle:1:2)\n#00 pc 0000  /lib/libmoon.so (Token::parse(int)+1)\n3   Moon  0x0000000104a2 -[Cookie setCookie:forURL:] + 128\nrefreshToken@main.jsbundle:1:2';
    for (const secret of ['{"password":"zorb\nmoon\nstar","room":4}', "password: 'zorb\nmoon\nstar", `private_key="-----BEGIN\n${'zorbmoon\n'.repeat(100)}-----"`]) {
      const clean = safeStack(`Error: ${secret}${frames}\nCaused by: x`, 12_000);
      expect(clean).not.toMatch(/zorb|star/);
      expect(clean.endsWith(`<token>${frames}\nCaused by: x`)).toBe(true);
    }
    expect(safeStack('a@index.bundle:1:2\n    at x (password=zorb)\n    at y (moon.ts:1:2)', 200)).toBe('a@index.bundle:1:2\n    at x (password=<token>\n    at y (moon.ts:1:2)');
  });

  it('keeps no half of a secret that a cut goes through', () => {
    const jwt = `eyJhbGciOiJIUzI1NiJ9.${'zorb'.repeat(40)}.sig`;
    for (let before = 80; before <= 520; before += 1) {
      const pad = `${'x '.repeat(before)}`.slice(0, before - 1);
      expect(safeStack(`${pad} ${jwt} ${jwt} ${jwt} ${jwt}`, 12_000)).not.toMatch(/eyJ|zorb/);
      expect(safeText(`${pad} ${jwt} ${jwt} ${jwt} ${jwt}`, 300)).not.toMatch(/eyJ|zorb/);
      expect(safeStack(`${'moon\n'.repeat(60)}${pad} ${jwt} ${jwt} ${jwt} ${jwt}`, 600)).not.toMatch(/eyJ|zorb/);
    }
  });

  it('bounds its work: lines, their length, and time', () => {
    const lines = safeStack(`${'y'.repeat(2000)}\n`.repeat(6) + 'z\n'.repeat(500), 12_000).split('\n');
    expect([lines[0]!.length, lines.length <= 120]).toEqual([300, true]);
    const started = performance.now();
    for (const evil of ['a.'.repeat(6000), '@'.repeat(12_000), '/'.repeat(12_000), '5 5'.repeat(4000), 'token'.repeat(2400), '+1 '.repeat(4000), '-1a'.repeat(4000), 'token="'.repeat(2000), 'secret=a '.repeat(1500), `password="${'\\\\'.repeat(6000)}`, `token=${' ,'.repeat(6000)}`, 'token=&a'.repeat(1500), 'cookie: '.repeat(1500), 'invalid token: a '.repeat(700), 'token="\n'.repeat(1300), `password="${'\n'.repeat(11_000)}`, `password='${'\n a@'.repeat(3000)}`, 'token="a\n1 '.repeat(1200)]) {
      safeStack(evil, 12_000);
      safeText(evil, 1000);
    }
    expect(performance.now() - started).toBeLessThan(300);
  });
});

it('gives a screen one name whatever match or player it shows', () => {
  expect(screenName('/match/7b7e5a4c-1111-4222-8333-444455556666?x=1')).toBe('/match/:id');
  expect(screenName('/level/12/')).toBe('/level/:id');
  expect(screenName('/profile/zorblax')).toBe('/profile/:id');
});

it('cleans every field of a batch', () => {
  const secret = 'zed@moon.test';
  const session = phone({ os: secret, model: secret, build: secret, update: secret, locale: secret, appVersion: secret });
  const parsed = telemetrySchema.parse(batch({
    session, steps: [[1, 's', `/x/${secret}`], [2, 't', secret, secret], [3, 'n', `GET /a?m=${secret}`, secret], [4, 'p', secret], [5, 'l', secret]],
    problems: [problem(session.id, {
      name: secret, message: `m ${secret}`, stack: `at x (${secret})`, screen: `/chat/${secret}`, trail: [[1, 't', `Play ${secret}`, secret], [2, 'e', secret]],
      info: { [secret]: 1, note: secret, nickname: 'Zorblax', room: `r?${secret}` }, version: { appVersion: secret, build: secret, update: secret },
    })],
  }));
  expect(JSON.stringify(parsed)).not.toMatch(/zed|moon\.test|Dear|Zorblax/);
  expect(scrubSecrets(secret)).toBe('<email>');
});
