import { describe, expect, it } from 'vitest';
import '../setup.js';
import { safeField, safeStack, safeText, screenName } from '../../src/modules/app-telemetry/app-telemetry.clean.js';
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
    ['Invalid OTP 482913', 'Invalid OTP <token>'],
    ['Your verification code is 482913', 'Your verification code is <token>'],
    ['Wrong PIN 4821', 'Wrong PIN <token>'],
    ['["otp","482913"]', '["otp","<token>"]'],
    ['{"name":"code","value":"482913"}', '{"name":"code","value":"<token>"}'],
    ['482913 is your code', '<token> is your code'],
    ['Your code is 482913', 'Your code is <token>'],
    ['Use 482913 to sign in', 'Use <token> to sign in'],
    ['Doğrulama kodu: 482913', 'Doğrulama kodu: <token>'],
    ['Код подтверждения: 482913', 'Код подтверждения: <token>'],
    ['Bestätigungscode: 482913', 'Bestätigungscode: <token>'],
    ['Code de vérification : 482913', 'Code de vérification : <token>'],
    ['{"phone":"+995599123456","code":"4829"}', '{"phone":"<phone>","code":"<token>"}'],
    ['call 0599 123456', 'call <phone>'],
    ['at foo (index.bundle?platform=ios&dev=true:12:34)', 'at foo (index.bundle:12:34)'],
    ['код: 482913', 'код: <token>'],
    ['postgres://zed:zorb@moon.test:5432/db', 'postgres://moon.test:5432/db'],
    ['key AKIAIOSFODNN7ZORBLAX rest', 'key <token> rest'],
    ['header Basic em9yYjptb29uc3Rhcg== refused', 'header Basic <token> refused'],
    ['header Basic emVkOnpvcmJt refused', 'header Basic <token> refused'],
    ['to:2025550123 failed, size:2025550123 stays', 'to:<phone> failed, size:2025550123 stays'],
    ['SMS to:599 123 456 failed', 'SMS to:<phone> failed'],
    ['номер:599-123-456, ნომერი:599 12 34 56', 'номер:<phone>, ნომერი:<phone>'],
    ['0532-123-4567 or 1-555-123-4567 or 8-916-123-45-67 or 995-599-12-34-56 or 0532 123 4567', '<phone> or <phone> or <phone> or <phone> or <phone>'],
    ['at 12:34:56 on 2026-12-24, port moon.test:8080, frame 10:599 123 456', 'at 12:34:56 on 2026-12-24, port moon.test:8080, frame 10:599 123 456'],
    ['Basic:emVkOm1vb25wYXNz and Basic "emVkOm1vb25wYXNz"', 'Basic:<token> and Basic "<token>"'],
    ['found github_pat_moonmoonmoonmoonmoon and glpat-moonmoonmoonmoon and sb_secret_moonmoonmoon', 'found <token> and <token> and <token>'],
    ['Basic Authentication failed, basic connection lost', 'Basic Authentication failed, basic connection lost'],
    ['+1.555.123.4567 or +33.6.12.34.56.78 or 06.12.34.56.78 or 599.12.34.56', '<phone> or <phone> or <phone> or <phone>'],
    ['06 12 34 56 78 or (11) 91234-5678 or 55 1234 5678', '<phone> or <phone> or <phone>'],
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
    '"zorb" is not a valid password', "The value 'zorb' provided for password is invalid", '“zorb” is not a valid password', 'c0rrect!zorb is not a valid password', '"zorb moon" is not a token',
    'Invalid session id zorb', 'Session ID: zorb', 'session=zorb', 'PHPSESSID=zorb', 'pass phrase: zorb moon', 'api.key=zorb', 'auth: zorb', 'refresh=zorb', 'ŞİFRE: zorb', 'InvalidPasswordException: zorb', 'io.moon.credentials.BadCredentialException: zorb',
    `[{"received":"zorb","code":"${'x'.repeat(400)}","path":["password"]}]`,
    'Can\'t use "zorb" as password', 'The user\'s input "zorb" is not a valid password', 'couldn\'t parse {"value":"zorb","field":"password"}', 'Ce n\'est pas "zorb" mot de passe',
    'Login failed for "zorb": invalid password', 'auth/callback?code=zorb', 'moon:auth?code=zorb', 'serverAuthCode: zorb', 'encryption key: zorb', 'signing_key=zorb', '{"refresh":"zorb"}', 'session: "zorb"',
    'Unable to exchange external code: 4/0Azorbmoonstar',
    'username=zorb', 'user_name: zorb moon', '{"userName":"zorb","room":4}', 'nickname=zorb', 'currentUsername: zorb', 'nick-name: "zorb"',
    'password%3Dzorb%26email%3Dzed%40moon.test', String.raw`{\u0022password\u0022:\u0022zorb\u0022}`, '{&quot;password&quot;:&quot;zorb&quot;}',
  ])('hides the secret in %j', (dirty) => {
    const [text, stack] = [safeText(dirty, 1000), safeStack(`${dirty}\n    at moon (index.bundle:1:2)`, 2000)];
    expect([text, stack]).toEqual([expect.not.stringContaining('zorb'), expect.not.stringContaining('zorb')]);
    expect(stack.endsWith('\n    at moon (index.bundle:1:2)')).toBe(true);
    // The phone has cleaned it already when the server does.
    expect([safeText(text, 1000), safeStack(stack, 2000)]).toEqual([text, stack]);
  });

  it.each(['0.52,0.81', '6100 ms', '503', 'Buy 500', 'Answer 2 of 10', 'Is it on/off?', '2026-12-22 07:31:46', '7b7e5a4c-1111-4222-8333-444455556666', 'Round 3: 2-1', 'version 1.2.3', 'abc::Add at 12:34:56',
    'token expired', 'token: null, id: undefined'.slice(0, 11), 'Invalid Refresh Token: Already Used', 'Invalid Refresh Token: Refresh Token Not Found', 'JSON Parse error: Unexpected token: < at line 3', 'Unexpected token u in JSON at position 0',
    'JSON Parse error: Unexpected token: }', "Property 'token' doesn't exist", "Cannot read property 'token' of undefined", "undefined is not an object (evaluating 'session.access_token')", 'Forgot password?', 'POST /auth/social-login-token 500',
    '{"token":null}', 'Wrong password or name', 'secretary: Zorb', 'Pass the ball', 'Failed to allocate 123456789 bytes', 'react@19.1.0', 'TokenExpiredError: jwt expired', 'https://moon.test:8081',
    'io.moon.credentials.exceptions.NoCredentialException: No credentials available', '{"side":"home","room":4,"reason":"goal"}', 'ping: timeout after 30', 'passes: 12, shots: 4', 'pinned: true', 'status code 4001',
    'Error Domain=NSCocoaErrorDomain Code=3840', 'target footprint 536870912', 'Could not get token: errSecItemNotFound', 'Fetching the token failed: SERVICE_NOT_AVAILABLE', 'AuthorizationError Code=1001', 'OSStatus error 560557684', 'Error code: 104857', 'Failed to decode frame at 123456', 'requestCode 655360', 'versionCode 100200', 'BillingResponseCode 100500', 'Fetching the token failed: java.io.IOException: SERVICE_NOT_AVAILABLE', '{"code":"23505"}', 'Username is already taken', 'Choose a nickname first', '{"nickname":null}', 'BuildId: 0a1b2c3d4e5f0a1b2c3d4e5f0a1b2c3d', 'Token for <email> expired', '<token> is your code',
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

  it('finds a secret in JSON that lies in JSON', () => {
    expect(safeText(JSON.stringify({ error: JSON.stringify([{ received: 'zorb', path: ['password'] }]) }), 200)).not.toContain('zorb');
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
    for (const frame of ['at foo (index.bundle:12:34)', 'native: #00 pc 0000000000123456  /lib/libmoon.so (spin+12)', 'in TokenView (at App.tsx:12)', '_ZN8moonbook5react20ZorbingCoordinator15pullTransactionEv', 'at io.moon.push.Registrar.start(Unknown Source:12)', 'at android.webkit.CookieManager.nativeFlush(Native Method)', 'at get current (address at index.android.bundle:1:2)', 'at [object Object].foo (native)',
      '3   Moon  0x0000000104a2b3c4 $s15ZorbModulesCore9AppContextC6createyyF + 128', '3   Moon  0x0000000104a2b3c4 _ZN8moonbook5react20ZorbingCoordinator15pullTransactionEv + 128', '#01 pc 0000000000123456  /lib/libmoon.so (_ZN8moonbook5react20ZorbingCoordinator15pullTransactionEv+12)',
      '3   Moon  0x0000000104a2b3c4 AuthService.login(email: String, password: String) -> () + 128', '    at async Promise.all (index 0)']) {
      expect(safeStack(`Error: Invalid token\n${frame}\n${frame}`, 12_000)).toBe(`Error: Invalid token\n${frame}\n${frame}`);
    }
    for (const secret of ['{"password":"zorb\nmoon\nstar","room":4}', "password: 'zorb\nmoon\nstar", `private_key="-----BEGIN\n${'zorbmoon\n'.repeat(100)}-----"`]) {
      const clean = safeStack(`Error: ${secret}${frames}\nCaused by: x`, 12_000);
      expect(clean).not.toMatch(/zorb|star/);
      expect(clean.endsWith(`<token>${frames}\nCaused by: x`)).toBe(true);
    }
    expect(safeStack('a@index.bundle:1:2\n    at x (password=zorb)\n    at y (moon.ts:1:2)', 200)).toBe('a@index.bundle:1:2\n    at x (password=<token>\n    at y (moon.ts:1:2)');
  });

  it('hides a phone number and a login code in a frame, not a place in the code', () => {
    expect(safeStack('    at x (phone=5551234567)\n    at y (code=123456)\n    at z (moon.ts?otp=123456:1:2)', 12_000)).toBe('    at x (phone=<phone>)\n    at y (code=<token>)\n    at z (moon.ts:1:2)');
    for (const frame of ['3   Moon  0x0000000104a2b3c4 -[Moon showCode:] + 123456', '    at getCode (phone.ts:1234567:12)', 'code@phone.js:123456:1']) expect(safeStack(frame, 12_000)).toBe(frame);
  });

  it('hides what a sentence says is no password', () => {
    for (const clean of [safeText, safeStack]) {
      for (const [said, kept] of [
        ['zorb is not a valid password', '<token> is not a valid password'],
        ['Login failed: zorb moon was not the right password.', 'Login failed: <token> was not the right password.'],
        ['Error: the value zorb is an invalid token', 'Error: the value <token> is an invalid token'],
        ['zorb is not a valid access token', '<token> is not a valid access token'],
        ['zorb is an expired token', '<token> is an expired token'],
        ['zorb is too short for a password', '<token> is too short for a password'],
        ["zorb can't be used as password", "<token> can't be used as password"],
        ["zorb doesn't match your password", "<token> doesn't match your password"],
      ] as const) expect(clean(said, 1000)).toBe(kept);
      for (const same of ['Wrong password or name.', 'The provided string is not a valid token', 'Error: undefined is not a valid password', 'This is not a valid password', 'Moon is far. Wrong password', 'Keychain item contains no password']) expect(clean(same, 1000)).toBe(same);
    }
  });

  it('hides the whole login of a URL, the whole query of a message, and the value of a second name', () => {
    for (const clean of [safeText, safeStack]) {
      for (const [said, kept] of [
        ['GET https://zed:zo@rb@moon.test/a failed', 'GET https://moon.test/a failed'],
        ['GET https://moon.test/a@b?x=1 failed', 'GET https://moon.test/a@b failed'],
        ['GET https://moon.test/a?sig=zorb:5512:771 failed', 'GET https://moon.test/a failed'],
        ['Invalid token: expired', 'Invalid token: expired'],
        ['Invalid token: expired, password: expired', 'Invalid token: expired, password: <token>'],
      ] as const) expect(clean(said, 1000)).toBe(kept);
    }
    expect(safeStack('    at x (http://moon.test/index.bundle?platform=ios:12:34)', 1000)).toBe('    at x (http://moon.test/index.bundle:12:34)');
  });

  it('hides a quoted value however long it is, and the lines of it that look like frames', () => {
    const long = 'zorb '.repeat(200);
    expect(safeText(`"${long}" is no password`, 2000)).toBe('<token> is no password');
    expect(safeText(JSON.stringify(JSON.stringify({ received: long, path: ['password'] })), 2000)).not.toContain('zorb');
    expect(safeText(`GET https://zed:${'zorb'.repeat(80)}@moon.test/a`, 1000)).toBe('GET https://moon.test/a');
    for (const clean of [safeText, safeStack]) expect(clean(`GET https://zed:${'zorb'.repeat(4000)}@moon.test/a`, 1000)).not.toMatch(/zed|zorb/);
    const frame = '    at spin (moon.ts:1:2)';
    expect(safeStack(`Error: password="a\n    at zorb (zorb.ts:1:2)\nzorb"\n${frame}\n${frame}`, 12_000)).toBe(`Error: password=<token>\n${frame}\n${frame}`);
    expect(safeStack(`Error: token: 'x' password="a\n    at zorb (zorb.ts:1:2)\nzorb", b\n${frame}`, 12_000)).not.toContain('zorb');
    const java = 'JSONException: Unterminated string of {"token":"zorb\n\tat org.json.JSONTokener.next(JSONTokener.java:200)\nCaused by: java.io.IOException: Cannot open "cache"\n\tat io.moon.Store.open(Store.kt:9)';
    expect(safeStack(java, 12_000)).toBe(java.replace('"zorb', '<token>'));
    expect(safeStack(`Error: password="zorb\n${frame}\n${frame}`, 12_000)).toBe(`Error: password=<token>\n${frame}\n${frame}`);
  });

  it('knows a quote that closes past the last line kept', () => {
    for (let lines = 114; lines <= 124; lines += 1) {
      const clean = safeStack(`Error: password="a\n${'    at zorb (zorb.ts:1:2)\n'.repeat(lines)}zorb"\n    at x (moon.ts:1:2)`, 12_000);
      expect(clean).toBe(`Error: password=<token>${lines < 118 ? '\n    at x (moon.ts:1:2)' : ''}`);
    }
  });

  it('knows a name that stands past the cut of its line', () => {
    for (const length of [250, 700, 2100, 2500, 5000]) {
      expect(safeStack(`${'moon '.repeat(length / 5)}password:\nzorb\n    at x (moon.ts:1:2)`, 12_000)).not.toContain('zorb');
    }
  });

  it('keeps no half of a secret that a cut goes through', () => {
    const jwt = `eyJhbGciOiJIUzI1NiJ9.${'zorb'.repeat(40)}.sig`;
    for (let before = 80; before <= 520; before += 1) {
      const pad = `${'x '.repeat(before)}`.slice(0, before - 1);
      expect(safeStack(`${pad} ${jwt} ${jwt} ${jwt} ${jwt}`, 12_000)).not.toMatch(/eyJ|zorb/);
      expect(safeText(`${pad} ${jwt} ${jwt} ${jwt} ${jwt}`, 300)).not.toMatch(/eyJ|zorb/);
      expect(safeText(JSON.stringify([jwt, pad, 'zed.zorb@moon.test', 'zed.zorb@moon.test', 'zed.zorb@moon.test']), 300)).not.toMatch(/eyJ|zorb/);
      expect(safeStack(`${'moon\n'.repeat(60)}${pad} ${jwt} ${jwt} ${jwt} ${jwt}`, 600)).not.toMatch(/eyJ|zorb/);
    }
  });

  it('bounds its work: lines, their length, and time', () => {
    const lines = safeStack(`${'y'.repeat(2000)}\n`.repeat(6) + 'z\n'.repeat(500), 12_000).split('\n');
    expect([lines[0]!.length, lines.length <= 120]).toEqual([300, true]);
    const started = performance.now();
    for (const evil of ['a.'.repeat(6000), '@'.repeat(12_000), '/'.repeat(12_000), '5 5'.repeat(4000), 'token'.repeat(2400), '+1 '.repeat(4000), '-1a'.repeat(4000), 'token="'.repeat(2000), 'secret=a '.repeat(1500), `password="${'\\\\'.repeat(6000)}`, `token=${' ,'.repeat(6000)}`, 'token=&a'.repeat(1500), 'cookie: '.repeat(1500), 'invalid token: a '.repeat(700), 'token="\n'.repeat(1300), `password="${'\n'.repeat(11_000)}`, `password='${'\n a@'.repeat(3000)}`, 'token="a\n1 '.repeat(1200), `${'zorb is '.repeat(1400)}password`, `${'is not a '.repeat(1300)}password`, 'code="'.repeat(2000), 'phone: 5 '.repeat(1300), `https://${'a@'.repeat(6000)}`, 'https://a:'.repeat(1200), `https://a:${'b:'.repeat(6000)}`, 'nickname'.repeat(1500), 'username="\n a@\n'.repeat(800), 'password="\n...\n'.repeat(900), 'a@:1\n'.repeat(2400), `https://${'a'.repeat(12_000)}`, `${'“a'.repeat(6000)} password`, `${"'a \"b `c ".repeat(1300)}password`, 'password="a\n    at x (a.ts:1:2)\n'.repeat(400), `${'\\'.repeat(12_000)} password`, 'https://'.repeat(1500), '/a'.repeat(6000), `${'\\\\"a'.repeat(3000)} password`]) {
      safeStack(evil, 12_000);
      safeText(evil, 1000);
    }
    expect(performance.now() - started).toBeLessThan(300);
    const growing = `x ${'token'.repeat(1000)}\npin="\n${'"pin="@:1\n'.repeat(730)}`;
    const before = performance.now();
    safeStack(growing, 12_000);
    expect(performance.now() - before).toBeLessThan(100);
  });

  it('leaves what stands after an address with a port, and the lines past the last one kept', () => {
    const json = `Request failed {"baseURL":"https://moon.test:8081","method":"GET","reason":"${'star'.repeat(80)}"}`;
    expect(safeText(json, 1000)).toBe(json);
    expect(safeText(json.replace(':8081', ''), 1000)).toBe(json.replace(':8081', ''));
    const components = Array.from({ length: 129 }, (_, i) => `    in Moon${i} (created by App)`);
    expect(safeStack([...components, '    in PasswordInput (created by App)'].join('\n'), 12_000)).toBe(components.slice(0, 120).join('\n'));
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
  expect(safeField(secret, 40)).toBe('<email>');
});
