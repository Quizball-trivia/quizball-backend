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

const beingRead = new WeakMap<object, Promise<string>>();
/** `revisionOf` a long list, worked out once for everybody who asks and with pauses for everybody else's work. */
export function revisionOfLong(list: readonly object[]): Promise<string> {
  const known = revisions.get(list);
  if (known) return Promise.resolve(known);
  let work = beingRead.get(list);
  if (!work) beingRead.set(list, (work = readRevision(list)));
  return work;
}

async function readRevision(list: readonly object[]): Promise<string> {
  const hash = createHash('sha1').update('[');
  let first = true;
  await inSlices(list, (item) => {
    hash.update(`${first ? '' : ','}${JSON.stringify(item, setsSorted)}`);
    first = false;
  });
  const rev = hash.update(']').digest('hex').slice(0, 12);
  revisions.set(list, rev);
  return rev;
}
