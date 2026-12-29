import type { GapSeen, GapVerdict } from '../content-gaps/content-gaps.buffer.js';
import { revisionOf } from '../content-gaps/content-gaps.context.js';
import type { TenableList } from './tenable.content.js';
import { sharedReadings, TENABLE_JUDGE_VERSION, type Directory } from './tenable.identify.js';

const GAP_OF: Partial<Record<string, GapVerdict>> = { unknown: 'unknown', ambiguous: 'ambiguous', wrong: 'miss', right: 'accepted' };

/** Which keys a directory reads answers by. Worked out as it is loaded: thousands of names, too long for a player's answer to wait on. */
export const directoryRevision = (directory: Directory): string => revisionOf(directory, (d: Directory) => d.identifyingKeys().sort());

/** A Tenable answer as a content gap: an unknown or ambiguous text, or a real entity the list does not hold; or one it accepted. */
export function tenableGap(kind: string, text: string, eid: string | null, list: TenableList, directory: Directory | null): GapSeen | null {
  const gap = GAP_OF[kind];
  if (!gap || !text) return null;
  return {
    game: 'tenable',
    boardKey: list.id,
    // Clubs and nations carry pinned alias overlays: their (small) directory's keys, hashed once per loaded directory,
    // say which. People keep their names (no overlay), so a player directory is never hashed here;
    // its Arabic names are said by themselves (the other kinds' hash holds them already).
    context: `${list.kind}|${list.release}|m${list.matcher}j${TENABLE_JUDGE_VERSION}|ru${directory?.russian ? '+' : '-'}${directory?.greek ? 'el+' : ''}${directory?.arabic && list.kind === 'player' ? 'ar+' : ''}|d${directory && list.kind !== 'player' ? directoryRevision(directory) : '-'}|${revisionOf(list)}`,
    verdict: gap,
    text,
    resolvedId: eid,
    // A shared name charged as a miss still names every holder: the Content Fixer may need a holder other than the charged one.
    candidateIds: gap === 'ambiguous' ? directory?.candidates?.(text) ?? null : gap === 'miss' ? sharedHolders(directory, text) : null,
  };
}

const sharedHolders = (directory: Directory | null, text: string): string[] | null => {
  const holders = directory ? sharedReadings(directory, text) : [];
  return holders.length > 1 ? holders.slice(0, 10) : null;
};
