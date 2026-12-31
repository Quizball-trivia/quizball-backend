import { grownNumbers, PackedTexts } from './packed-texts.js';

/**
 * Who holds a name: a map from texts to lists of player numbers, added in increasing order of player number. Kept in a
 * few blocks of numbers (see PackedTexts), however many names there are. An entry is found by the hash of its text and
 * then compared letter by letter.
 */
export class NameHolders {
  private texts = new PackedTexts();
  private hashes = new Uint32Array(16);
  private first = new Int32Array(16);
  /** The first and last link of the chain with a text's other holders; -1 when there are none. */
  private chain = new Int32Array(16).fill(-1);
  private lastLink = new Int32Array(16).fill(-1);
  private holders = new Int32Array(16);
  private next = new Int32Array(16);
  private links = 0;
  /** Number of a text plus one, 0 when free; a power of two long, at most half full. */
  private slots = new Int32Array(32);

  private static hash(key: string): number {
    let hash = 0x811c9dc5;
    for (let i = 0; i < key.length; i += 1) hash = Math.imul(hash ^ key.charCodeAt(i), 0x01000193);
    hash ^= hash >>> 15;
    return (hash ^ (hash >>> 7)) >>> 0;
  }

  /** The number of the text, or -1 - the free slot it would take. */
  private find(key: string, hash: number): number {
    const mask = this.slots.length - 1;
    for (let slot = hash & mask; ; slot = (slot + 1) & mask) {
      const held = this.slots[slot];
      if (held === 0) return -1 - slot;
      if (this.hashes[held - 1] === hash && this.texts.is(held - 1, key)) return held - 1;
    }
  }

  private widen(): void {
    const slots = new Int32Array(this.slots.length * 2);
    const mask = slots.length - 1;
    for (let id = 0; id < this.texts.size; id += 1) {
      let slot = this.hashes[id] & mask;
      while (slots[slot] !== 0) slot = (slot + 1) & mask;
      slots[slot] = id + 1;
    }
    this.slots = slots;
  }

  add(key: string, index: number): void {
    if (!key) return;
    const hash = NameHolders.hash(key);
    const found = this.find(key, hash);
    if (found >= 0) this.addHolder(found, index);
    else this.addText(key, hash, -1 - found, index);
  }

  private addHolder(id: number, index: number): void {
    const last = this.lastLink[id];
    if ((last === -1 ? this.first[id] : this.holders[last]) === index) return;
    const link = this.links++;
    if (link === this.holders.length) {
      const length = Math.max(16, link * 2);
      this.holders = grownNumbers(this.holders, length);
      this.next = grownNumbers(this.next, length);
    }
    this.holders[link] = index;
    this.next[link] = -1;
    if (last === -1) this.chain[id] = link;
    else this.next[last] = link;
    this.lastLink[id] = link;
  }

  private addText(key: string, hash: number, slot: number, index: number): void {
    const id = this.texts.push(key);
    if (id === this.hashes.length) {
      const length = Math.max(16, id * 2);
      this.hashes = grownNumbers(this.hashes, length);
      this.first = grownNumbers(this.first, length);
      this.chain = grownNumbers(this.chain, length).fill(-1, id);
      this.lastLink = grownNumbers(this.lastLink, length).fill(-1, id);
    }
    this.hashes[id] = hash;
    this.first[id] = index;
    this.slots[slot] = id + 1;
    if (this.texts.size * 2 > this.slots.length) this.widen();
  }

  get(key: string): readonly number[] | undefined {
    const id = this.idOf(key);
    return id < 0 ? undefined : [...this.at(id)];
  }

  /** The number of the text, for `at`; negative when nobody holds it. */
  idOf(key: string): number { return Math.max(-1, this.find(key, NameHolders.hash(key))); }

  /** The holders of the text with this number. */
  *at(id: number): IterableIterator<number> {
    if (id < 0) return;
    yield this.first[id];
    for (let link = this.chain[id]; link !== -1; link = this.next[link]) yield this.holders[link];
  }

  /** Gives back the room kept for more names. */
  trim(): this {
    const names = this.texts.trim().size;
    this.hashes = grownNumbers(this.hashes, names);
    this.first = grownNumbers(this.first, names);
    this.chain = grownNumbers(this.chain, names);
    this.lastLink = grownNumbers(this.lastLink, names);
    this.holders = grownNumbers(this.holders, this.links);
    this.next = grownNumbers(this.next, this.links);
    return this;
  }

  has(key: string): boolean { return this.idOf(key) >= 0; }

  /** How many texts there are. */
  get size(): number { return this.texts.size; }

  /** Every text, in the order they were added. */
  *keys(): IterableIterator<string> {
    for (let id = 0; id < this.texts.size; id += 1) yield this.texts.at(id);
  }
}
