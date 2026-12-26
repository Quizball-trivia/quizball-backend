import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';
import { config } from '../../src/core/config.js';
import { hostedGoalVideoUrl } from '../../src/modules/guess-the-goal/guess-the-goal.video.js';
import { copyClip, shortAddress } from '../../src/modules/harness/harness.goal-clip.js';

const FILE = Buffer.from('moon pictures');
const name = createHash('sha256').update(FILE).digest('hex');
const BASE = 'https://lfbwhxvwubzeqkztghok.supabase.co';
const open = `${BASE}/storage/v1/object/public/goal-clips`;
const long = `${open}/releases/${'a'.repeat(64)}/${name}.mp4`;
const short = `${open}/moon-goal-${name.slice(0, 12)}.mp4`;

/** A store with one bucket; `lie`: what it hands out under the short address, whatever was put there. */
function store(files: Record<string, Buffer>, lie?: Buffer) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (to: string | URL, init: RequestInit = {}) => {
    const url = String(to);
    calls.push(`${init.method ?? 'GET'} ${url}`);
    if (init.method === 'POST') {
      const at = url.replace('/object/goal-clips/', '/object/public/goal-clips/');
      if (files[at]) return new Response('{"error":"Duplicate"}', { status: 400 });
      files[at] = Buffer.from(init.body as Uint8Array);
      return new Response('{}');
    }
    const file = url === short && lie ? lie : files[url];
    return file ? new Response(new Uint8Array(file)) : new Response('not here', { status: 400 });
  });
  return { files, calls };
}

describe('the clip of a goal that goes into the game', () => {
  config.SUPABASE_URL = BASE;
  config.SUPABASE_SERVICE_ROLE_KEY = 'test';
  afterEach(() => { vi.unstubAllGlobals(); });

  it('gets an address the game plays, with its own bytes in the name', () => {
    expect(hostedGoalVideoUrl(long)).toBeNull();
    expect(shortAddress('moon-goal', long)).toBe(short);
    expect(hostedGoalVideoUrl(short)).toBe(short);
    for (const bad of [null, '', short, long.replace(BASE, 'https://moon.example'), long.replace(name, 'moon'), `${long}?x=1`, long.replace('goal-clips', 'other')]) expect(shortAddress('moon-goal', bad), String(bad)).toBeNull();
    expect(shortAddress('../moon', long)).toBeNull();
  });

  it('is copied byte for byte, once', async () => {
    const { files, calls } = store({ [long]: FILE });
    expect(await copyClip('moon-goal', long)).toBe(short);
    expect(files[short]!.equals(FILE)).toBe(true);
    // It is there already: the same answer, and nothing is replaced.
    expect(await copyClip('moon-goal', long)).toBe(short);
    expect(calls.filter((c) => c.startsWith('POST'))).toHaveLength(2);
  });

  it('is not taken when a byte is another, on the way in or on the way out', async () => {
    store({ [long]: Buffer.from('other pictures') });
    await expect(copyClip('moon-goal', long)).rejects.toThrow('is not the file its address names');
    store({ [long]: FILE }, Buffer.from('half of it'));
    await expect(copyClip('moon-goal', long)).rejects.toThrow('The copy of the clip is not the same');
    store({ [long]: FILE, [short]: Buffer.from('somebody else’s') });
    await expect(copyClip('moon-goal', long)).rejects.toThrow('The copy of the clip is not the same');
    store({});
    await expect(copyClip('moon-goal', long)).rejects.toThrow('The clip could not be read');
  });

  it('is not copied into another project’s store', async () => {
    const { calls } = store({ [long]: FILE });
    config.SUPABASE_URL = 'https://nsdfiprfmhdqhbfxfwpv.supabase.co';
    try { await expect(copyClip('moon-goal', long)).rejects.toThrow('lies in another store'); } finally { config.SUPABASE_URL = BASE; }
    expect(calls).toEqual([]);
  });
});
