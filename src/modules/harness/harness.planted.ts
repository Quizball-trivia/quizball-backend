import { randomInt } from 'node:crypto';

/**
 * Answers that are wrong for ever, one of which stands among the new answers a second reader gets (harness.answer-
 * rechecks.ts). A reader who does not say a clear no to it is not listened to about the others. No list and no career can
 * make one of them right, and none of them is an answer of ours.
 */
const WRONG: ReadonlyArray<{ ask: string; typed: string }> = [
  { ask: 'Name a national team that has played at a men’s World Cup\nWhat counts: The team must have played at least one match at the final tournament.', typed: 'Saturn' },
  { ask: 'Name a country that has hosted a men’s World Cup\nWhat counts: Hosts that shared the tournament count too.', typed: 'Antarctica' },
  { ask: 'Name a city whose club has won the Champions League\nWhat counts: The European Cup counts as well.', typed: 'Atlantis' },
  { ask: 'Name a footballer who has scored at a men’s World Cup\nWhat counts: Goals at the final tournament only, shoot-outs do not count.', typed: 'Sherlock Holmes' },
  { ask: 'Name a country whose national team has won a continental title\nWhat counts: Men’s senior teams only.', typed: 'Neptune' },
  { ask: 'Name a goalkeeper who has won the Champions League\nWhat counts: He must have been in the squad of that season.', typed: 'Napoleon Bonaparte' },
  { ask: 'Name a river city that has a top division club\nWhat counts: The club must play in the top league of its country today.', typed: 'El Dorado' },
  { ask: 'Name a manager who has won a league title in two countries\nWhat counts: Top divisions of the men’s game only.', typed: 'Julius Caesar' },
];
export const planted = (): { ask: string; typed: string } => WRONG[randomInt(WRONG.length)]!;
