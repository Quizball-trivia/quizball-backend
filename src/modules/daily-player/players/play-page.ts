import type { GamePlayer } from '../daily-player.sheet.js';

/** Where the live web keeps the cards of its Play page (a public repository), and the part of each file that names them. */
const WEB = 'https://raw.githubusercontent.com/Quizball-trivia/web/main/src/features/play';
const LISTS: ReadonlyArray<[file: string, part: RegExp, slug: RegExp]> = [
  ['season3/season3Cards.ts', /ONLINE_MODE_SLUG[^{]*=\s*\{([^}]*)\}/, /:\s*"([\w-]+)"/g],
  ['season3/useSeason3Cards.ts', /const pages\b[^=]*=([\s\S]*?)\n\s*\]\s*(?::|;)/, /slug:\s*"([\w-]+)"/g],
  ['playCatalog.ts', /DAILY_CHALLENGE_SLUGS[^=]*=\s*\[([\s\S]*?)\]/, /^\s*"([\w-]+)"/gm],
];

/** Every card of the Play page. A file that no longer reads as it did is an error: silence would hide a new game. */
export async function playPageCards(read: (url: string) => Promise<string>): Promise<string[]> {
  const cards = await Promise.all(LISTS.map(async ([file, part, slug]) => {
    const list = (await read(`${WEB}/${file}`)).match(part)?.[1] ?? '';
    const found = [...list.matchAll(slug)].map((m) => m[1]!);
    if (found.length === 0) throw new Error(`No game cards found in the web file ${file}: it is written in another way now`);
    return found;
  }));
  return [...new Set(cards.flat())];
}

async function readWeb(url: string): Promise<string> {
  const answer = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!answer.ok) throw new Error(`The web file cannot be read (${answer.status}): ${url}`);
  return answer.text();
}

/** The cards players see today against the games played here. */
export const playPage = (notCovered: (names: Iterable<string>) => string[]): GamePlayer => ({
  id: 'play-page', name: 'Play page', covers: [],
  units: async () => [{ day: null, id: 'cards', async play(sheet) {
    const cards = await playPageCards(readWeb);
    const alone = new Set(notCovered(cards));
    for (const card of cards) sheet.check(!alone.has(card), 'missing', `card ${card}`, 'a game on the Play page that the daily player does not play');
  } }],
});
