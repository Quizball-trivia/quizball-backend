import { z } from 'zod';
import { config } from '../../core/config.js';
import { ConflictError, ExternalServiceError, NotFoundError } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';

// HQ → Marketing → Shorts. The Shorts Maker (quizball-question-agents, ops/shorts) runs on its own server and is the only one that
// changes a Short. Here is the page as it last sent it, what people asked for since, and the finished files. It calls us, never
// the other way round: often while somebody has the page open, else every ten seconds.

export const SHORTS_BUCKET = 'hq-shorts';
const LINK_SECONDS = 60 * 60;
/** How long the page counts as open after it last loaded, and how long the maker may be silent before it counts as off. */
const OPEN_MS = 2 * 60_000;
const OFF_MS = 2 * 60_000;
/** How long a person's click waits for the maker before it is left for later. */
const WAIT_MS = 14_000;

const id = z.string().regex(/^[\w-]{1,40}$/);
const version = z.number().int().min(1).max(999);
const triedAt = z.string().max(40).optional();

export const shortsViewSchema = z.object({
  maker: z.object({ auto: z.boolean(), perDay: z.number() }).passthrough(),
  videos: z.array(z.object({ id, people: z.array(z.object({ id }).passthrough()).nullish() }).passthrough()).max(400),
  shorts: z.array(z.object({ id, title: z.string(), versions: z.array(z.object({ n: version }).passthrough()).min(1) }).passthrough()).max(400),
}).passthrough();
export type ShortsView = z.infer<typeof shortsViewSchema>;

export const shortsSyncSchema = z.object({
  /** Only when it changed. */
  view: shortsViewSchema.optional(),
  answers: z.array(z.object({ id: z.number().int().positive(), ok: z.boolean(), message: z.string().max(500).nullish() }).strict()).max(50).default([]),
}).strict();
export type ShortsSync = z.infer<typeof shortsSyncSchema>;

export const shortsUploadSchema = z.union([
  z.object({ short: id, version }).strict(),
  z.object({ video: id, person: id }).strict(),
]);
export type ShortsUpload = z.infer<typeof shortsUploadSchema>;

export const shortsLinkSchema = z.object({ short: id, version }).strict();
export type ShortsLink = z.infer<typeof shortsLinkSchema>;

/** What a person can ask for, by the last word of its address. The maker checks each again before it does it. */
export const shortsAskBodies = {
  videos: z.object({ url: z.string().trim().min(1).max(300), note: z.string().trim().max(500).optional(), force: z.boolean().optional() }).strict(),
  settings: z.object({
    auto: z.boolean().optional(), perDay: z.number().int().min(1).max(10).optional(),
    posting: z.boolean().optional(), times: z.array(z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)).min(1).max(6).optional(),
  }).strict(),
  creators: z.object({ channel: z.string().trim().min(1).max(200), blocked: z.boolean() }).strict(),
  names: z.object({ names: z.record(id, z.string().trim().max(24)) }).strict(),
  comment: z.object({ version, text: z.string().trim().min(3).max(1000) }).strict(),
  'take-back': z.object({}).strict(),
  decide: z.object({ version, state: z.enum(['check', 'approved', 'unused']) }).strict(),
  /** looked: a person has seen that it is not there, after a network gave no clear answer. For each network when that try was, so that it never counts for a later one. */
  post: z.object({ version, networks: z.array(z.enum(['youtube', 'instagram', 'facebook'])).min(1).max(3), now: z.boolean().optional(), looked: z.object({ youtube: triedAt, instagram: triedAt, facebook: triedAt }).strict().optional() }).strict(),
  unpost: z.object({}).strict(),
  /** Posted by a person. Without a network: one address for the Short, as the page did it before. */
  posted: z.object({ network: z.enum(['youtube', 'instagram', 'facebook', 'tiktok']).optional(), url: z.string().trim().max(300).regex(/^(https:\/\/[\w.-]+\/.*)?$/, 'The address must start with https://') }).strict(),
} as const;

