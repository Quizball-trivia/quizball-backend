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

async function fileAt(url: string): Promise<Buffer> {
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000), redirect: 'error' }).catch(() => null);
  if (!res?.ok || Number(res.headers.get('content-length')) > MOST_BYTES) throw new ExternalServiceError(`The clip could not be read (${res?.status ?? 'no connection'}). Nothing was changed; try again.`);
  return Buffer.from(await res.arrayBuffer());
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
