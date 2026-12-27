/** An invite code opens its room: it does not belong in the logs. */
export const loggedPath = (path: string | undefined): string | undefined => path?.replace(/(\/lobbies\/invite\/)[^/?]+/i, '$1***');