const fileOf = (f: ShortsUpload): string => ('short' in f ? `shorts/${f.short}/v${f.version}.mp4` : `faces/${f.video}/${f.person}.jpg`);

/** Pure: a file name a person recognises in their downloads. */
export function downloadName(title: string): string {
  return `${title.toLowerCase().replace(/[^a-z0-9ა-ჰ]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '') || 'short'}.mp4`;
}

async function storage(path: string, body: object, headers: Record<string, string> = {}): Promise<string> {
  if (!config.SUPABASE_URL || !config.SUPABASE_SERVICE_ROLE_KEY) throw new ExternalServiceError('File storage is not set up here');
  const base = `${config.SUPABASE_URL.replace(/\/$/, '')}/storage/v1`;
  const res = await fetch(`${base}/object/${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.SUPABASE_SERVICE_ROLE_KEY}`, 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8_000),
  }).catch(() => null);
  const json = (await res?.json().catch(() => null)) as { url?: string; signedURL?: string } | null;
  const link = json?.url ?? json?.signedURL;
  if (!res?.ok || !link) {
    if (res && [400, 404].includes(res.status)) throw new NotFoundError('This file is not there yet');
    throw new ExternalServiceError(`File storage did not answer (${res?.status ?? 'no connection'})`);
  }
  return base + link;
}

/** Without the page itself, which is big: this is read every few seconds. */
const times = async (): Promise<{ seen_at: Date | null; looked_at: Date | null }> =>
  (await sql<Array<{ seen_at: Date | null; looked_at: Date | null }>>`SELECT seen_at, looked_at FROM harness.shorts_board`)[0]!;

/** A click the maker has not taken yet, or has refused after the person was gone. */
export interface ShortsAsk { id: number; what: string; /** Title of the Short or the video it is about. */ about: string | null; text: string | null; by: string; at: Date; refused: string | null }

