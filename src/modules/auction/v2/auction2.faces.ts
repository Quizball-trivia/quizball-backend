import sharp from 'sharp';
import type { InferenceSession } from 'onnxruntime-web/wasm';
import { BadRequestError, ExternalServiceError } from '../../../core/errors.js';
import { logger } from '../../../core/logger.js';
import { fetchImageSafely } from '../../weekend-league/wl-content-net.js';

/**
 * A card must never show the wrong man. A picture with several people in it is how that happens (Finidi George was
 * once shown with a team-mate's face, cut from a team photo), so HQ takes no picture that shows more than one face.
 * It counts faces only: whether the one face is his is still the editor's to know.
 */

/** The model looks at a square of this many pixels. */
const INPUT = 640;
const STRIDES = [8, 16, 32] as const;
const MIN_SCORE = 0.6;
/** A face this much smaller (by area) than the biggest one is somebody in the stands, not a second person in the picture. */
const SECOND_FACE_SHARE = 0.12;
/** Height in pixels, in the picture as the model reads it whole. A second face may be a third of it, near the smallest the model can see. */
const TINY_FACE = 48;
const MAX_PIXELS = 40_000_000;
const MAX_BYTES = 20 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 15_000;

interface Face { x: number; y: number; w: number; h: number; score: number }
interface Pixels { data: Buffer; width: number; height: number }
interface Detector { session: InferenceSession; Tensor: typeof import('onnxruntime-web/wasm').Tensor }

let detector: Promise<Detector> | null = null;
/** Loaded when the first picture is checked: the game servers never need it. */
function loadDetector(): Promise<Detector> {
  detector ??= (async () => {
    const [ort, { YUNET_ONNX_BASE64 }] = await Promise.all([import('onnxruntime-web/wasm'), import('./auction2.face-model.js')]);
    ort.env.wasm.numThreads = 1;
    const session = await ort.InferenceSession.create(Buffer.from(YUNET_ONNX_BASE64, 'base64'), { executionProviders: ['wasm'] });
    return { session, Tensor: ort.Tensor };
  })();
  // A failed load is tried again with the next picture.
  detector.catch(() => { detector = null; });
  return detector;
}

const intersection = (a: Face, b: Face): number =>
  Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));

/** One face is found many times over: only the surest of the boxes that lie on each other is kept. */
function distinct(faces: Face[]): Face[] {
  const kept: Face[] = [];
  for (const face of [...faces].sort((a, b) => b.score - a.score)) {
    const same = kept.some((other) => {
      const shared = intersection(face, other);
      // Boxes of one face seen whole and cut by the edge of a tile share little of their union, but nearly all of the smaller.
      return shared > 0.3 * (face.w * face.h + other.w * other.h - shared) || shared > 0.6 * Math.min(face.w * face.h, other.w * other.h);
    });
    if (!same) kept.push(face);
  }
  return kept;
}

/** How many of the faces count as people in the picture, next to its biggest face. */
function people(faces: readonly Face[]): number {
  const biggest = Math.max(0, ...faces.map((face) => face.w * face.h));
  return faces.filter((face) => face.w * face.h > SECOND_FACE_SHARE * biggest).length;
}

