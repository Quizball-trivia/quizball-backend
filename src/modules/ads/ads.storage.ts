/**
 * Creative images: a finished board or a logo an advertiser uploads. Re-encoded with sharp (nothing the uploader sent
 * is stored as-is) and put in the public `imgs` bucket under `ads/<advertiser>/…`, the same REST upload with the
 * service key the campaign-quiz artwork uses. Only the object path is stored in the database.
 */
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { config } from '../../core/config.js';
import { BadRequestError, ExternalServiceError, InternalError } from '../../core/errors.js';
import { logger } from '../../core/logger.js';

const BUCKET = 'imgs';
const PREFIX = 'ads';
export const MAX_CREATIVE_BYTES = 2 * 1024 * 1024;
const CACHE_CONTROL = 'public, max-age=31536000, immutable';
const MIME = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp']);
/** A board is 1392 × 240; twice that is plenty for any placement. */
const MAX_SIDE = 2784;
const MAX_INPUT_PIXELS = 16_000_000;
const DECODED_FORMATS: ReadonlySet<string> = new Set(['png', 'jpeg', 'webp']);

export function parseCreativeDataUrl(dataUrl: string): Buffer {
  const match = /^data:([^;,]+);base64,([A-Za-z0-9+/=\s]*)$/.exec(dataUrl);
  if (!match || !MIME.has(match[1].toLowerCase())) throw new BadRequestError('The image must be a PNG, JPEG or WebP file');
  const buffer = Buffer.from(match[2], 'base64');
  if (buffer.length === 0) throw new BadRequestError('The image file is empty');
  if (buffer.length > MAX_CREATIVE_BYTES) throw new BadRequestError('The image must be 2 MB or smaller');
  return buffer;
}

/** Decode and re-encode: strips metadata and anything that is not a picture. Transparency is kept (logos). */
export async function reencodeCreative(input: Buffer): Promise<{ data: Buffer; width: number; height: number }> {
  try {
    // The declared type is only a claim: what the bytes decode as decides. 16 megapixels is four times a board at
    // double size, and keeps a crafted huge image from tying up a core.
    const source = sharp(input, { failOn: 'error', limitInputPixels: MAX_INPUT_PIXELS });
    const { format } = await source.metadata();
    if (!format || !DECODED_FORMATS.has(format)) throw new Error('unsupported format');
    const { data, info } = await source
      .rotate()
      .resize(MAX_SIDE, MAX_SIDE, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 88, effort: 4 })
      .toBuffer({ resolveWithObject: true });
    return { data, width: info.width, height: info.height };
  } catch {
    throw new BadRequestError('The image could not be read. Export it again as PNG or JPEG.');
  }
}

export function creativeImageUrl(path: string | null): string | null {
  if (!path || !config.SUPABASE_URL) return null;
  return `${config.SUPABASE_URL.trim().replace(/\/+$/, '')}/storage/v1/object/public/${BUCKET}/${path}`;
}

/** Store an uploaded creative image; returns the object path. */
export async function uploadCreativeImage(advertiserId: string, dataUrl: string): Promise<string> {
  const { data } = await reencodeCreative(parseCreativeDataUrl(dataUrl));
  if (!config.SUPABASE_URL || !config.SUPABASE_SERVICE_ROLE_KEY) throw new InternalError('Image storage is not configured');
  const hash = createHash('sha256').update(data).digest('hex').slice(0, 24);
  const path = `${PREFIX}/${advertiserId}/${hash}.webp`;
  const base = config.SUPABASE_URL.trim().replace(/\/+$/, '');
  const response = await fetch(`${base}/storage/v1/object/${BUCKET}/${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.SUPABASE_SERVICE_ROLE_KEY}`,
      apikey: config.SUPABASE_SERVICE_ROLE_KEY,
      'Content-Type': 'image/webp',
      'cache-control': CACHE_CONTROL,
      'x-upsert': 'false',
    },
    body: new Uint8Array(data),
    signal: AbortSignal.timeout(30_000),
  }).catch((error) => {
    logger.error({ err: error, path }, 'Ads creative upload failed');
    throw new ExternalServiceError('The image could not be saved. Try again.');
  });
  // 409: the same bytes are already there (the path is their hash).
  if (!response.ok && response.status !== 409) {
    const detail = await response.text().catch(() => '');
    // Supabase answers a duplicate with 400 + "Duplicate" on some versions.
    if (!/duplicate|already exists/i.test(detail)) {
      logger.error({ status: response.status, detail: detail.slice(0, 300), path }, 'Ads creative storage rejected the upload');
      throw new ExternalServiceError('The image could not be saved. Try again.');
    }
  }
  return path;
}
