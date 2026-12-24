/** Published transfer fees differ from source to source: a fee question names the one its number comes from, as peak values do. */
export function withFeeSource(kind: string, prompt: string): string {
  if (kind !== 'fee' || /transfermarkt/i.test(prompt)) return prompt;
  const named = prompt.replace(/\s*:/, (colon) => ` (Transfermarkt)${colon}`);
  return named === prompt ? `${prompt} (Transfermarkt)` : named;
}
