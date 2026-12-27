import { rankSettleService } from '../rank/rank.settle.js';
import { mobilePushSocial } from './mobile-push.social.js';

let unsubscribe: (() => void) | null = null;
/** In process: the replica that settled a match looks for the friends it took its players past. */
export function startFriendPassed(): void {
  unsubscribe ??= rankSettleService.onSettled((settled) => { void mobilePushSocial.matchSettled(settled); });
}
export function stopFriendPassed(): void {
  unsubscribe?.();
  unsubscribe = null;
}
