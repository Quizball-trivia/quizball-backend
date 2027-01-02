/** An invite code opens its room: it does not belong in the logs. Inside a mounted router the address is only `/invite/CODE`. */
export const loggedPath = (path: string | undefined): string | undefined => path?.replace(/(\/invite\/)[^/?]+/i, '$1***');