export const shortsService = {
  /** The page. */
  async view(now = new Date()): Promise<ShortsView & { asks: ShortsAsk[] }> {
    const [b] = await sql<[{ view: ShortsView | null; seen_at: Date | null }]>`SELECT view, seen_at FROM harness.shorts_board`;
    await sql`UPDATE harness.shorts_board SET looked_at = ${now} WHERE looked_at IS NULL OR looked_at < ${new Date(now.getTime() - 20_000)}`;
    const on = !!b.seen_at && now.getTime() - b.seen_at.getTime() < OFF_MS;
    const view = b.view ?? { maker: { auto: false, perDay: 2, searchedAt: null, searchProblem: null, youtubeClosedUntil: null, waiting: 0 }, videos: [], shorts: [] };
    const asks = await sql<Array<ShortsAsk & { target: string | null }>>`
      SELECT id::int, path[cardinality(path)] AS what, CASE WHEN cardinality(path) > 1 THEN path[cardinality(path) - 1] END AS target, left(COALESCE(body->>'text', body->>'url', body->>'channel', body->>'state'), 200) AS text, by_name AS by, created_at AS at,
             CASE WHEN state = 'refused' THEN COALESCE(message, 'The maker could not do it') END AS refused
        FROM harness.shorts_asks
       WHERE state = 'waiting' OR (state = 'refused' AND NOT told AND done_at > ${new Date(now.getTime() - 24 * 3_600_000)})
       ORDER BY id DESC LIMIT 20`;
    const titles = new Map([...view.videos, ...view.shorts].map((x) => [x.id as string | null, (x as { title?: string | null }).title]));
    return { ...view, maker: { ...view.maker, on: on && view.maker.on !== false }, asks: asks.map(({ target, ...a }) => ({ ...a, about: titles.get(target) ?? null })) };
  },

  /** Leaves it for the maker and waits a moment, so that a person sees at once what it said. waiting: it does it later.
   * gone: the person closed the page, so nothing counts as told and a refusal is shown when they are back. */
  async ask(path: string[], body: object, by: { id: string | null; name: string }, wait = WAIT_MS, gone = () => false): Promise<{ waiting: boolean }> {
    const { seen_at } = await times();
    const [row] = await sql<[{ id: string }]>`
      INSERT INTO harness.shorts_asks (path, body, by_user, by_name) VALUES (${path}, ${sql.json(body as never)}, ${by.id}, ${by.name}) RETURNING id`;
    if (!seen_at || Date.now() - seen_at.getTime() > OFF_MS) return { waiting: true };
    for (const until = Date.now() + wait; Date.now() < until; ) {
      await new Promise((r) => setTimeout(r, 700));
      if (gone()) break;
      // It is saved. A database that is busy now must not make the person ask twice.
      const [a] = await sql<Array<{ state: string; message: string | null }>>`
        UPDATE harness.shorts_asks SET told = true WHERE id = ${row.id} AND state <> 'waiting' RETURNING state, message`.catch((err: unknown) => {
        logger.warn({ err }, 'shorts: could not look what became of a click');
        return [];
      });
      if (a?.state === 'refused') throw new ConflictError(a.message || 'The maker could not do it');
      if (a?.state === 'done') return { waiting: false };
    }
    return { waiting: true };
  },

  /** The maker: what it did, the page if it changed; it gets what is still to do. Answered twice changes nothing. */
  async sync(s: ShortsSync, now = new Date()): Promise<{ asks: Array<{ id: number; path: string[]; body: object; by: string }>; every: number }> {
    if (s.view) await sql`UPDATE harness.shorts_board SET view = ${sql.json(s.view as never)}, seen_at = ${now}`;
    else await sql`UPDATE harness.shorts_board SET seen_at = ${now} WHERE seen_at IS NULL OR seen_at < ${new Date(now.getTime() - 20_000)}`;
    for (const a of s.answers) {
      await sql`UPDATE harness.shorts_asks SET state = ${a.ok ? 'done' : 'refused'}, message = ${a.message ?? null}, done_at = ${now} WHERE id = ${a.id} AND state = 'waiting'`;
    }
    const asks = await sql<Array<{ id: string; path: string[]; body: object; by: string }>>`SELECT id, path, body, by_name AS by FROM harness.shorts_asks WHERE state = 'waiting' ORDER BY id LIMIT 20`;
    const { looked_at } = await times();
    return { asks: asks.map((a) => ({ ...a, id: Number(a.id) })), every: looked_at && now.getTime() - looked_at.getTime() < OPEN_MS ? 2 : 10 };
  },

  /** The maker: where to put one finished file. The same file may be sent again. */
  async uploadLink(f: ShortsUpload): Promise<{ url: string }> {
    return { url: await storage(`upload/sign/${SHORTS_BUCKET}/${fileOf(f)}`, {}, { 'x-upsert': 'true' }) };
  },

  /** The maker: where a network can fetch a finished Short it is asked to post. Runs out after an hour. */
  async link(f: ShortsLink): Promise<{ url: string }> {
    return { url: await storage(`sign/${SHORTS_BUCKET}/${fileOf(f)}`, { expiresIn: LINK_SECONDS }) };
  },

  /** A link to watch one version, or to save it under a good name. */
  async file(short: string, n: number, download: boolean): Promise<{ url: string }> {
    const [s] = await sql<Array<{ title: string }>>`
      SELECT s->>'title' AS title FROM harness.shorts_board, jsonb_array_elements(view->'shorts') s
       WHERE s->>'id' = ${short} AND s->'versions' @> ${sql.json([{ n }])}`;
    if (!s) throw new NotFoundError('That Short does not exist');
    const url = await storage(`sign/${SHORTS_BUCKET}/${fileOf({ short, version: n })}`, { expiresIn: LINK_SECONDS });
    return { url: download ? `${url}&download=${encodeURIComponent(downloadName(s.title))}` : url };
  },

  async face(video: string, person: string): Promise<{ url: string }> {
    return { url: await storage(`sign/${SHORTS_BUCKET}/${fileOf({ video, person })}`, { expiresIn: LINK_SECONDS }) };
  },
};
