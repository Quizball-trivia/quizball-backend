/* eslint-disable no-console */
// Deploy hand-over gate: what players feel while an old server is replaced by a new one.
//
// Boots real servers from built output, puts a TCP proxy in front of them (the platform's edge: a connection stays
// on the server it was opened to, new ones go to the active servers), fills them with real socket.io clients (idle, searching,
// in lobbies, in live matches of several games), starts the new server, moves the proxy, sends SIGTERM to the old
// one(s) and records what every client saw.
//
// Local only: a dedicated loopback quizball_load_* database and its own Redis (started here, in memory).
//   npm run build && npx tsx scripts/chaos/deploy-handover.ts --database postgresql://127.0.0.1:5432/quizball_load_drain \
//     [--old <built checkout>] [--new <built checkout>] [--idle 40] [--old-count 1] [--no-new] [--kill-after 120] \
//     [--grace 30] [--new-count 1] [--env KEY=VALUE ...] [--out <dir>]
// --grace is what the platform gives between SIGTERM and SIGKILL (RAILWAY_DEPLOYMENT_DRAINING_SECONDS).
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer as createHttp } from 'node:http';
import { createServer as createTcp, connect as tcpConnect, type Socket as TcpSocket } from 'node:net';
import { randomUUID } from 'node:crypto';
import { createWriteStream, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import postgres from 'postgres';
import { io, type Socket } from 'socket.io-client';

const argv = process.argv.slice(2);
const has = (k: string) => argv.includes(`--${k}`);
const opt = (k: string, d: string) => (has(k) ? argv[argv.indexOf(`--${k}`) + 1]! : d);
const extraEnv = Object.fromEntries(argv.flatMap((a, i) => (argv[i - 1] === '--env' ? [[a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)]] : [])));
const db = new URL(opt('database', 'postgresql://127.0.0.1:5432/quizball_load_drain'));
if (!['127.0.0.1', 'localhost'].includes(db.hostname) || !/^\/quizball_load_[a-z0-9_]+$/.test(db.pathname)) throw new Error('Dedicated loopback quizball_load_* database required');
const OLD = resolve(opt('old', '.'));
const NEW = resolve(opt('new', '.'));
const BASE = Number(opt('port', '8300'));
const IDLE = Number(opt('idle', '40'));
const OLD_COUNT = Number(opt('old-count', '1'));
const GRACE_S = Number(opt('grace', '30'));
const NEW_COUNT = has('no-new') ? 0 : Number(opt('new-count', '1'));
const KILL_AFTER_S = Number(opt('kill-after', String(GRACE_S)));
const WARM_S = Number(opt('warm', '3'));
const AFTER_S = Number(opt('after', '25'));
const OUT = resolve(opt('out', join(tmpdir(), 'deploy-handover')));
mkdirSync(OUT, { recursive: true });
const AUTH = BASE + 90, REDIS = BASE + 91, EDGE = BASE + 99;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const log = (...a: unknown[]) => console.log(`+${((Date.now() - t0) / 1000).toFixed(1)}s`, ...a);

/* ── identities ───────────────────────────────────────────────────────── */
const issuer = `http://127.0.0.1:${AUTH}/auth/v1`;
const { publicKey, privateKey } = await generateKeyPair('RS256');
const jwk = { ...(await exportJWK(publicKey)), kid: 'handover', alg: 'RS256', use: 'sig' };
const jwks = createHttp((req, res) => {
  if (req.url !== '/jwks') { res.writeHead(404).end(); return; }
  res.setHeader('content-type', 'application/json').end(JSON.stringify({ keys: [jwk] }));
});
await new Promise<void>((r) => jwks.listen(AUTH, '127.0.0.1', r));
const sql = postgres(db.href, { max: 2 });
const run = randomUUID().slice(0, 6);
const people = Array.from({ length: IDLE + 60 }, (_, i) => ({ id: randomUUID(), nickname: `Hand ${run} ${i}`, email: `handover-${run}-${i}@example.invalid`, country: 'GE', onboarding_complete: true, is_seed: true }));
await sql`INSERT INTO users ${sql(people, 'id', 'nickname', 'email', 'country', 'onboarding_complete', 'is_seed')}`;
await sql`INSERT INTO user_identities ${sql(people.map((u) => ({ user_id: u.id, subject: u.id, provider: 'supabase', email: u.email })), 'user_id', 'subject', 'provider', 'email')}`;
const tokenOf = (u: { id: string; email: string }) => new SignJWT({ email: u.email, role: 'authenticated', app_metadata: { provider: 'email' } })
  .setProtectedHeader({ alg: 'RS256', kid: jwk.kid }).setSubject(u.id).setIssuer(issuer).setAudience('authenticated').setIssuedAt().setExpirationTime('2h').sign(privateKey);

