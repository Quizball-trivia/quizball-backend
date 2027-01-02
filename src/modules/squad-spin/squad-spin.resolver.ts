import { currentFootballerNames, type FootballerNames } from '../footballers/footballers.names.js';
import { nameList, readName } from '../name-reader/name-reader.js';
import { normalizeAnswer } from '../name-reader/name-text.js';
import type { SquadSpinAliasRow } from './squad-spin.types.js';

/**
 * The valid answer of the combo a typed text names, read by the shared reader (name-reader.ts); the ids are the
 * footballer release's. Several that fit are all right answers: the first is taken.
 */
export function resolveSquadSpinAnswer(
  submittedText: string,
  aliases: SquadSpinAliasRow[],
  players: Array<{ id: string; name_en: string; name_ka?: string | null; name_ru?: string | null; name_el?: string | null; name_ar?: string | null }>,
  names: FootballerNames | null = currentFootballerNames(),
): { playerId: string | null; normalizedInput: string } {
  const listed = players.map((player) => ({
    pid: player.id,
    names: [player.name_en, player.name_ka, player.name_ru, player.name_el, player.name_ar].filter((name): name is string => !!name),
    aliases: aliases.filter((alias) => alias.player_id === player.id).map((alias) => alias.normalized_alias),
  }));
  const read = readName(nameList(listed, { people: true }), submittedText, names, { whole: true, anyone: true });
  // Coins are at stake: without the Greek names a Greek slip cannot be told from somebody else's name.
  const unchecked = 'how' in read && read.how === 'typo' && names && !names.greek && /\p{Script=Greek}/u.test(submittedText.normalize('NFKC'));
  const index = unchecked ? -1 : read.kind === 'one' ? read.index : read.kind === 'several' ? Math.min(...read.indexes) : -1;
  return { playerId: players[index]?.id ?? null, normalizedInput: normalizeAnswer(submittedText) };
}
