import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';
import { config } from '../../src/core/config.js';
import { hostedGoalVideoUrl } from '../../src/modules/guess-the-goal/guess-the-goal.video.js';
import { bytesNamed, clipSha, clipStands, fixedClip } from '../../src/modules/harness/harness.goal-clip.js';

const FILE = Buffer.from('moon pictures');
const name = createHash('sha256').update(FILE).digest('hex');
const BASE = 'https://lfbwhxvwubzeqkztghok.supabase.co';
const open = `${BASE}/storage/v1/object/public/goal-clips`;
const long = `${open}/releases/${'a'.repeat(64)}/${name}.mp4`;
const loose = `${open}/moon.mp4`;
const fixed = `${open}/moon-goal-${name}.mp4`;

/** A store with one bucket; `lie`: what it hands out under the clip’s own name, whatever was put there. */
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
    const file = url === fixed && lie ? lie : files[url];
    return file ? new Response(new Uint8Array(file)) : new Response('not here', { status: 400 });
  });
  return { files, calls };
}

describe('the clip of a goal that goes into the game', () => {
  config.SUPABASE_URL = BASE;
  config.SUPABASE_SERVICE_ROLE_KEY = 'test';
  afterEach(() => { vi.unstubAllGlobals(); });

  it('gets an address the game plays, with all its bytes in the name', async () => {
    const { files, calls } = store({ [long]: FILE, [loose]: FILE });
    for (const from of [long, loose]) expect(await fixedClip('moon-goal', from)).toBe(fixed);
    expect(hostedGoalVideoUrl(fixed)).toBe(fixed);
    expect(files[fixed]!.equals(FILE)).toBe(true);
    // The second time it was there already; one that has its name is not touched at all.
    expect(calls.filter((c) => c.startsWith('POST'))).toHaveLength(2);
    expect(await fixedClip('moon-goal', fixed)).toBe(fixed);
    expect(calls).toHaveLength(6);
  });

  it('is known by its name only where the game plays it', () => {
    expect(clipSha(fixed)).toBe(name);
    for (const bad of [null, '', loose, long, `${open}/moon-goal-${name.slice(0, 12)}.mp4`, fixed.replace(BASE, 'https://moon.example'), `${fixed}?x=1`, `${fixed}#t`, `${open}/mutable.mp4?x=/goal-clips/moon-goal-${name}.mp4`, `${open}/x/../moon-goal-${name}.mp4`, fixed.replace('goal-clips', 'other'), `${open}/${name}.mp4`]) expect(clipSha(bad), String(bad)).toBeNull();
    expect([bytesNamed(long), bytesNamed(fixed), bytesNamed(loose), bytesNamed(`${loose}?x=/goal-clips/releases/${'a'.repeat(64)}/${name}.mp4`), bytesNamed(long.replace(BASE, 'https://moon.example'))]).toEqual([name, name, null, null, null]);
  });

  it('is not taken when a byte is another, on the way in or on the way out', async () => {
    const copy = () => fixedClip('moon-goal', long);
    store({ [long]: Buffer.from('other pictures') });
    await expect(copy()).rejects.toThrow('is not the file its address names');
    store({ [long]: FILE }, Buffer.from('half of it'));
    await expect(copy()).rejects.toThrow('The copy of the clip is not the same');
    store({ [long]: FILE, [fixed]: Buffer.from('somebody else’s') });
    await expect(copy()).rejects.toThrow('The copy of the clip is not the same');
    store({});
    await expect(copy()).rejects.toThrow('The clip could not be read');
    for (const bad of ['https://moon.example/a.mp4', `${BASE}/storage/v1/object/public/other/a.mp4`]) await expect(fixedClip('moon-goal', bad)).rejects.toThrow('does not lie where our clips are');
    store({ [loose]: FILE });
    await expect(fixedClip('../moon', loose)).rejects.toThrow('cannot get a name of its own');
  });

  it('is read again before the goal goes in, and must be the file of its name (review 8, B6)', async () => {
    const { files, calls } = store({ [fixed]: FILE, [loose]: FILE });
    expect(await clipStands(fixed)).toBe(true);
    files[fixed] = Buffer.from('other pictures');
    await expect(clipStands(fixed)).rejects.toThrow('Another file lies at the address');
    delete files[fixed];
    await expect(clipStands(fixed)).rejects.toThrow('The clip could not be read');
    // Somebody put another video where it was copied from; one that names its bytes needs no second look (fourth review, A2).
    files[fixed] = FILE;
    expect(await clipStands(fixed, loose)).toBe(true);
    files[loose] = Buffer.from('other pictures');
    await expect(clipStands(fixed, loose)).rejects.toThrow('Somebody put another video at the address');
    delete files[loose];
    await expect(clipStands(fixed, loose)).rejects.toThrow('The clip could not be read');
    expect(await clipStands(fixed, long)).toBe(true);
    // Without its bytes in the name nobody knows what was looked at.
    files[loose] = FILE;
    await expect(clipStands(loose)).rejects.toThrow('Another file lies at the address');
    expect(calls.filter((c) => c.startsWith('POST'))).toEqual([]);
  });

  it('stops reading a file that is too large, whatever length the store names, and takes no empty one (review 7, finding 14)', async () => {
    const part = new Uint8Array(8 * 1024 * 1024);
    let sent = 0; let closed = false;
    vi.stubGlobal('fetch', async () => new Response(new ReadableStream({ pull(c) { sent += 1; if (sent > 40) c.close(); else c.enqueue(part); }, cancel() { closed = true; } }), { headers: { 'content-length': '9' } }));
    await expect(clipStands(fixed)).rejects.toThrow('larger than any clip');
    expect(sent).toBeLessThan(14);
    expect(closed).toBe(true);
    // As many bytes as the agents take (withClip in goal-board.ts there): what one side reads the other reads too.
    for (const [over, says] of [[0, 'Another file lies at the address'], [1, 'larger than any clip']] as const) { store({ [fixed]: Buffer.alloc(83_886_080 + over) }); await expect(clipStands(fixed), says).rejects.toThrow(says); }
    store({ [fixed]: Buffer.alloc(0) });
    await expect(clipStands(fixed)).rejects.toThrow('an empty file');
  });

  it('is not copied into another project’s store', async () => {
    const { calls } = store({ [long]: FILE });
    config.SUPABASE_URL = 'https://nsdfiprfmhdqhbfxfwpv.supabase.co';
    try { await expect(fixedClip('moon-goal', long)).rejects.toThrow('lies in another store'); } finally { config.SUPABASE_URL = BASE; }
    expect(calls).toEqual([]);
  });
});
