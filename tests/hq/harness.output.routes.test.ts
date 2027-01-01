import { createHash } from 'node:crypto';
import type { Server } from 'node:http';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

const { config } = await import('../../src/core/config.js');
const { createApp } = await import('../../src/app.js');
const { factDays } = await import('../../src/modules/harness/harness.fact-days.js');
const { output } = await import('../../src/modules/harness/harness.output.js');

let app: Server;
beforeAll(async () => { app = createApp().listen(0, '127.0.0.1'); await new Promise((done) => { app.once('listening', done); }); });
afterAll(async () => { await new Promise((done) => { app.close(done); }); });

describe('what stands still', () => {
  const machine = config as { HQ_MACHINE_TOKENS_SHA256?: string };
  const before = machine.HQ_MACHINE_TOKENS_SHA256;
  const alarms = { at: '2027-03-06T10:00:00.000Z', alarms: [] };
  beforeEach(() => {
    machine.HQ_MACHINE_TOKENS_SHA256 = ['facts', 'server', 'desk'].map((host) => `${host}=${createHash('sha256').update(`${host}-token`).digest('hex')}`).join(',');
    vi.spyOn(output, 'alarms').mockResolvedValue(alarms as never);
    vi.spyOn(output, 'board').mockResolvedValue({} as never);
  });
  afterEach(() => { machine.HQ_MACHINE_TOKENS_SHA256 = before; vi.restoreAllMocks(); });

  it('is told to the machine that sends the message, and to nobody without a token', async () => {
    const get = (token?: string) => { const r = request(app).get('/api/v1/agent/makers/alarms'); return token ? r.set('Authorization', `Bearer ${token}`) : r; };
    const told = await get('facts-token');
    expect([told.status, told.body]).toEqual([200, alarms]);
    expect([(await get('nobody')).status, (await get()).status]).toEqual([401, 401]);
    // Machines that may do other things here.
    expect([(await get('server-token')).status, (await get('desk-token')).status]).toEqual([401, 401]);
    expect(output.alarms).toHaveBeenCalledTimes(1);
  });

  it('names no account and repeats no word of a program', async () => {
    vi.mocked(output.alarms).mockRestore();
    vi.spyOn(output, 'board').mockResolvedValue({ at: alarms.at, notRead: [], alarms: [{ key: 'seat:0a1b2c3d', name: 'Moon Premium', level: 'red', text: 'AI account Moon Premium is empty.', plain: 'One GPT account is empty.' }] } as never);
    const told = await request(app).get('/api/v1/agent/makers/alarms').set('Authorization', 'Bearer facts-token');
    expect(told.body.alarms).toEqual([{ key: 'seat:0a1b2c3d', name: 'AI account', level: 'red', text: 'One GPT account is empty.' }]);
  });

  it('takes which stored boards are wrong only from the machine the match records live on', async () => {
    const receive = vi.spyOn(factDays, 'receive').mockResolvedValue({ kept: 1, changed: [] });
    const word = { game: 'darts501', readAt: '2027-03-01T19:45:00Z', days: [{ day: '2027-03-10', version: '7', checked: 50, unsure: 4, wrong: [{ kind: 'figure', eid: 'p3', name: 'Ollo Brindle', has: 174, is: 170, by: ['moss', 'fern'] }] }] };
    const send = (token: string, body: object = word) => request(app).post('/api/v1/agent/makers/fact-days').set('Authorization', `Bearer ${token}`).send(body);
    expect([(await send('nobody')).status, (await send('server-token')).status, (await send('desk-token')).status]).toEqual([401, 401, 401]);
    expect((await send('facts-token', { ...word, days: [] })).status).toBe(422);
    expect(receive).not.toHaveBeenCalled();
    const told = await send('facts-token');
    expect([told.status, told.body]).toEqual([200, { kept: 1, changed: [] }]);
    expect(receive).toHaveBeenCalledWith({ ...word, days: [{ ...word.days[0]!, wrong: [{ ...word.days[0]!.wrong[0]!, why: '' }] }] });
  });

  it('is shown in HQ only to people of HQ', async () => {
    expect((await request(app).get('/api/v1/admin/harness/output')).status).toBe(401);
    expect(output.board).not.toHaveBeenCalled();
  });
});
