import 'express-async-errors';
import { randomBytes } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express, { type ErrorRequestHandler, type Request, type Router } from 'express';
import request from 'supertest';
import { closeServer, listenOnLoopback } from '../http/loopback-server.js';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface DiscoveredRoute {
  method: HttpMethod;
  template: string;
  samplePath: string;
}

export interface RequestRecord {
  reqId: string;
  method: string;
  url: string;
  role: string | null;
  outcome: 'allowed' | 'unauthenticated' | 'forbidden' | 'not_found' | 'error';
  status: number;
  localAddress: string | undefined;
  localPort: number | undefined;
}

export interface GuardedResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
  text: string;
  record: RequestRecord;
}

export interface GuardedTestServer {
  readonly runId: string;
  readonly host: '127.0.0.1';
  readonly port: number;
  readonly server: Server;
  readonly records: Map<string, RequestRecord>;
  send(opts: {
    method: HttpMethod;
    path: string;
    token?: string;
    body?: Record<string, unknown>;
  }): Promise<GuardedResponse>;
  close(): Promise<void>;
}

export const RUN_HEADER = 'x-local-desk-test-run';
export const REQ_HEADER = 'x-local-desk-req-id';

function outcomeForStatus(status: number): RequestRecord['outcome'] {
  if (status >= 200 && status < 400) return 'allowed';
  if (status === 401) return 'unauthenticated';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  return 'error';
}

/**
 * Verifies that an HTTP response genuinely came from our in-process guarded server.
 * Throws "answer of a foreign server" with the unexpected body and headers if the
 * random per-run header or matching in-process request record is missing or disagrees.
 */
export function assertOwnServerAnswer(params: {
  runId: string;
  reqId: string;
  expectedPath: string;
  res: { status: number; headers: Record<string, string | string[] | undefined>; text: string };
  records: ReadonlyMap<string, RequestRecord>;
}): RequestRecord {
  const { runId, reqId, expectedPath, res, records } = params;
  const gotRun = res.headers[RUN_HEADER];
  const gotReq = res.headers[REQ_HEADER];
  const record = records.get(reqId);

  const foreignDetails =
    `expected run=${runId} req=${reqId} path=${expectedPath}; ` +
    `got status=${res.status} run=${String(gotRun)} req=${String(gotReq)} ` +
    `record=${record ? JSON.stringify(record) : 'missing'} ` +
    `headers=${JSON.stringify(res.headers)} body=${res.text.slice(0, 600)}`;

  if (gotRun !== runId || gotReq !== reqId || !record) {
    throw new Error(`answer of a foreign server: ${foreignDetails}`);
  }
  if (record.status !== res.status || record.url !== expectedPath) {
    throw new Error(`answer of a foreign server (record mismatch): ${foreignDetails}`);
  }
  return record;
}

/**
 * Starts ONE Express HTTP server explicitly bound to 127.0.0.1 (IPv4 loopback)
 * with a unique random per-run header and an in-process request ledger.
 */
export async function startGuardedTestServer(
  routes: Router,
  errorHandler: ErrorRequestHandler,
): Promise<GuardedTestServer> {
  const runId = randomBytes(16).toString('hex');
  const records = new Map<string, RequestRecord>();
  let seq = 0;

  const app = express();
  app.use(express.json());
  app.use((req: Request, res, next) => {
    const reqId = typeof req.headers[REQ_HEADER] === 'string'
      ? req.headers[REQ_HEADER]
      : `untagged-${++seq}`;
    res.setHeader(RUN_HEADER, runId);
    res.setHeader(REQ_HEADER, reqId);
    res.on('finish', () => {
      const userRole = (req as Request & { user?: { role?: string } }).user?.role ?? null;
      records.set(reqId, {
        reqId,
        method: req.method,
        url: req.originalUrl,
        role: userRole,
        outcome: outcomeForStatus(res.statusCode),
        status: res.statusCode,
        localAddress: req.socket.localAddress,
        localPort: req.socket.localPort,
      });
    });
    next();
  });
  app.use(routes);
  app.use(errorHandler);

  const server = await listenOnLoopback(app);
  const addr = server.address() as AddressInfo;

  return {
    runId,
    host: '127.0.0.1',
    port: addr.port,
    server,
    records,
    async send({ method, path, token, body }) {
      const reqId = `${runId.slice(0, 8)}-${++seq}`;
      const lower = method.toLowerCase() as 'get' | 'post' | 'put' | 'patch' | 'delete';
      let req = request(server)[lower](path).set(REQ_HEADER, reqId);
      if (token) req = req.set('Authorization', `Bearer ${token}`);
      if (body !== undefined || method === 'POST' || method === 'PUT') {
        req = req.send(body ?? {});
      }
      const res = await req;
      // A big answer can be here before its request is written down.
      for (let i = 0; i < 50 && !records.has(reqId); i += 1) await new Promise((r) => { setTimeout(r, 2); });
      const record = assertOwnServerAnswer({
        runId,
        reqId,
        expectedPath: path,
        res: {
          status: res.status,
          headers: res.headers as Record<string, string | string[] | undefined>,
          text: res.text ?? '',
        },
        records,
      });
      return {
        status: res.status,
        headers: res.headers as Record<string, string | string[] | undefined>,
        body: res.body,
        text: res.text ?? '',
        record,
      };
    },
    async close() {
      await closeServer(server);
    },
  };
}

