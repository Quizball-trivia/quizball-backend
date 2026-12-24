import { describe, expect, it } from 'vitest';
import '../setup.js';
import { safeField, safeStack, safeText, screenName, scrubSecrets } from '../../src/modules/app-telemetry/app-telemetry.clean.js';
import { telemetrySchema } from '../../src/modules/app-telemetry/app-telemetry.schemas.js';
import { batch, phone, problem } from './fixtures.js';

const MIXED = 'aB3dE6gH9jK2mN5pQ8sT1vW4';

describe('safeText', () => {
  it.each([
    ['for zed@moon.test with Bearer abc.def-1', 'for <email> with Bearer <token>'],
    ['jwt eyJhbGciOi.eyJzdWIi.c2ln call +100 200 300 400', 'jwt <token> call <phone>'],
    ['GET https://moon.test/a/1?token=zorb&x=2 failed', 'GET https://moon.test/a/1 failed'],
    ['GET /api/v1/zorbs?mail=zed%40moon.test', 'GET /api/v1/zorbs'],
    ['https://zed:zorb@moon.test/x#frag', 'https://moon.test/x'],
    ['password=zorb1, access_token: "abc"', 'password=<token>, access_token: "<token>"'],
    ['password=my zorb  moon, room 4', 'password=<token>, room 4'],
    ['{"password":"my zorb, moon","room":4}', '{"password":"<token>","room":4}'],
    [String.raw`{\"passwd\":\"my \\" zorb\",\"room\":4}`, String.raw`{\"passwd\":\"<token>\",\"room\":4}`],
    [String.raw`secret: "my \" zorb" left`, 'secret: "<token>" left'],
    [`password: "it's my zorb" left`, 'password: "<token>" left'],
    ["client_secret='my zorb", "client_secret='<token>'"],
    ['Authorization: Basic em9yYjpvbmU=\nnext', 'Authorization: <token>\nnext'],
    ['authorization: Bearer abc.def; api key = a b&x=1', 'authorization: <token>; api key = <token>&x=1'],
    ['refresh-token: zorb,moon;one)', 'refresh-token: <token>)'],
    ['{"token":null,"status":500,"error":"zorb missing"}', '{"token":null,"status":500,"error":"zorb missing"}'],
    ['{"token":12345,"status":500}', '{"token":<token>,"status":500}'],
    ['Invalid token: 482913', 'Invalid token: <token>'],
    ['Invalid password: my zorb moon', 'Invalid password: <token>'],
    ['invalid token: zorbmoon', 'invalid token: <token>'],
    ['Unexpected token: zorb', 'Unexpected token: <token>'],
    ['Invalid api key: expired', 'Invalid api key: <token>'],
    ['from ab:cd:ef:ab:cd:ef:ab:cd', 'from <ip>'],
    ['Invalid Token: zorb=1', 'Invalid Token: <token>'],
    ['password=zorb&moon9 (x', 'password=<token>'],
    ['password=zorb)moon&user=1', 'password=<token>&user=1'],
    ['password: "zorb\nmoon" left', 'password: "<token>" left'],
    ['secretKey: a, private_key=b, tokens: c, passwordHash=d, pwd=e, jwt=f', 'secretKey: <token>, private_key=<token>, tokens: <token>, passwordHash=<token>, pwd=<token>, jwt=<token>'],
    ['Set-Cookie: sid=zorb; path=/', 'Set-Cookie: <token>'],
    ['Authorization Basic em9yYjpvbmU=', 'Authorization Basic <token>'],
    [`key ${MIXED} rest`, 'key <token> rest'],
    [`hash ${'0a'.repeat(20)}`, 'hash <token>'],
    ['host 192.168.1.40:8081 or 10.0.0.7.', 'host <ip>:8081 or <ip>.'],
    ['from 2001:db8::8a2e:370:7334, ::1 and fe80:0:0:0:1:2:3:4', 'from <ip>, <ip> and <ip>'],
    ['call 555 123 456 or 555123456', 'call <phone> or <phone>'],
  ])('cleans %j', (dirty, clean) => {
    expect(safeText(dirty, 200)).toBe(clean);
  });

  it.each(['0.52,0.81', '6100 ms', '503', 'Buy 500', 'Answer 2 of 10', 'Is it on/off?', '2026-12-22 07:31:46', '7b7e5a4c-1111-4222-8333-444455556666', 'Round 3: 2-1', 'version 1.2.3', 'abc::Add at 12:34:56', 'token expired', 'token: null, id: undefined', 'Invalid Refresh Token: Already Used', 'Invalid Refresh Token: Refresh Token Not Found', 'JSON Parse error: Unexpected token: < at line 3', 'Wrong password or name', 'secretary: Zorb'])('leaves %j', (value) => {
    expect(safeText(value, 200)).toBe(value);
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

  it('bounds its work: lines, their length, and time', () => {
    const lines = safeStack(`${'y'.repeat(2000)}\n`.repeat(6) + 'z\n'.repeat(500), 12_000).split('\n');
    expect([lines[0]!.length, lines.length <= 120]).toEqual([300, true]);
    const started = performance.now();
    for (const evil of ['a.'.repeat(6000), '@'.repeat(12_000), '/'.repeat(12_000), '5 5'.repeat(4000), 'token'.repeat(2400), '+1 '.repeat(4000), '-1a'.repeat(4000), 'token="'.repeat(2000), 'secret=a '.repeat(1500), `password="${'\\\\'.repeat(6000)}`, `token=${' ,'.repeat(6000)}`, 'token=&a'.repeat(1500), 'cookie: '.repeat(1500), 'invalid token: a '.repeat(700)]) {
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
