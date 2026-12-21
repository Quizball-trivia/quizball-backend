import { randomInt } from 'node:crypto';
import type { AuctionBotSeatProfile } from './auction-bot-selection.service.js';

// Match-only display items. No inventory grants, profile changes or gameplay RNG.
// Legendary Weekend League shirts, boots and final balls with iconic season socks.
const KITS = [
  { jersey: 'jersey_wl_retro_home', boots: 'boots_golden_samba', ballId: 'goldflow26', hair: 'hair_ronaldo_goat', earwear: 'earwear_studs' },
  { jersey: 'jersey_wl_retro_away', boots: 'boots_golden_farewell_06', ballId: 'goldwaves22', hair: 'hair_ronaldo_brazil', glasses: 'glasses_aviator' },
  { jersey: 'jersey_wl_retro_training', boots: 'boots_teal_pride_18', ballId: 'goldfinal10', hair: 'hair_short_twists', hairColor: 'platinum', facialHair: 'stache_goatee' },
] as const;

type Look = Record<string, string | undefined>;

export function dressAuctionManagers(bots: readonly AuctionBotSeatProfile[]) {
  const start = randomInt(KITS.length);
  const skins = ['skin_male_white', 'skin_male_dark_alt', 'skin_male_white_alt', 'skin_male_dark'];
  const firstSkin = randomInt(skins.length);
  return bots.map((bot, index) => {
    // A roster player with a look of its own keeps it (and its own ball): the same account looks the same every match.
    if (bot.avatarCustomization && typeof bot.avatarCustomization === 'object') return { ...bot, avatarCustomization: bot.avatarCustomization as Look };
    const { ballId, ...items } = KITS[(start + index) % KITS.length];
    const skin = skins[(firstSkin + index) % skins.length];
    const look: Look = { ...items, skin, socks: 'socks_ever_present_s3' };
    return { ...bot, ballId: bot.ballId ?? ballId, avatarCustomization: look };
  });
}
