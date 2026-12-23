import { SLOTS } from '../../../tenable/tenable.content.js';
import type { BotPolicy } from '../../kit/with-bots.js';
import { withBots } from '../../kit/with-bots.js';
import { badgesProjecting } from '../../../badges/badges.definitions.js';
import { directoryOf, TURN_MS, withPerfectLists, withTurnCounters, type TenableCommand, type TenableContent, type TenableState } from './tenable.engine.js';
import { tenableRoomEngine } from './tenable.room.js';

/**
 * A computer seat for Football Tenable. On its turn it names one of the slots still hidden, with a chance that follows
 * its strength and falls as the list empties (the names left are the ones nobody thought of); otherwise it names a
 * well-known wrong name, or lets the clock run out. It plays one answer per turn through the same judge as a player.
 */
export const TENABLE_BOT_MODEL = 'tenable-bot-v1';
/** The strength used when a table pinned none (0..1; 0.5 plays like the middle of the ladder). */
export const TENABLE_BOT_DEFAULT_SKILL = 0.5;
const THINK_MIN_MS = 3_500;
const THINK_MAX_MS = 13_000;
/** Common first letters of names: the wrong guesses are well-known names found the way a player types them. */
const WRONG_PREFIXES = ['ma', 'jo', 'da', 'al', 'ro', 'lu', 'an', 'mi', 'ca', 'pa', 'fr', 'di', 'ga', 'ra', 'se', 'th', 'ke', 'ed'];

/**
 * The chance of naming a hidden slot: from the strength, the list's tier and how many slots are still hidden.
 * Set against people in ranked matches (production, to 2026-12-22): they find a slot in 46–47% of their turns, about
 * seven a match. (It was set against solo daily runs before, where nobody takes the easy names first: those bots found
 * one in 65% of their turns and lost one match in ten.)
 */
export function tenableHitChance(skill: number, tier: 'easy' | 'medium' | 'hard', hidden: number): number {
  const s = Math.min(1, Math.max(0, skill));
  // (Steeper at the top, where 0.1 of strength is worth more Elo: skillAtElo.)
  const base = 0.525 + 0.58 * (s - 0.5) + 0.9 * Math.max(0, s - 0.8);
  const tierFactor = tier === 'easy' ? 1.04 : tier === 'medium' ? 0.98 : 0.95;
  // With every slot hidden the easy names are still there; the last ones are hard for anyone.
  const depth = 0.62 + 0.38 * (hidden / SLOTS);
  return Math.min(0.96, Math.max(0.04, base * tierFactor * depth));
}

const tenableBotPolicy: BotPolicy<TenableState, TenableContent, TenableCommand> = {
  // One plan per attempt of a turn: a free verdict (a repeat) moves the attempt on and the bot thinks again.
  decisionKey: (state, seat) => (state.phase === 'turn' && state.turn === seat ? `turn:${state.epoch}:${state.attempts}` : null),

  decide(state, content, _seat, rand, skill) {
    const list = content.pack.lists[state.list];
    const directory = directoryOf(content, state.list);
    const hidden = state.claimed.flatMap((by, slot) => (by === null ? [slot] : []));
    if (hidden.length === 0) return null;
    const answer = (eid: string, thinkMs: number) => {
      const entity = directory.entity(eid);
      if (!entity) return null;
      return { thinkMs, command: { type: 'answer' as const, epoch: state.epoch, attempt: state.attempts, text: entity.known.slice(0, 60) || entity.name.slice(0, 60), pick: eid } };
    };
    const span = Math.min(THINK_MAX_MS, TURN_MS - 1_500) - THINK_MIN_MS;
    const thinkMs = THINK_MIN_MS + Math.floor(rand() * span);
    const roll = rand();
    const pickAt = rand();
    const wrongRoll = rand();
    if (roll < tenableHitChance(skill ?? TENABLE_BOT_DEFAULT_SKILL, list.tier, hidden.length)) {
      // The better-known names come to mind first: the pick leans towards the hidden slots with the most fame.
      const ranked = hidden.map((slot) => ({ slot, fame: directory.entity(list.slots[slot].eid)?.fame ?? 0 })).sort((a, b) => b.fame - a.fame || a.slot - b.slot);
      const chosen = ranked[Math.min(ranked.length - 1, Math.floor(pickAt * pickAt * ranked.length))];
      return answer(list.slots[chosen.slot].eid, thinkMs);
    }
    // A miss: mostly a wrong name said out loud, sometimes the clock.
    if (wrongRoll < 0.7) {
      const onList = new Set(list.slots.flatMap((s) => [s.eid, ...(s.also ?? [])]));
      const prefix = WRONG_PREFIXES[Math.floor(pickAt * WRONG_PREFIXES.length)];
      const wrong = directory.suggest(prefix, 8).filter((s) => !onList.has(s.eid));
      const chosen = wrong[Math.floor(rand() * wrong.length)];
      const planned = chosen ? answer(chosen.eid, Math.min(THINK_MAX_MS, thinkMs + 1_500)) : null;
      if (planned) return planned;
    }
    return null;
  },
};

/**
 * Football Tenable for the online queue: the same rules with computer seats decided inside the engine. Version 2 because
 * its stored state wraps the game's (`game`, `bots`); friend rooms keep version 1.
 */
export const TENABLE_ONLINE_VERSION = 2;
export const tenableOnlineEngine = {
  // A ranked table counts each seat's turns (the payout's participation rule); friend rooms (version 1) store none.
  // It keeps Perfect Ten evidence only while badges project, so with badges off its state is what it always was.
  ...withBots({ ...tenableRoomEngine, start: (seats, content, nowMs) => {
    const state = withTurnCounters(tenableRoomEngine.start(seats, content, nowMs));
    return badgesProjecting() ? withPerfectLists(state) : state;
  } }, tenableBotPolicy),
  version: TENABLE_ONLINE_VERSION,
};
