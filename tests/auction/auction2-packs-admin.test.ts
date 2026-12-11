import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import {
  AUCTION2_PHOTO_SIZE, createAuction2PackPlayerSchema, frameAuction2CardPhoto, uploadAuction2PlayerPhotoSchema,
} from '../../src/modules/auction/v2/auction2-packs-admin.js';

describe('auction 2.0 HQ: a new footballer and his picture', () => {
  it('accepts a footballer with a name and a line, and fills in what was left out', () => {
    const parsed = createAuction2PackPlayerSchema.parse({ name: '  New Player ', position_group: 'MID' });
    expect(parsed).toEqual({
      name: 'New Player', position_group: 'MID', nationality: null, current_club: null, date_of_birth: null, retired: false, allow_same_name: false,
    });
    expect(createAuction2PackPlayerSchema.parse({ name: 'Old Great', position_group: 'FWD', retired: true, date_of_birth: '1950-03-01' }).retired).toBe(true);
  });

  it('refuses a footballer without a line, with a one-letter name or with a date that is not one', () => {
    expect(createAuction2PackPlayerSchema.safeParse({ name: 'New Player' }).success).toBe(false);
    expect(createAuction2PackPlayerSchema.safeParse({ name: 'X', position_group: 'GK' }).success).toBe(false);
    expect(createAuction2PackPlayerSchema.safeParse({ name: 'New Player', position_group: 'ST' }).success).toBe(false);
    expect(createAuction2PackPlayerSchema.safeParse({ name: 'New Player', position_group: 'GK', date_of_birth: '12/05/1990' }).success).toBe(false);
    // A day the calendar does not have would be stored as another day.
    expect(createAuction2PackPlayerSchema.safeParse({ name: 'New Player', position_group: 'GK', date_of_birth: '1990-02-31' }).success).toBe(false);
    expect(createAuction2PackPlayerSchema.safeParse({ name: 'New Player', position_group: 'GK', date_of_birth: '2025-02-29' }).success).toBe(false);
    expect(createAuction2PackPlayerSchema.safeParse({ name: 'New Player', position_group: 'GK', date_of_birth: '2024-02-29' }).success).toBe(true);
  });

  it('takes a picture only as base64 of a size the server accepts', () => {
    expect(uploadAuction2PlayerPhotoSchema.safeParse({ image_base64: 'A'.repeat(200) }).success).toBe(true);
    expect(uploadAuction2PlayerPhotoSchema.safeParse({ image_base64: 'data:image/png;base64,' + 'A'.repeat(200) }).success).toBe(false);
    expect(uploadAuction2PlayerPhotoSchema.safeParse({ image_base64: 'A'.repeat(950_001) }).success).toBe(false);
  });

  it('frames every picture as the same square, cut from the top where the face is', async () => {
    // A tall picture: red on top, blue below. The card keeps the top.
    const top = await sharp({ create: { width: 600, height: 600, channels: 3, background: { r: 220, g: 20, b: 20 } } }).png().toBuffer();
    const tall = await sharp({ create: { width: 600, height: 1500, channels: 3, background: { r: 20, g: 20, b: 220 } } })
      .composite([{ input: top, top: 0, left: 0 }]).jpeg().toBuffer();
    const framed = await frameAuction2CardPhoto(tall);
    const meta = await sharp(framed).metadata();
    expect([meta.format, meta.width, meta.height]).toEqual(['webp', AUCTION2_PHOTO_SIZE, AUCTION2_PHOTO_SIZE]);
    const { data } = await sharp(framed).extract({ left: 250, top: 250, width: 1, height: 1 }).raw().toBuffer({ resolveWithObject: true });
    expect(data[0]).toBeGreaterThan(150);
    expect(data[2]).toBeLessThan(90);
    await expect(frameAuction2CardPhoto(Buffer.from('not a picture'))).rejects.toThrow();
  });
});
