import type { Request } from 'express';
import { CLIENT_PLATFORM_HEADER, parseClientPlatform } from '../core/client-platform.js';
import { NATIVE_ORIGIN } from './native-origin.js';

/**
 * The store app from before Season 3 (no update since): it plays the classic dailies the browser-judged way, which pays
 * nothing while the rewards are on. The packaged Season 3 client names a platform too, from its own origin.
 */
export function isLegacyApp(req: Pick<Request, 'headers'>): boolean {
  const platform = parseClientPlatform(req.headers[CLIENT_PLATFORM_HEADER]);
  return (platform === 'android' || platform === 'ios') && req.headers.origin !== NATIVE_ORIGIN;
}
