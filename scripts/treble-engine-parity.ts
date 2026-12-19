/**
 * Football Treble's rules live twice: the web's authoritative files (src/features/football-board) and this repo's
 * byte-identical copies under src/modules/room/games/football-treble/engine (header and import suffixes apart). Both
 * repos commit the same PARITY.json. From this repo:
 *
 *   npx tsx scripts/treble-engine-parity.ts --web <path-to-web-repo> --sync --write
 *
 * `--sync` copies the web files over the copies first; `--write` regenerates both manifests (only ever against the web).
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const ENGINE_DIR = 'src/modules/room/games/football-treble/engine';
export const MANIFEST = join(ENGINE_DIR, 'PARITY.json');
export const WEB_MANIFEST = 'src/features/football-board/PARITY.json';
export const FILES = ['board.rules.ts', 'board.view.ts', 'board.bots.ts'] as const;
const WEB_DIR = 'src/features/football-board';

const header = (webPath: string) => `// COPY of the web's ${webPath} (one rules implementation; keep byte-identical apart from import paths).`;

/** The web file turned into the backend copy: a header, and `.js` on relative imports (NodeNext). */
export function toBackendCopy(webPath: string, text: string): string {
  return `${header(webPath)}\n${text.replace(/from "(\.\/[A-Za-z0-9.]+?)"/g, 'from "$1.js"')}`;
}

/** The backend copy turned back into the web file. */
export function normalizeBackendCopy(source: string): { webPath: string; text: string } {
  const lines = source.split('\n');
  const match = (lines[0] ?? '').match(/^\/\/ COPY of the web's (\S+) \(one rules implementation/);
  if (!match) throw new Error('Not a COPY-headed engine file');
  return { webPath: match[1], text: lines.slice(1).join('\n').replace(/from "(\.\/[A-Za-z0-9.]+?)\.js"/g, 'from "$1"') };
}

export const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

export function manifestFromCopies(repoRoot: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of FILES) {
    const { webPath, text } = normalizeBackendCopy(readFileSync(resolve(repoRoot, ENGINE_DIR, name), 'utf8'));
    out[webPath] = sha256(text);
  }
  return out;
}

const isMain = process.argv[1]?.endsWith('treble-engine-parity.ts');
if (isMain) {
  const argv = process.argv.slice(2);
  const webAt = argv.indexOf('--web');
  const webRoot = webAt >= 0 ? resolve(argv[webAt + 1]) : null;
  const root = resolve(import.meta.dirname, '..');
  if (argv.includes('--sync')) {
    if (!webRoot) throw new Error('--sync needs --web <path-to-web-repo>');
    for (const name of FILES) {
      const webPath = `${WEB_DIR}/${name}`;
      writeFileSync(resolve(root, ENGINE_DIR, name), toBackendCopy(webPath, readFileSync(resolve(webRoot, webPath), 'utf8')));
    }
  }
  const manifest = manifestFromCopies(root);
  if (webRoot) {
    for (const [webPath, hash] of Object.entries(manifest)) {
      if (sha256(readFileSync(resolve(webRoot, webPath), 'utf8')) !== hash) throw new Error(`${webPath}: the web file and this repo's copy differ — run with --sync`);
    }
  }
  const json = `${JSON.stringify(manifest, null, 2)}\n`;
  if (argv.includes('--write')) {
    if (!webRoot) throw new Error('--write needs --web <path-to-web-repo>');
    writeFileSync(resolve(root, MANIFEST), json);
    writeFileSync(resolve(webRoot, WEB_MANIFEST), json);
    console.log(`Wrote ${Object.keys(manifest).length} hashes to both repos' PARITY.json`);
  } else console.log(json);
}
