import type { User } from '../../db/types.js';

/**
 * Partner players (partner_slug set) and partner staff are not Quizball members: they are never discoverable,
 * befriendable, challengeable or publicly visible (docs/FREECROCO-ISOLATION-INVENTORY.md).
 */
export function isPartnerOrStaff(user: Partial<Pick<User, 'partner_slug' | 'role'>>): boolean {
  return user.partner_slug != null || user.role === 'partner_staff';
}

/**
 * A bot created for a localized batch but not switched on yet (ai_kind 'staged'): it has a backdated history and must
 * stay invisible until activation, so every by-id public read treats it as missing.
 */
export function isUnreleasedBot(user: Partial<Pick<User, 'is_ai' | 'ai_kind'>>): boolean {
  return user.is_ai === true && user.ai_kind === 'staged';
}
