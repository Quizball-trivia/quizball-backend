import type { Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const sql = Object.assign(vi.fn(), { begin: vi.fn() });
  return { sql, assertOneFace: vi.fn(), assertOneFaceAt: vi.fn() };
});
vi.mock('../../src/db/index.js', () => ({ sql: mocks.sql }));
vi.mock('../../src/modules/auction/v2/auction2.faces.js', () => ({ assertOneFace: mocks.assertOneFace, assertOneFaceAt: mocks.assertOneFaceAt }));

import { auction2ManagersAdminController } from '../../src/modules/auction/v2/auction2-managers-admin.js';
import { auction2PacksAdminController } from '../../src/modules/auction/v2/auction2-packs-admin.js';

const OLD = 'https://example.com/old.jpg';
const NEW = 'https://example.com/team.jpg';
const id = '11111111-1111-4111-8111-111111111111';
const request = (body: unknown) => ({ validated: { params: { id }, body } }) as unknown as Request;
const res = {} as Response;
const photo = (image_url: string) => ({ photo: { image_url, source_url: OLD, author: null, licence: 'CC0', licence_url: null } });

/** Every way a picture gets onto a card in HQ goes through the face check before anything is written. */
describe('auction 2.0 HQ: no picture is saved unchecked', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.sql.mockResolvedValue([{ id, photo_url: OLD, image_url: OLD }]);
    mocks.sql.begin.mockRejectedValue(new Error('reached the write'));
    mocks.assertOneFace.mockRejectedValue(new Error('several faces'));
    mocks.assertOneFaceAt.mockRejectedValue(new Error('several faces'));
  });

  it.each([
    ['a footballer', () => auction2PacksAdminController.updatePlayer(request(photo(NEW)), res)],
    ['a manager', () => auction2ManagersAdminController.update(request({ image_url: NEW }), res)],
    ['a new manager', () => auction2ManagersAdminController.create(request({ name: 'New One', style: 'x', image_url: NEW, pack_ids: [] }), res)],
  ])('refuses the address of a team photo for %s', async (_who, save) => {
    await expect(save()).rejects.toThrow('several faces');
    expect(mocks.assertOneFaceAt).toHaveBeenCalledWith(NEW);
    expect(mocks.sql.begin).not.toHaveBeenCalled();
  });

  it('refuses an uploaded team photo', async () => {
    await expect(auction2PacksAdminController.uploadPlayerPhoto(request({ image_base64: Buffer.from('team').toString('base64') }), res)).rejects.toThrow('several faces');
    expect(mocks.assertOneFace).toHaveBeenCalledWith(Buffer.from('team'));
  });

  it.each([
    ['the picture he already has', () => auction2PacksAdminController.updatePlayer(request(photo(OLD)), res)],
    ['a picture taken away', () => auction2PacksAdminController.updatePlayer(request({ photo: null }), res)],
    ['the picture the manager already has', () => auction2ManagersAdminController.update(request({ image_url: OLD }), res)],
  ])('does not check %s', async (_what, save) => {
    await expect(save()).rejects.toThrow('reached the write');
    expect(mocks.assertOneFaceAt).not.toHaveBeenCalled();
  });
});
