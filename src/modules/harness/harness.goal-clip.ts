import { createHash } from 'node:crypto';
import { config } from '../../core/config.js';
import { ExternalServiceError } from '../../core/errors.js';
import { hostedGoalVideoUrl } from '../guess-the-goal/guess-the-goal.video.js';

// New clips are stored as goal-clips/releases/<release>/<sha256 of the file>.mp4, and the game plays only
// goal-clips/<name>.mp4. So a clip is copied there, byte for byte, before its goal goes into the game.

const RELEASED = /\/goal-clips\/releases\/[0-9a-f]{64}\/([0-9a-f]{64})\.mp4$/;
const MOST_BYTES = 80 * 1024 * 1024;
const sha = (file: Buffer) => createHash('sha256').update(file).digest('hex');

/** Pure: where the copy of a released clip lies for the game; null when it is none of ours. Its bytes are in the name, so it is never another file. */
export function shortAddress(slug: string, clip: string | null): string | null {
  const name = RELEASED.exec(clip ?? '')?.[1];
  return name ? hostedGoalVideoUrl(clip!.replace(RELEASED, () => `/goal-clips/${slug}-${name.slice(0, 12)}.mp4`)) : null;
}

/** Pure: the sha256 that stands in the address of a released clip. */
export const bytesNamed = (clip: string | null): string | null => RELEASED.exec(clip ?? '')?.[1] ?? null;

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

/** Where the game plays the clip of a goal that goes in, after its bytes were read there once more. `file`: the sha256 those had who judged it, when it is known. */
export async function playableClip(slug: string, clip: string, file: string | null): Promise<string> {
  if (shortAddress(slug, clip)) return copyClip(slug, clip);
  if (!hostedGoalVideoUrl(clip)) throw new ExternalServiceError('The clip does not lie where the game plays clips.');
  const now = sha(await fileAt(clip));
  if (file && now !== file) throw new ExternalServiceError('Another file lies at the address of the clip than the one that was looked at. It has to be drawn again.');
  return clip;
}

/** The clip under the address the game plays. Copying it twice does no harm: a file that is there is never replaced. */
export async function copyClip(slug: string, clip: string): Promise<string> {
  const to = shortAddress(slug, clip);
  const key = config.SUPABASE_SERVICE_ROLE_KEY;
  if (!to || !config.SUPABASE_URL || !key) throw new ExternalServiceError('The clip cannot be copied to where the game plays it: file storage is not set up for it here.');
  if (new URL(to).origin !== new URL(config.SUPABASE_URL).origin) throw new ExternalServiceError('The clip lies in another store than this server writes to.');
  const file = await fileAt(clip);
  if (!clip.endsWith(`/${sha(file)}.mp4`)) throw new ExternalServiceError('The clip is not the file its address names.');
  // It says no when the file is there already; what counts is what players get.
  const put = await fetch(to.replace('/object/public/', '/object/'), {
    method: 'POST', body: new Uint8Array(file), signal: AbortSignal.timeout(60_000), redirect: 'error',
    headers: { authorization: `Bearer ${key}`, apikey: key, 'content-type': 'video/mp4', 'x-upsert': 'false', 'cache-control': 'max-age=31536000' },
  }).catch(() => null);
  await put?.body?.cancel();
  if (!(await fileAt(to)).equals(file)) throw new ExternalServiceError('The copy of the clip is not the same as the clip. Nothing was changed.');
  return to;
}
