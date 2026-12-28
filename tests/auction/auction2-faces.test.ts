import fs from 'node:fs';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';

const fetchImageSafely = vi.hoisted(() => vi.fn());
vi.mock('../../src/modules/weekend-league/wl-content-net.js', () => ({ fetchImageSafely }));

import { assertOneFace, assertOneFaceAt, countFaces } from '../../src/modules/auction/v2/auction2.faces.js';

/** Apollo 11 crew, NASA, public domain: three men, next to each other. */
const crew = fs.readFileSync(new URL('../fixtures/apollo-11-crew.jpg', import.meta.url));
const blank = () => sharp({ create: { width: 300, height: 400, channels: 3, background: '#3a7' } }).png().toBuffer();
/** The man on the left alone. */
const oneMan = async () => {
  const { width, height } = await sharp(crew).metadata();
  return sharp(crew).extract({ left: 0, top: 0, width: Math.round(width! * 0.36), height: height! }).jpeg().toBuffer();
};
const answer = (body: Buffer | null, status = 200) => ({ status, headers: {}, body, overLimit: body === null, finalUrl: 'https://example.com/a.jpg' });

describe('auction 2.0 HQ: one face in a picture', () => {
  afterEach(() => fetchImageSafely.mockReset());

  it('counts the people in a picture', async () => {
    expect(await countFaces(crew)).toBe(3);
    expect(await countFaces(await oneMan())).toBe(1);
    expect(await countFaces(await blank())).toBe(0);
  });

  it('sees the small faces of a group standing far away', async () => {
    const small = await sharp(crew).resize({ width: 200 }).toBuffer();
    const far = await sharp({ create: { width: 1400, height: 1000, channels: 3, background: '#3a7' } })
      .composite([{ input: small, left: 600, top: 400 }]).jpeg({ quality: 95 }).toBuffer();
    expect(await countFaces(far)).toBe(3);
  });

  it('refuses several faces and says how many, and lets one face or none it can find through', async () => {
    await expect(assertOneFace(crew)).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('3 faces') });
    await expect(assertOneFace(await oneMan())).resolves.toBeUndefined();
    await expect(assertOneFace(await blank())).resolves.toBeUndefined();
    await expect(assertOneFace(Buffer.from('not a picture'))).rejects.toMatchObject({ statusCode: 400 });
  });

  it('looks at a picture given by its address, and refuses one it cannot open', async () => {
    fetchImageSafely.mockResolvedValueOnce(answer(crew));
    await expect(assertOneFaceAt('https://example.com/a.jpg')).rejects.toThrow('3 faces');
    fetchImageSafely.mockResolvedValueOnce(answer(await oneMan()));
    await expect(assertOneFaceAt('https://example.com/a.jpg')).resolves.toBeUndefined();
    fetchImageSafely.mockResolvedValueOnce(answer(Buffer.from('no'), 403));
    await expect(assertOneFaceAt('https://example.com/a.jpg')).rejects.toThrow('could not be opened');
    fetchImageSafely.mockResolvedValueOnce(answer(null));
    await expect(assertOneFaceAt('https://example.com/a.jpg')).rejects.toThrow('could not be opened');
    fetchImageSafely.mockRejectedValueOnce(new Error('host not allowed'));
    await expect(assertOneFaceAt('https://10.0.0.1/a.jpg')).rejects.toThrow('could not be opened');
  });
});
