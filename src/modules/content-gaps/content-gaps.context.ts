import { createHash } from 'node:crypto';
import { inSlices } from '../../core/index-build.js';

const revisions = new WeakMap<object, string>();

const setsSorted = (_key: string, value: unknown): unknown => (value instanceof Set ? [...value].sort() : value);

/** A short, stable revision of a content object (cached per object): a corrected unit is a new judging context. */
export function revisionOf(content: object, project: (c: never) => unknown = (c) => c): string {
  let rev = revisions.get(content);
  if (!rev) {
    rev = createHash('sha1').update(JSON.stringify(project(content as never), setsSorted)).digest('hex').slice(0, 12);
    revisions.set(content, rev);
  }
  return rev;
}

/** Works the revision of a long list out ahead, with pauses for everybody else's work: `revisionOf` then has it at hand. */
export async function prepareRevision(list: readonly object[]): Promise<void> {
  if (revisions.has(list)) return;
  const hash = createHash('sha1').update('[');
  let first = true;
  await inSlices(list, (item) => {
    hash.update(`${first ? '' : ','}${JSON.stringify(item, setsSorted)}`);
    first = false;
  });
  revisions.set(list, hash.update(']').digest('hex').slice(0, 12));
}
