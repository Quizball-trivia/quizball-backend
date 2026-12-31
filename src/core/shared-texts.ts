/**
 * The database hands over every text as a new one, also when it is the same as in the row before. Rows that are kept
 * by the hundred thousand share them instead: `share(text)` is the first text equal to it that this pool was given.
 * A pool holds its texts for as long as it lives, so one is made for a load and dropped with it.
 */
export function sharedTexts(): (text: string) => string {
  const texts = new Map<string, string>();
  return (text) => {
    const known = texts.get(text);
    if (known !== undefined) return known;
    texts.set(text, text);
    return text;
  };
}
