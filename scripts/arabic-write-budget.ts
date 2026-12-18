import { existsSync } from 'node:fs';

/** Stop between transactions. A new invocation rescans for remaining empty slots. */
export function arabicWriteBudget(args = process.argv.slice(2), paused = () => existsSync('scripts/.snapshots/PAUSE-AR')) {
  const options = args.filter(a => a.startsWith('--max-transactions='));
  const limit = Number(options[0]?.split('=')[1] ?? '1');
  if (options.length > 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
    throw new Error('Use --max-transactions=1..1000 for Arabic imports');
  }
  let remaining = limit;
  return () => {
    if (paused()) throw new Error('Arabic import paused. Verify committed rows before resuming.');
    if (!remaining) {
      console.log('Arabic transaction limit reached. Verify stored content and server health before resuming.');
      process.exitCode = 2;
      return false;
    }
    remaining--;
    return true;
  };
}