function regexpToMount(re: RegExp): string {
  const src = re.source
    .replace(/^\\\^|\^/g, '')
    .replace(/\\\/\?\(\?=\\\/\|\$\)$/g, '')
    .replace(/\\\//g, '/')
    .replace(/\(\?:\(\[\^\\\/\]\+\?\)\)/g, ':param')
    .replace(/\$$/g, '');
  return src === '/' ? '' : src;
}

function fillParams(template: string): string {
  return template.replace(/:([A-Za-z0-9_]+)(\([^)]*\))?/g, (_match, name: string) => {
    const lower = name.toLowerCase();
    if (lower.includes('id') || lower === 'uuid') return '00000000-0000-4000-8000-000000000001';
    if (lower.includes('day') || lower.includes('date')) return '2026-12-30';
    if (lower.includes('market') || lower.includes('country')) return 'ge';
    return 'sample';
  });
}

interface ExpressLayerLike {
  name?: string;
  regexp?: RegExp;
  handle?: { stack?: ExpressLayerLike[] };
  route?: {
    path: string | string[];
    methods: Record<string, boolean>;
  };
}

/**
 * Walks an Express router tree and collects every GET/POST/PUT/PATCH/DELETE route under
 * `/api/v1/admin` excluding the editors' own `/api/v1/admin/harness/local-desk` and what is below it, so any newly added
 * admin route is covered automatically.
 */
export function discoverAdminRoutes(root: Router): {
  adminRoutes: DiscoveredRoute[];
  localDeskRoutes: DiscoveredRoute[];
  /** Everything else that is mounted: what players, guests and partners can ask. */
  playerRoutes: DiscoveredRoute[];
} {
  const all: DiscoveredRoute[] = [];
  const seen = new Set<string>();

  function walk(stack: ExpressLayerLike[], prefix: string): void {
    for (const layer of stack) {
      if (layer.route) {
        const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
        const methods = Object.keys(layer.route.methods)
          .filter((m) => layer.route!.methods[m])
          .map((m) => m.toUpperCase())
          .filter((m): m is HttpMethod => m === 'GET' || m === 'POST' || m === 'PUT' || m === 'PATCH' || m === 'DELETE');
        for (const p of paths) {
          const template = `${prefix}${p === '/' ? '' : p}` || '/';
          for (const method of methods) {
            const key = `${method} ${template}`;
            if (seen.has(key)) continue;
            seen.add(key);
            all.push({ method, template, samplePath: fillParams(template) });
          }
        }
      } else if (layer.name === 'router' && layer.handle?.stack) {
        const mount = layer.regexp ? regexpToMount(layer.regexp) : '';
        walk(layer.handle.stack, prefix + mount);
      }
    }
  }

  const DOOR = '/api/v1/admin/harness/local-desk';
  const ofEditors = (r: DiscoveredRoute) => r.template === DOOR || r.template.startsWith(`${DOOR}/`);
  const rootStack = (root as unknown as { stack?: ExpressLayerLike[] }).stack ?? [];
  walk(rootStack, '');

  return {
    adminRoutes: all.filter((r) => r.template.startsWith('/api/v1/admin') && !ofEditors(r)),
    localDeskRoutes: all.filter(ofEditors),
    playerRoutes: all.filter((r) => !r.template.startsWith('/api/v1/admin')),
  };
}
