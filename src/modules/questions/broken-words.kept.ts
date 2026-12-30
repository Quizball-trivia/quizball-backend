/** Names the list of passed words in use, for a verdict that is kept: it holds only while the name stays the same. */
let name = '';
export const passedAs = (): string => name;
export const namePassed = (list: unknown): void => { name = JSON.stringify(list ?? []); };
