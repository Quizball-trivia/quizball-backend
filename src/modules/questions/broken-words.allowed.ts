import { logger } from '../../core/logger.js';
import { startSweepInterval } from '../../core/sweep-interval.js';
import { sql } from '../../db/index.js';
import { allowWords } from './broken-words.js';
import { namePassed } from './broken-words.kept.js';

/** The words a person passed: a false stop of the letter check needs no release. A failed read keeps the last list. */
export async function readAllowedWords(): Promise<void> {
  const [row] = await sql<Array<{ value: unknown }>>`SELECT value FROM harness.policies WHERE key = 'words.allowed'`;
  if (row && !Array.isArray(row.value)) throw new Error('words.allowed is not a list');
  allowWords(row?.value);
  namePassed(row?.value);
}

export function startAllowedWords(): void {
  const read = () => void readAllowedWords().catch((error) => logger.warn({ error }, 'The allowed words could not be read'));
  read();
  startSweepInterval(read, 5 * 60_000);
}
