/**
 * Reads content files for broken words (letters of two alphabets in one word, a foreign word left in the sentence, a hidden sign)
 * before they are loaded. Needs no database. Ends with code 1 and names every text when it finds one.
 *
 *   npm run check-words -- <file or folder> [more …]        ALLOWED_WORDS="word,other" passes a false stop
 */
import { stopOnBrokenWords } from '../src/modules/questions/check-words.js';

const files = process.argv.slice(2);
if (!files.length) throw new Error('check-words <file or folder> [more …]');
try {
  await stopOnBrokenWords(null, ...files);
  console.log('No broken words.');
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
