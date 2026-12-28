/**
 * Fetching a picture from an address an editor typed (WL content, Auction card
 * and manager pictures): only public internet hosts may be fetched. IPv4-mapped IPv6 ("::ffff:7f00:1") is matched against the
 * IPv4 rules by node's BlockList, which is why this is not a hand-rolled
 * prefix check.
 */
import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';

const MAX_REDIRECTS = 3;

const PRIVATE_NETS = new BlockList();
for (const [addr, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) {
  PRIVATE_NETS.addSubnet(addr, prefix, 'ipv4');
}
for (const [addr, prefix] of [
  // NAT64 and 6to4 embed an arbitrary IPv4 address that BlockList does not check against the IPv4 rules.
  ['::', 128], ['::1', 128], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['2002::', 16],
  ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['2001:db8::', 32],
] as const) {
  PRIVATE_NETS.addSubnet(addr, prefix, 'ipv6');
}

/** True for loopback, private, link-local, multicast, documentation and unspecified addresses — and for anything that is not an IP. */
export function isPrivateAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return PRIVATE_NETS.check(ip, 'ipv4');
  if (family === 6) return PRIVATE_NETS.check(ip, 'ipv6');
  return true;
}

export function isForbiddenHostname(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || host === '';
}

/** Resolve the host and refuse anything that is not a public internet address; returns the vetted addresses. */
async function resolvePublicHost(url: URL): Promise<Array<{ address: string; family: number }>> {
  if (!/^https?:$/.test(url.protocol)) throw new Error('only http(s) URLs');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isForbiddenHostname(host)) throw new Error('host not allowed');
  const addresses = isIP(host)
    ? [{ address: host, family: isIP(host) }]
    : await lookup(host, { all: true }).then((r) => r.map((a) => ({ address: a.address, family: a.family }))).catch(() => []);
  if (!addresses.length) throw new Error('host does not resolve');
  if (addresses.some((a) => isPrivateAddress(a.address))) throw new Error('host not allowed');
  return addresses;
}

export interface SafeResponse { status: number; headers: Record<string, string>; body: Buffer | null; overLimit: boolean; finalUrl: string }

/**
 * GET with the connection pinned to the address we validated (no second DNS
 * lookup → no rebinding), manual redirects (each hop re-validated), a hard
 * byte cap enforced while streaming, and one deadline for the whole thing.
 */
export async function fetchImageSafely(url: string, limit: number, deadlineMs: number): Promise<SafeResponse> {
  // One wall-clock deadline for DNS + every redirect hop + body streaming. A
  // socket idle timeout alone would let a trickling server hold the import
  // queue forever; on expiry the live request is destroyed.
  let active: http.ClientRequest | null = null;
  let expired = false;
  const deadline = new Promise<never>((_, reject) => {
    setTimeout(() => { expired = true; active?.destroy(new Error('deadline')); reject(new Error(`timed out after ${deadlineMs / 1000}s`)); }, deadlineMs).unref();
  });
  const work = (async (): Promise<SafeResponse> => {
    let current = new URL(url);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const addresses = await resolvePublicHost(current);
      if (expired) throw new Error(`timed out after ${deadlineMs / 1000}s`);
      const pinned = addresses[0]!;
      const res = await new Promise<SafeResponse>((resolve, reject) => {
        const mod = current.protocol === 'https:' ? https : http;
        const req = mod.request(current, {
          method: 'GET',
          timeout: deadlineMs,
          // Pin the socket to the vetted address; TLS SNI/verification still use the hostname.
          lookup: ((_host: string, opts: { all?: boolean }, cb: (...args: unknown[]) => void) => {
            // Newer Node resolves with { all: true } (happy eyeballs) — answer in whichever shape was asked for.
            if (opts?.all) cb(null, [{ address: pinned.address, family: pinned.family }]);
            else cb(null, pinned.address, pinned.family);
          }) as unknown as import('node:net').LookupFunction,
          headers: {
            'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Safari/537.36 QuizballCMS/1.0',
            accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
            referer: `${current.protocol}//${current.host}/`,
          },
        }, (r) => {
          const headers: Record<string, string> = {};
          for (const [k, v] of Object.entries(r.headers)) if (typeof v === 'string') headers[k] = v;
          const status = r.statusCode ?? 0;
          if (status >= 300 && status < 400) { r.resume(); resolve({ status, headers, body: null, overLimit: false, finalUrl: current.toString() }); return; }
          const chunks: Buffer[] = []; let total = 0; let over = false;
          r.on('data', (chunk: Buffer) => {
            if (over) return;
            total += chunk.length;
            if (total > limit) { over = true; req.destroy(); resolve({ status, headers, body: null, overLimit: true, finalUrl: current.toString() }); return; }
            chunks.push(chunk);
          });
          r.on('end', () => { if (!over) resolve({ status, headers, body: Buffer.concat(chunks), overLimit: false, finalUrl: current.toString() }); });
          r.on('error', reject);
        });
        active = req;
        req.on('timeout', () => { req.destroy(new Error(`timed out after ${deadlineMs / 1000}s`)); });
        req.on('error', reject);
        req.end();
      });
      active = null;
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers['location'];
        if (!location) throw new Error(`redirect without location (HTTP ${res.status})`);
        current = new URL(location, current);
        continue;
      }
      return res;
    }
    throw new Error('too many redirects');
  })();
  return Promise.race([work, deadline]);
}