/** Runs the model on one square of the picture, given at the model's size or smaller (the rest stays black). */
async function facesInSquare({ session, Tensor }: Detector, picture: Pixels, left: number, top: number): Promise<Face[]> {
  const plane = INPUT * INPUT;
  const input = new Float32Array(3 * plane);
  const width = Math.min(INPUT, picture.width - left);
  const height = Math.min(INPUT, picture.height - top);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const from = ((y + top) * picture.width + x + left) * 3;
      const to = y * INPUT + x;
      // The model reads blue, green, red.
      input[to] = picture.data[from + 2]!;
      input[plane + to] = picture.data[from + 1]!;
      input[2 * plane + to] = picture.data[from]!;
    }
  }
  const out = await session.run({ input: new Tensor('float32', input, [1, 3, INPUT, INPUT]) });
  const faces: Face[] = [];
  for (const stride of STRIDES) {
    const cls = out[`cls_${stride}`]!.data as Float32Array;
    const obj = out[`obj_${stride}`]!.data as Float32Array;
    const box = out[`bbox_${stride}`]!.data as Float32Array;
    const columns = INPUT / stride;
    for (let i = 0; i < cls.length; i += 1) {
      const score = Math.sqrt(Math.min(1, Math.max(0, cls[i]!)) * Math.min(1, Math.max(0, obj[i]!)));
      if (score < MIN_SCORE) continue;
      const w = Math.exp(box[i * 4 + 2]!) * stride;
      const h = Math.exp(box[i * 4 + 3]!) * stride;
      const x = ((i % columns) + box[i * 4]!) * stride - w / 2;
      const y = (Math.floor(i / columns) + box[i * 4 + 1]!) * stride - h / 2;
      faces.push({ x: x + left, y: y + top, w, h, score });
    }
  }
  return faces;
}

async function pixelsAt(source: Buffer, side: number): Promise<Pixels> {
  const { data, info } = await sharp(source, { limitInputPixels: MAX_PIXELS })
    .rotate()
    .flatten({ background: '#ffffff' })
    .resize(side, side, { fit: 'inside' })
    .toColourspace('srgb')
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

/** Starts of the overlapping squares that cover a side. */
const tileStarts = (length: number): number[] => (length <= INPUT ? [0] : [0, Math.round((length - INPUT) / 2), length - INPUT]);

/** Lets the server answer everybody else between two runs of the model: each run holds the only thread for some 20 ms. */
const breathe = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });

/**
 * How many people a picture shows: 0 when no face is found. Read whole first. Only when even the biggest face is
 * tiny (a team photo, a player far away) is it read again enlarged, in overlapping squares: enlarging a close-up
 * makes the model take an ear or a chin for another face.
 */
export async function countFaces(source: Buffer): Promise<number> {
  const model = await loadDetector();
  const faces = distinct(await facesInSquare(model, await pixelsAt(source, INPUT), 0, 0));
  if (!faces.some((face) => face.h >= TINY_FACE)) {
    const near = await pixelsAt(source, INPUT * 2);
    const found: Face[] = [];
    for (const top of tileStarts(near.height)) {
      for (const left of tileStarts(near.width)) {
        await breathe();
        found.push(...await facesInSquare(model, near, left, top));
      }
    }
    // The higher count stands: a person seen in either reading is a person in the picture.
    return Math.max(people(faces), people(distinct(found)));
  }
  return people(faces);
}

/** Refuses a picture that shows more than one person, and one that cannot be checked. */
export async function assertOneFace(source: Buffer): Promise<void> {
  try {
    await sharp(source, { limitInputPixels: MAX_PIXELS }).stats();
  } catch {
    throw new BadRequestError('This file is not a picture that can be read');
  }
  let faces: number;
  try {
    faces = await countFaces(source);
  } catch (error) {
    logger.error({ err: error }, 'Auction picture: the face check failed');
    throw new ExternalServiceError('The picture could not be checked for faces. Try again in a minute');
  }
  if (faces > 1) {
    throw new BadRequestError(`This picture shows ${faces} faces, so the card could show the wrong person. Use a picture of him alone`, { faces });
  }
}

/** The same for a picture given by its address: it is fetched and looked at before the address is saved. */
export async function assertOneFaceAt(url: string): Promise<void> {
  let picture: Buffer | null = null;
  try {
    const response = await fetchImageSafely(url, MAX_BYTES, FETCH_TIMEOUT_MS);
    if (response.status >= 200 && response.status < 300) picture = response.body;
  } catch (error) {
    logger.info({ err: error }, 'Auction picture: the address could not be opened');
  }
  if (!picture) throw new BadRequestError('The picture at this address could not be opened, so it cannot be checked. Try another address');
  await assertOneFace(picture);
}