/* ── servers ──────────────────────────────────────────────────────────── */
const redis = spawn('redis-server', ['--port', String(REDIS), '--save', '', '--appendonly', 'no', '--bind', '127.0.0.1'], { stdio: 'ignore' });
interface Backend { name: string; port: number; child: ChildProcess; logFile: string; exited: Promise<{ code: number | null; signal: string | null; at: number }> }
const home = mkdtempSync(join(tmpdir(), 'handover-cwd-')); // no .env here: the servers see only this environment
function boot(name: string, cwd: string, port: number): Backend {
  const logFile = join(OUT, `${name}.log`);
  const out = createWriteStream(logFile);
  const child = spawn(process.execPath, [join(cwd, 'dist/bootstrap.js')], {
    cwd: home,
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'local', PORT: String(port), LOG_LEVEL: 'info', DATABASE_URL: db.href, REDIS_URL: `redis://127.0.0.1:${REDIS}`,
      SUPABASE_URL: `http://127.0.0.1:${AUTH}`, SUPABASE_ANON_KEY: 'local', SUPABASE_JWKS_URL: `http://127.0.0.1:${AUTH}/jwks`, SUPABASE_JWT_ISSUER: issuer, SUPABASE_JWT_AUDIENCE: 'authenticated',
      DB_POOL_MAX: '12', RANKED_HUMAN_QUEUE_ENABLED: 'true', AUCTION_ENABLED: 'true', AUCTION_V2_ENABLED: 'true', ZONE_MATCH_QUEUE_ENABLED: 'true', ZONE_MATCH_BOT_ENABLED: 'true',
      FOOTBALL_GRID_QUEUE_ENABLED: 'true', FOOTBALL_GRID_LOBBY_ENABLED: 'true', FOOTBALL_GRID_BOTS_ENABLED: 'true', FOOTBALL_GRID_CONTENT_ENABLED: 'true', FOOTBALL_GRID_RULES_ENABLED: 'true',
      SEASON3_ITEMS_ENABLED: 'true', SEASON3_REWARDS_ENABLED: 'true', SEASON3_RANKED_ENABLED: 'true', SEASON3_PLAY_ENABLED: 'true', PERSISTENT_BOTS_ENABLED: 'true', OBJECTIVES_ENABLED: 'false',
      DUEL_GAMES_ENABLED: 'buscaminas,pistas,ultimo,minuto', RAILWAY_DEPLOYMENT_DRAINING_SECONDS: String(GRACE_S), ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout!.pipe(out); child.stderr!.pipe(out);
  const exited = new Promise<{ code: number | null; signal: string | null; at: number }>((r) => child.once('exit', (code, signal) => r({ code, signal, at: Date.now() })));
  return { name, port, child, logFile, exited };
}
async function ready(b: Backend): Promise<void> {
  for (let i = 0; i < 180; i += 1) {
    if (b.child.exitCode !== null) throw new Error(`${b.name} exited while booting, see ${b.logFile}`);
    try { if ((await fetch(`http://127.0.0.1:${b.port}/health/ready`)).ok) return; } catch { /* booting */ }
    await sleep(500);
  }
  throw new Error(`${b.name} not ready`);
}

/* ── edge ─────────────────────────────────────────────────────────────── */
let active: number[] = [];
let turn = 0;
const pipes = new Set<TcpSocket>();
const edge = createTcp((incoming) => {
  const port = active[turn++ % Math.max(1, active.length)];
  if (!port) { incoming.destroy(); return; }
  const upstream = tcpConnect(port, '127.0.0.1');
  pipes.add(incoming);
  const end = () => { incoming.destroy(); upstream.destroy(); pipes.delete(incoming); };
  incoming.on('error', end).on('close', end); upstream.on('error', end).on('close', end);
  incoming.pipe(upstream).pipe(incoming);
});
await new Promise<void>((r) => edge.listen(EDGE, '127.0.0.1', r));

/* ── clients ──────────────────────────────────────────────────────────── */
type Payload = Record<string, any>;
const GAMES = ['aproximado', 'shared_player', 'name_chain', 'tenable', 'football_race', 'codenames', 'dato_falso', 'conexiones', 'darts501', 'draft', 'zone_match', 'countdown', 'career_path', 'minuto', 'buscaminas', 'pistas', 'ultimo', 'codenames@2', 'codenames@3', 'zone_match@2', 'zone_match@6', 'zone_match@7'];
/** Anything here after the hand-over began is something a player would notice. */
const BAD = new Set(['match:opponent_disconnected', 'match:rejoin_available', 'match:forfeit_pending', 'match:party_dropout', 'grid:paused', 'draft:opponent_disconnected', 'auction:opponent_disconnected', 'auction:rejoin_available',
  'auction:search_cancelled', 'ranked:queue_left', 'lobby:closed', 'grid:cancelled']);
let next = 0;
let signalAt = 0;
class Client {
  readonly user = people[next++]!;
  socket!: Socket;
  events: Array<{ at: number; e: string; p: Payload }> = [];
  downs: Array<{ at: number; reason: string; backAt?: number }> = [];
  latest = new Map<string, Payload>();
  refusals: string[] = [];
  matchId = '';
  private acked = new Set<string>();
  private gridVersion = -1;
  constructor(readonly role: string) {}
  async open(): Promise<this> {
    const token = await tokenOf(this.user);
    this.socket = io(`http://127.0.0.1:${EDGE}`, { transports: ['websocket'], auth: { token, games: GAMES }, forceNew: true });
    this.socket.on('connect_error', (error) => { this.refusals.push(error.message); });
    this.socket.on('disconnect', (reason) => this.downs.push({ at: Date.now(), reason }));
    this.socket.on('connect', () => {
      const d = this.downs.at(-1); if (d && !d.backAt) d.backAt = Date.now();
      if (!d) return;
      // What the web app's screens do when the connection returns.
      const room = this.latest.get('room:state');
      if (room && !['completed', 'cancelled'].includes(room.status)) this.socket.emit('room:resync', { matchId: room.matchId, locale: 'en', games: GAMES });
      const grid = this.latest.get('grid:match_found');
      if (grid) this.socket.emit('grid:resync', { matchId: grid.matchId });
      const a2 = this.latest.get('auction2:state');
      if (a2) this.socket.emit('auction2:sync', { matchId: a2.matchId ?? a2.state?.matchId });
    });
    this.socket.onAny((e: string, p: Payload) => { this.events.push({ at: Date.now(), e, p }); this.latest.set(e, p); this.play(e, p ?? {}); });
    await this.until(() => this.socket.connected, 'connected', 20_000);
    return this;
  }
  async until(ok: () => unknown, what: string, ms = 30_000): Promise<void> {
    const end = Date.now() + ms;
    while (!ok()) { if (Date.now() > end) throw new Error(`${this.role}: timed out waiting for ${what}; last: ${this.events.slice(-6).map((x) => x.e + ':' + JSON.stringify(x.p)?.slice(0, 160)).join(' | ')}`); await sleep(50); }
  }
  seen(e: string) { return this.latest.has(e); }
  ack(event: string, payload: Payload): Promise<Payload> {
    return new Promise((done, fail) => this.socket.timeout(15_000).emit(event, payload, (err: Error | null, r: Payload) => (err ? fail(err) : r?.ok ? done(r) : fail(new Error(`${event}: ${r?.code}`)))));
  }
  private once(key: string, fn: () => void, ms = 150) { if (this.acked.has(key)) return; this.acked.add(key); setTimeout(fn, ms); }
  private play(e: string, p: Payload): void {
    const s = this.socket;
    if (e === 'room:found') { this.matchId = p.matchId; s.emit('room:ready', { matchId: p.matchId, locale: 'en', games: GAMES }); }
    if (e === 'room:state' && p.status === 'ready') this.once(`ready:${p.matchId}`, () => s.emit('room:ready', { matchId: p.matchId, locale: 'en', games: GAMES }));
    if (e === 'match:start') { this.matchId = p.matchId; s.emit('match:kickoff_ui_ready', { matchId: p.matchId }); }
    if (e === 'match:waiting_for_ready') s.emit(p.phase === 'resume' ? 'match:resume_ui_ready' : 'match:kickoff_ui_ready', { matchId: p.matchId });
    if (e === 'match:rejoin_available') s.emit('match:rejoin', { matchId: p.matchId });
    if (e === 'match:question') {
      s.emit('match:question_revealed', { matchId: p.matchId, qIndex: p.qIndex });
      this.once(`q:${p.matchId}:${p.qIndex}`, () => s.emit('match:answer', { matchId: p.matchId, qIndex: p.qIndex, selectedIndex: 0, timeMs: 2500 }), 2500);
    }
    if (e === 'match:round_result') setTimeout(() => s.emit('match:ready_for_next_question', { matchId: p.matchId, qIndex: p.qIndex }), 1500);
    if (e === 'draft:start') s.emit('draft:ui_ready', { lobbyId: p.lobbyId });
    if (e.startsWith('grid:')) this.grid(p.state, e);
  }
  private grid(state: Payload | undefined, e: string): void {
    if (!state?.matchId || state.stateVersion < this.gridVersion) return;
    this.gridVersion = state.stateVersion; this.matchId = state.matchId;
    const cmd = (event: string, extra: Payload = {}, ms = 100) => this.once(`${event}:${state.stateVersion}`, () => this.socket.emit(event, { matchId: state.matchId, commandId: randomUUID(), expectedStateVersion: state.stateVersion, ...extra }), ms);
    const me = state.players?.find((x: Payload) => x.userId === this.user.id);
    if (e === 'grid:match_found' && !me?.handoffAcknowledged) cmd('grid:match_found_ack');
    if (state.phase === 'loading' && !me?.ready) cmd('grid:client_ready');
    if (state.phase === 'turn' && state.currentPlayerUserId === this.user.id) cmd('grid:submit_answer', { cellIndex: state.turnNumber % 9, text: `zz ${state.turnNumber}`, locale: 'en' }, 2500);
  }
}

/* ── scenarios (each returns its clients once the match is live) ──────── */
const open = (role: string) => new Client(role).open();
const heartbeats: NodeJS.Timeout[] = [];
const scenarios: Record<string, () => Promise<Client[]>> = {
  async kickoff_bot() {
    const c = await open('kickoff_bot');
    c.socket.emit('zone:search_start', { attemptId: randomUUID() });
    await c.until(() => c.latest.get('room:state')?.status === 'active', 'an active Kick Off match', 45_000);
    return [c];
  },
  async room3() {
    const [h, a, b] = [await open('room3'), await open('room3'), await open('room3')];
    const made = await h.ack('lobby:create', { mode: 'friendly', isPublic: false, gameMode: 'room_game', roomGame: opt('room-game', 'aproximado') });
    for (const g of [a, b]) await g.ack('lobby:join_by_code', { inviteCode: made.inviteCode });
    for (const g of [h, a, b]) g.socket.emit('lobby:ready', { ready: true });
    await h.until(() => h.latest.get('lobby:state')?.members?.length === 3 && h.latest.get('lobby:state')!.members.every((m: Payload) => m.isReady), 'everyone ready');
    h.socket.emit('lobby:start', { lobbyId: made.lobbyId });
    for (const g of [h, a, b]) await g.until(() => g.latest.get('room:state')?.status === 'active', 'the room match', 30_000);
    return [h, a, b];
  },
  async lobby_waiting() {
    const [h, g] = [await open('lobby_waiting'), await open('lobby_waiting')];
    const made = await h.ack('lobby:create', { mode: 'friendly', isPublic: false });
    await g.ack('lobby:join_by_code', { inviteCode: made.inviteCode });
    await h.until(() => h.latest.get('lobby:state')?.members?.length === 2, 'the guest');
    return [h, g];
  },
  async quiz_ai() {
    const c = await open('quiz_ai');
    c.socket.emit('dev:quick_match', {});
    await c.until(() => c.seen('match:question'), 'the first question', 40_000);
    return [c];
  },
  async quiz_1v1() {
    const [h, g] = [await open('quiz_1v1'), await open('quiz_1v1')];
    const made = await h.ack('lobby:create', { mode: 'friendly', isPublic: false });
    await g.ack('lobby:join_by_code', { inviteCode: made.inviteCode });
    h.socket.emit('lobby:update_settings', { lobbyId: made.lobbyId, gameMode: 'friendly_possession', friendlyRandom: true });
    await sleep(500);
    for (const x of [h, g]) x.socket.emit('lobby:ready', { ready: true });
    await h.until(() => h.latest.get('lobby:state')?.members?.every((m: Payload) => m.isReady), 'both ready');
    h.socket.emit('lobby:start', { lobbyId: made.lobbyId });
    for (const x of [h, g]) await x.until(() => x.seen('match:question'), 'the first question', 45_000);
    return [h, g];
  },
  async party_quiz() {
    const all = [await open('party_quiz'), await open('party_quiz'), await open('party_quiz')];
    const h = all[0]!;
    const made = await h.ack('lobby:create', { mode: 'friendly', isPublic: false });
    for (const g of all.slice(1)) await g.ack('lobby:join_by_code', { inviteCode: made.inviteCode });
    const [cat] = await sql`SELECT q.category_id id FROM questions q JOIN question_payloads p ON p.question_id=q.id JOIN categories c ON c.id=q.category_id WHERE c.is_active AND q.status='published' AND q.visibility='public' AND q.ranked_eligible AND p.payload->>'type'='mcq_single' GROUP BY 1 HAVING count(*)>=100 ORDER BY count(*) DESC LIMIT 1`;
    h.socket.emit('lobby:update_settings', { lobbyId: made.lobbyId, gameMode: 'friendly_party_quiz', friendlyRandom: false, friendlyCategoryAId: cat!.id });
    await h.until(() => h.latest.get('lobby:state')?.settings?.gameMode === 'friendly_party_quiz' && h.latest.get('lobby:state')?.settings?.friendlyCategoryAId === cat!.id, 'party settings');
    for (const x of all) x.socket.emit('lobby:ready', { ready: true });
    await h.until(() => h.latest.get('lobby:state')?.members?.every((m: Payload) => m.isReady), 'everyone ready');
    h.socket.emit('lobby:start', { lobbyId: made.lobbyId });
    for (const x of all) await x.until(() => x.seen('match:question'), 'the first question', 45_000);
    return all;
  },
  async grid_1v1() {
    const both = [await open('grid_1v1'), await open('grid_1v1')];
    for (const x of both) { x.socket.emit('grid:search_start', { locale: 'en' }); heartbeats.push(setInterval(() => { if (x.matchId && x.socket.connected) x.socket.emit('grid:presence_heartbeat', { matchId: x.matchId }); }, 5_000)); }
    for (const x of both) await x.until(() => x.events.some((v) => v.p?.state?.phase === 'turn'), 'a Tic Tac Toe turn', 45_000);
    return both;
  },
  async auction() {
    const c = await open('auction');
    c.socket.emit('auction:search_start', { locale: 'en' });
    await c.until(() => [...c.latest.keys()].some((k) => k.startsWith('auction2:') || k === 'auction:match_started'), 'an Auction table', 45_000);
    return [c];
  },
  async search_ranked() {
    const c = await open('search_ranked');
    return [c]; // the search starts just before the signal
  },
};

/* ── run ──────────────────────────────────────────────────────────────── */
const names = opt('scenarios', Object.keys(scenarios).join(',')).split(',');
let code = 1;
const servers: Backend[] = [];
try {
  await sleep(500);
  const olds = Array.from({ length: OLD_COUNT }, (_, i) => boot(`old-${i + 1}`, OLD, BASE + 1 + i));
  servers.push(...olds);
  await Promise.all(olds.map(ready));
  active = olds.map((o) => o.port);
  log(`${OLD_COUNT} old server(s) ready`);
  const idle: Client[] = [];
  while (idle.length < IDLE) idle.push(...await Promise.all(Array.from({ length: Math.min(8, IDLE - idle.length) }, () => open('idle'))));
  const settled = await Promise.allSettled(names.map((n) => scenarios[n]!()));
  const groups: Array<{ name: string; clients: Client[] }> = [];
  settled.forEach((r, i) => { if (r.status === 'fulfilled') groups.push({ name: names[i]!, clients: r.value }); else log(`SETUP FAILED ${names[i]}: ${String(r.reason.message).slice(0, 900)}`); });
  log(`live: ${groups.map((g) => g.name).join(', ')}; idle ${idle.length}`);

  const fresh = Array.from({ length: NEW_COUNT }, (_, i) => boot(`new-${i + 1}`, NEW, BASE + 11 + i));
  servers.push(...fresh);
  await Promise.all(fresh.map(ready));
  await sleep(WARM_S * 1000);
  groups.find((g) => g.name === 'search_ranked')?.clients[0]!.socket.emit('zone:search_start', { attemptId: randomUUID() });
  await sleep(600);
  active = fresh.map((f) => f.port);
  signalAt = Date.now();
  for (const o of olds) o.child.kill('SIGTERM');
  log('edge moved, SIGTERM sent');
  const killer = setTimeout(() => { for (const o of olds) if (o.child.exitCode === null) { log(`${o.name} still running at ${KILL_AFTER_S}s: SIGKILL`); o.child.kill('SIGKILL'); } }, KILL_AFTER_S * 1000);
  const ends = await Promise.all(olds.map((o) => o.exited));
  clearTimeout(killer);
  const exitMs = Math.max(...ends.map((e) => e.at)) - signalAt;
  log(`old server(s) gone after ${(exitMs / 1000).toFixed(1)}s, ${JSON.stringify(ends.map((e) => e.code ?? e.signal))}`);
  if (fresh.length) await sleep(AFTER_S * 1000);

  /* verdict */
  const all = [...idle, ...groups.flatMap((g) => g.clients)];
  const downs = all.flatMap((c) => c.downs.map((d) => (d.backAt ?? Date.now()) - d.at)).sort((a, b) => a - b);
  const starts = all.flatMap((c) => c.downs.map((d) => d.at - signalAt)).sort((a, b) => a - b);
  const pct = (xs: number[], p: number) => xs[Math.min(xs.length - 1, Math.floor(xs.length * p))] ?? 0;
  let worst = 0; for (const s of starts) worst = Math.max(worst, starts.filter((x) => x >= s && x < s + 1000).length);
  /** How the client's match ended, or that it is still going. */
  const ending = (c: Client) => {
    const room = c.latest.get('room:state');
    if (room) return `${room.status}${room.result?.reason ? `:${room.result.reason}` : ''}`;
    if (c.seen('match:final_results')) return `final${c.latest.get('match:final_results')?.winnerDecisionMethod ? `:${c.latest.get('match:final_results')!.winnerDecisionMethod}` : ''}`;
    const grid = [...c.events].reverse().find((v) => v.p?.state?.phase)?.p.state;
    if (grid) return `${grid.phase}${grid.terminalReason ? `:${grid.terminalReason}` : ''}`;
    return c.seen('match:start') ? 'playing' : '-';
  };
  const rows: Payload[] = [];
  for (const g of groups) {
    const bad: Record<string, number> = {};
    for (const c of g.clients) for (const v of c.events) if (v.at >= signalAt) {
      const key = v.e === 'match:start' ? 'match:start again' : v.e === 'error' || v.e.endsWith(':error') ? `${v.e} ${v.p?.code ?? ''}` : BAD.has(v.e) ? v.e
        : v.e === 'room:state' && (v.p?.seats ?? v.p?.players ?? []).some((x: Payload) => x.active !== false && x.connected === false) ? 'room: a player shown as away' : null;
      if (key) bad[key] = (bad[key] ?? 0) + 1;
    }
    // Longest silence in the match's own events: before and after the signal.
    const gap = (from: number, to: number) => { const ats = g.clients.flatMap((c) => c.events.filter((v) => /^(room|match|grid|auction2?|draft):/.test(v.e) && v.at >= from && v.at <= to).map((v) => v.at)).sort((a, b) => a - b); let m = 0; for (let i = 1; i < ats.length; i += 1) m = Math.max(m, ats[i]! - ats[i - 1]!); return m; };
    rows.push({ game: g.name, drops: g.clients.map((c) => c.downs.length).join('/'), reasons: [...new Set(g.clients.flatMap((c) => c.downs.map((d) => d.reason)))].join(','), back_ms: Math.max(0, ...g.clients.flatMap((c) => c.downs.map((d) => (d.backAt ?? Infinity) - d.at))), quiet_before_s: +(gap(0, signalAt) / 1000).toFixed(1), quiet_after_s: +(gap(signalAt - 1000, Date.now()) / 1000).toFixed(1), last_event_s: Math.round((Math.max(0, ...g.clients.flatMap((c) => c.events.map((v) => v.at))) - signalAt) / 1000), ended: [...new Set(g.clients.map((c) => ending(c)))].join(','), noticed: JSON.stringify(bad) });
  }
  const zone = groups.find((g) => g.name === 'kickoff_bot')?.clients[0];
  if (zone?.matchId) {
    const moves = await sql<{ ms: number }[]>`SELECT (extract(epoch FROM created_at)*1000)::float8 AS ms FROM room_commands WHERE match_id = ${zone.matchId} AND user_id <> ${zone.user.id} ORDER BY created_at`;
    const after = moves.map((m) => Math.round((m.ms - signalAt) / 1000)).filter((s) => s > -20);
    log(`Kick Off bot moves, seconds from the signal: ${after.join(' ')}`);
  }
  console.table(rows);
  const text = olds.map((o) => readFileSync(o.logFile, 'utf8')).join('\n');
  const after = text.slice(Math.max(0, text.indexOf('Received shutdown signal')));
  const count = (re: RegExp) => (after.match(re) ?? []).length;
  const summary = {
    sockets: all.length, dropped_per_client_max: Math.max(...all.map((c) => c.downs.length)), biggest_second: worst,
    last_drop_s: +((starts.at(-1) ?? 0) / 1000).toFixed(1), back_p50_ms: pct(downs, 0.5), back_p95_ms: pct(downs, 0.95), refusals: Object.fromEntries(Object.entries(Object.groupBy(all.flatMap((c) => c.refusals), (m) => m)).map(([k, v]) => [k, v!.length])), never_back: all.filter((c) => !c.socket.connected).length,
    old_exit_s: +(exitMs / 1000).toFixed(1), old_exit: ends.map((e) => e.code ?? e.signal), noticed_games: rows.filter((r) => r.noticed !== '{}').length,
    old_log: { taskFailed: count(/Socket DB task failed/g), clientClosed: count(/client is closed/gi), connectionEnded: count(/CONNECTION_ENDED/g), fatal: count(/FATAL/g), errors: count(/\[(ERROR|WARN)\]|"level":(40|50|60)/g) },
  };
  console.log(JSON.stringify(summary, null, 1));
  writeFileSync(join(OUT, 'summary.json'), JSON.stringify({ summary, rows }, null, 1));
  writeFileSync(join(OUT, 'events.json'), JSON.stringify(groups.flatMap((g) => g.clients.map((c) => ({ game: g.name, user: c.user.id, downs: c.downs.map((d) => ({ ...d, at: d.at - signalAt, backAt: d.backAt && d.backAt - signalAt })), events: c.events.map((v) => [v.at - signalAt, v.e, JSON.stringify(v.p)?.slice(0, 400)]) })))));
  for (const c of all) c.socket.disconnect();
  code = 0;
} catch (error) {
  console.error(error);
} finally {
  heartbeats.forEach(clearInterval);
  for (const s of servers) if (s.child.exitCode === null) s.child.kill('SIGKILL');
  redis.kill('SIGKILL'); edge.close(); jwks.close(); pipes.forEach((p) => p.destroy());
  await sql`UPDATE room_matches SET status='cancelled', ended_at=now() WHERE status IN ('ready','active')`.catch(() => undefined);
  await sql`UPDATE matches SET status='abandoned', ended_at=now() WHERE status='active'`.catch(() => undefined);
  await sql`DELETE FROM lobbies WHERE status='waiting' AND host_user_id IN ${sql(people.map((p) => p.id))}`.catch(() => undefined);
  await sql.end({ timeout: 2 });
  log(`files: ${OUT}`);
  process.exit(code);
}
