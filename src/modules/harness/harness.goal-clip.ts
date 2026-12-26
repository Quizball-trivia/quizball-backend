import { createHash } from 'node:crypto';
import { config } from '../../core/config.js';
import { ConflictError, ExternalServiceError } from '../../core/errors.js';
import { HOSTED_CLIP_ORIGINS, hostedGoalVideoUrl } from '../guess-the-goal/guess-the-goal.video.js';

// Before anybody looks at the clip of a goal, it is copied to goal-clips/<slug>-<sha256 of the file>.mp4, where the game
// plays it. Nobody writes a second file under such a name, so the one who draws, everybody who checks, the person who
// says yes and the players all have the same pictures.

const FIXED = /^\/storage\/v1\/object\/public\/goal-clips\/[a-z0-9_-]+-([0-9a-f]{64})\.mp4$/;
/** Where new clips are put first; the game does not play these. */
const RELEASED = /^\/storage\/v1\/object\/public\/goal-clips\/releases\/[0-9a-f]{64}\/([0-9a-f]{64})\.mp4$/;
const MOST_BYTES = 80 * 1024 * 1024;
const sha = (file: Buffer) => createHash('sha256').update(file).digest('hex');

/** Pure: the path of a file in our store. The store reads only the path, so an address with anything else in it proves nothing by its name. */
function pathIn(clip: string | null): string {
  try {
    const url = new URL(clip ?? '');
    return HOSTED_CLIP_ORIGINS.has(url.origin) && `${url.origin}${url.pathname}` === clip ? url.pathname : '';
  } catch {
    return '';
  }
}
/** Pure: the sha256 in the name of the clip every goal on its way has; null for any other address. */
export const clipSha = (clip: string | null): string | null => FIXED.exec(pathIn(clip))?.[1] ?? null;
/** Pure: the sha256 of the file this address was given to, also where new clips are put first. */
export const bytesNamed = (clip: string | null): string | null => clipSha(clip) ?? RELEASED.exec(pathIn(clip))?.[1] ?? null;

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

/** Whether the file that everybody saw is there for the players; an error says why not. `from`: the address it was copied from, where somebody may have put another file since. */
export async function clipStands(clip: string, from: string | null = null): Promise<true> {
  if (sha(await fileAt(clip)) !== clipSha(clip)) throw new ExternalServiceError('Another file lies at the address of the clip than the one that was looked at. It has to be drawn again.');
  if (from && !bytesNamed(from) && sha(await fileAt(from)) !== clipSha(clip)) throw new ConflictError('Somebody put another video at the address of this goal since it was drawn. Send it back to be drawn again: it is then drawn from the new one.');
  return true;
}

/** The clip under a name of its own, byte for byte. Asked twice, it finds the first copy: a file that is there is never replaced. */
export async function fixedClip(slug: string, clip: string): Promise<string> {
  if (clipSha(clip)) return clip;
  const key = config.SUPABASE_SERVICE_ROLE_KEY;
  if (!config.SUPABASE_URL || !key) throw new ExternalServiceError('The clip cannot be copied: file storage is not set up for it here.');
  if (!bytesNamed(clip) && !hostedGoalVideoUrl(clip)) throw new ExternalServiceError('The clip does not lie where our clips are.');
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
