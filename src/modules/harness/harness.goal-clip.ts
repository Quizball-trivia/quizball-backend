import { createHash } from 'node:crypto';
import { config } from '../../core/config.js';
import { ExternalServiceError } from '../../core/errors.js';
import { hostedGoalVideoUrl } from '../guess-the-goal/guess-the-goal.video.js';

// Before anybody looks at the clip of a goal, it is copied to goal-clips/<slug>-<sha256 of the file>.mp4, where the game
// plays it. Nobody writes a second file under such a name, so the one who draws, everybody who checks, the person who
// says yes and the players all have the same pictures.

const FIXED = /\/goal-clips\/[a-z0-9_-]+-([0-9a-f]{64})\.mp4$/;
/** Where new clips are put first; the game does not play these. */
const RELEASED = /\/goal-clips\/releases\/[0-9a-f]{64}\/([0-9a-f]{64})\.mp4$/;
const MOST_BYTES = 80 * 1024 * 1024;
const sha = (file: Buffer) => createHash('sha256').update(file).digest('hex');

/** Pure: the sha256 in the name of the clip every goal on its way has; null for any other address. */
export const clipSha = (clip: string | null): string | null => (hostedGoalVideoUrl(clip) ? FIXED.exec(clip!)?.[1] ?? null : null);
/** Pure: the sha256 of the file this address was given to, also where new clips are put first. */
export const bytesNamed = (clip: string | null): string | null => clipSha(clip) ?? RELEASED.exec(clip ?? '')?.[1] ?? null;

async function fileAt(url: string): Promise<Buffer> {
  const unread = (why: unknown) => new ExternalServiceError(`The clip could not be read (${String(why)}). Nothing was changed; try again.`);
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000), redirect: 'error' }).catch(() => null);
  if (!res?.ok || !res.body) throw unread(res?.status ?? 'no connection');
  const parts: Uint8Array[] = [];
  let size = 0;
  // The length a store names may be missing or wrong, so it is counted. Leaving the loop closes the connection.
  for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
    size += part.length;
    if (size > MOST_BYTES) throw unread('larger than any clip of ours');
    parts.push(part);
  }
  if (!size) throw unread('an empty file');
  return Buffer.concat(parts);
}

/** Whether the file that everybody saw is there for the players; an error says why not. */
export async function clipStands(clip: string): Promise<true> {
  if (sha(await fileAt(clip)) !== clipSha(clip)) throw new ExternalServiceError('Another file lies at the address of the clip than the one that was looked at. It has to be drawn again.');
  return true;
}

/** The clip under a name of its own, byte for byte. Asked twice, it finds the first copy: a file that is there is never replaced. */
export async function fixedClip(slug: string, clip: string): Promise<string> {
  if (clipSha(clip)) return clip;
  const key = config.SUPABASE_SERVICE_ROLE_KEY;
  if (!config.SUPABASE_URL || !key) throw new ExternalServiceError('The clip cannot be copied: file storage is not set up for it here.');
  if (!RELEASED.test(clip) && !hostedGoalVideoUrl(clip)) throw new ExternalServiceError('The clip does not lie where our clips are.');
  if (new URL(clip).origin !== new URL(config.SUPABASE_URL).origin) throw new ExternalServiceError('The clip lies in another store than this server writes to.');
  const file = await fileAt(clip);
  const name = sha(file);
  if ((bytesNamed(clip) ?? name) !== name) throw new ExternalServiceError('The clip is not the file its address names.');
  const to = `${new URL(clip).origin}/storage/v1/object/public/goal-clips/${slug}-${name}.mp4`;
  if (!clipSha(to)) throw new ExternalServiceError('The clip cannot get a name of its own.');
  // It says no when the file is there already; what counts is what players get.
  const put = await fetch(to.replace('/object/public/', '/object/'), {
    method: 'POST', body: new Uint8Array(file), signal: AbortSignal.timeout(60_000), redirect: 'error',
    headers: { authorization: `Bearer ${key}`, apikey: key, 'content-type': 'video/mp4', 'x-upsert': 'false', 'cache-control': 'max-age=31536000' },
  }).catch(() => null);
  await put?.body?.cancel();
  if (!(await fileAt(to)).equals(file)) throw new ExternalServiceError('The copy of the clip is not the same as the clip. Nothing was changed.');
  return to;
}
