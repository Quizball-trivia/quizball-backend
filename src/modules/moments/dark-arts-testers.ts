import { config } from '../../core/config.js';

/**
 * Who has the whole Toxic Cards pack without buying it, while it is being tried out (DARK_ARTS_TESTERS: user ids, or `all`
 * on a developer's machine, where the guests and the computer players of a test match have it too). Empty: nobody.
 */
const testers = new Set((config.DARK_ARTS_TESTERS ?? '').split(',').map((id) => id.trim()).filter(Boolean));

export const everyoneTests = config.NODE_ENV === 'local' && testers.has('all');
export const isDarkArtsTester = (userId: string): boolean => everyoneTests || testers.has(userId);
