import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';
import { config } from '../../src/core/config.js';
import { hostedGoalVideoUrl } from '../../src/modules/guess-the-goal/guess-the-goal.video.js';
import { copyClip, playableClip, shortAddress } from '../../src/modules/harness/harness.goal-clip.js';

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

  it('is read again when it lies where the game plays it already, and must be the file that was judged (review 7, finding 3)', async () => {
    const hosted = `${open}/moon.mp4`;
    const { files, calls } = store({ [hosted]: FILE });
    expect(await playableClip('moon-goal', hosted, name)).toBe(hosted);
    expect(await playableClip('moon-goal', hosted, null)).toBe(hosted);
    expect(calls.filter((c) => c.startsWith('POST'))).toEqual([]);
    files[hosted] = Buffer.from('other pictures');
    await expect(playableClip('moon-goal', hosted, name)).rejects.toThrow('Another file lies at the address');
    delete files[hosted];
    for (const file of [name, null]) await expect(playableClip('moon-goal', hosted, file)).rejects.toThrow('The clip could not be read');
    await expect(playableClip('moon-goal', 'https://moon.example/a.mp4', null)).rejects.toThrow('does not lie where the game plays clips');
    store({ [long]: FILE });
    expect(await playableClip('moon-goal', long, name)).toBe(short);
  });

  it('stops reading a file that is too large, whatever length the store names, and takes no empty one (review 7, finding 14)', async () => {
    const hosted = `${open}/moon.mp4`;
    const part = new Uint8Array(8 * 1024 * 1024);
    let sent = 0; let closed = false;
    vi.stubGlobal('fetch', async () => new Response(new ReadableStream({ pull(c) { sent += 1; if (sent > 40) c.close(); else c.enqueue(part); }, cancel() { closed = true; } }), { headers: { 'content-length': '9' } }));
    await expect(playableClip('moon-goal', hosted, null)).rejects.toThrow('larger than any clip');
    expect(sent).toBeLessThan(14);
    expect(closed).toBe(true);
    store({ [hosted]: Buffer.alloc(0) });
    await expect(playableClip('moon-goal', hosted, null)).rejects.toThrow('an empty file');
  });

  it('is not copied into another project’s store', async () => {
    const { calls } = store({ [long]: FILE });
    config.SUPABASE_URL = 'https://nsdfiprfmhdqhbfxfwpv.supabase.co';
    try { await expect(copyClip('moon-goal', long)).rejects.toThrow('lies in another store'); } finally { config.SUPABASE_URL = BASE; }
    expect(calls).toEqual([]);
  });
});
