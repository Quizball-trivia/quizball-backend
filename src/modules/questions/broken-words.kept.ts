import { createHash } from 'node:crypto';

/** Names the list of passed words in use, for a verdict that is kept: it holds only while the name stays the same. */
let name = '';
export const passedAs = (): string => name;
export const namePassed = (list: unknown): void => { name = createHash('sha256').update(JSON.stringify(list ?? [])).digest('hex').slice(0, 12); };
