// Names are indexed in increasing order of player index. Most have a single
// holder, so store that integer inline and allocate a list only for namesakes.
export class NameHolders {
  private readonly values = new Map<string, number | number[]>();

  add(key: string, index: number) {
    if (!key) return;
    const value = this.values.get(key);
    if (value === undefined) this.values.set(key, index);
    else if (typeof value === 'number') {
      if (value !== index) this.values.set(key, [value, index]);
    } else if (value[value.length - 1] !== index) value.push(index);
  }

  get(key: string): readonly number[] | undefined {
    const value = this.values.get(key);
    return typeof value === 'number' ? [value] : value;
  }

  has(key: string) { return this.values.has(key); }

  keys() { return this.values.keys(); }
}
