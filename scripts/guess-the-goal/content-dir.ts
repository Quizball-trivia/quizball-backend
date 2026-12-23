/** `--dir <folder>`: the private folder with goals.json and goal-videos.json. */
export function contentDir(): string {
  const at = process.argv.indexOf('--dir');
  const dir = at === -1 ? undefined : process.argv[at + 1];
  if (!dir || dir.startsWith('--')) {
    console.error('Pass --dir <folder>: the goals live in the private store, not in this repository.');
    process.exit(1);
  }
  return dir;
}
