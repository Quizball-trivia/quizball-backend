import { z } from 'zod';
import { AppError, ErrorCode } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { isUuid } from '../badges/badges.repo.js';
import { botMoments, botToxicOf, toxicOnSale } from '../emotes/bot-emotes.js';
import { everyoneTests, isDarkArtsTester } from './dark-arts-testers.js';
import { MOMENTS, MOMENT_IDS, type Moment, type SeatMoments } from './moments.constants.js';
import { momentsRepo } from './moments.repo.js';

export const momentPickBodySchema = z.object({
  moment: z.enum(MOMENT_IDS),
  /** Null: no pick, what is owned for it takes turns. */
  pick: z.string().min(1).max(64).nullable(),
}).strict();
export type MomentPickBody = z.infer<typeof momentPickBodySchema>;

export interface MomentSlot { moment: Moment; owned: string[]; pick: string | null }

/** A tester's own picks where the table is not there yet (a developer's machine against an older database). */
const testerPicks = new Map<string, string>();
const testerKey = (userId: string, moment: Moment) => `${userId}:${moment}`;

async function slotsOf(userIds: readonly string[]): Promise<Map<string, MomentSlot[]>> {
  const players = [...new Set(userIds)];
  const accounts = players.filter(isUuid);
  const [ownedRows, pickRows] = accounts.length ? await Promise.all([momentsRepo.owned(accounts), momentsRepo.picks(accounts)]) : [[], []];
  return new Map(players.map((userId) => {
    const ids = new Set(ownedRows.filter((row) => row.user_id === userId).flatMap((row) => row.ids));
    const all = isDarkArtsTester(userId);
    return [userId, MOMENT_IDS.map((moment): MomentSlot => {
      const owned = MOMENTS[moment].filter((id) => all || ids.has(id));
      const stored = pickRows.find((row) => row.user_id === userId && row.moment === moment)?.item_id ?? (all ? testerPicks.get(testerKey(userId, moment)) : undefined);
      // (One he no longer owns is no pick.)
      return { moment, owned: [...owned], pick: owned.find((id) => id === stored) ?? null };
    })];
  }));
}

/** Matches are paired one at a time while this is read. */
const READ_MS = 400;

export const momentsService = {
  async getSlots(userId: string): Promise<MomentSlot[]> {
    return (await slotsOf([userId])).get(userId)!;
  },

  async setPick(userId: string, { moment, pick }: MomentPickBody): Promise<MomentSlot[]> {
    const slot = (await this.getSlots(userId)).find((s) => s.moment === moment)!;
    if (pick !== null && !slot.owned.includes(pick)) throw new AppError('You do not own this item', 400, ErrorCode.NOT_OWNED, { moment, itemId: pick });
    try {
      await momentsRepo.setPick(userId, moment, pick);
    } catch (error) {
      if (!isDarkArtsTester(userId) || (error as { code?: string }).code !== '42P01') throw error;
      if (pick === null) testerPicks.delete(testerKey(userId, moment));
      else testerPicks.set(testerKey(userId, moment), pick);
    }
    return this.getSlots(userId);
  },

  /**
   * What each of a match's seats plays at these moments: only the seats with something to play are in the answer. A
   * computer player's come from bot-emotes. A match never waits long, nor fails, for a celebration.
   */
  async forSeats(seats: readonly { userId: string; guest?: boolean; bot?: boolean }[], which: readonly Moment[]): Promise<Map<string, SeatMoments>> {
    const ids = seats.filter((seat) => everyoneTests || (!seat.guest && !seat.bot)).map((seat) => seat.userId);
    const bots = everyoneTests || which.every((moment) => MOMENTS[moment].length === 0) ? [] : seats.filter((seat) => seat.bot);
    if (!ids.length && !bots.length) return new Map();
    let timer: NodeJS.Timeout | undefined;
    try {
      const late = new Promise<Map<string, MomentSlot[]>>((resolve) => { timer = setTimeout(() => resolve(new Map()), READ_MS); });
      const [slots] = await Promise.all([ids.length ? Promise.race([slotsOf(ids), late]) : new Map<string, MomentSlot[]>(), bots.length ? toxicOnSale() : false]);
      // (Asked again: it may have gone off sale while the others' were read.)
      const onSale = bots.length > 0 && await toxicOnSale();
      const theirs = bots.flatMap((bot) => {
        const played = botMoments(botToxicOf(bot.userId, onSale), which);
        return played ? [[bot.userId, played] as const] : [];
      });
      return new Map([...theirs, ...[...slots].flatMap(([userId, all]) => {
        const played = all.filter((slot) => which.includes(slot.moment) && slot.owned.length > 0).map((slot) => [slot.moment, slot.pick ? [slot.pick] : slot.owned] as const);
        return played.length ? [[userId, Object.fromEntries(played) as SeatMoments] as const] : [];
      })]);
    } catch (error) {
      logger.warn({ err: error }, 'The celebrations of a match could not be read');
      return new Map();
    } finally {
      clearTimeout(timer);
    }
  },
};
