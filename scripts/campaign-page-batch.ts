// A single invocation writes one bounded batch. The operator checks load before the next invocation.
export function campaignPageBatch(slugs: ReadonlySet<string>, dryRun: boolean) {
  if (!dryRun && (slugs.size === 0 || slugs.size > 5)) {
    throw new Error('For page writes, supply --slugs with 1 to 5 distinct page slugs. Check database and replica health between batches.');
  }
  return {
    predicate: slugs.size ? 'AND slug = ANY($1::text[])' : '',
    parameters: slugs.size ? [[...slugs]] : [],
    lock: dryRun ? '' : 'FOR UPDATE',
  };
}
