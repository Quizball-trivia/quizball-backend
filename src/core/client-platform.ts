/** Client declaration for analytics and for the shape of an answer. Never use it for authorization. */
export const CLIENT_PLATFORM_HEADER = 'x-quizball-platform';
export type ClientPlatform = 'web' | 'android' | 'ios' | 'unknown';

export function parseClientPlatform(raw: unknown): ClientPlatform {
  // Reject repeated/comma-joined headers rather than choosing an arbitrary one.
  return raw === 'web' || raw === 'android' || raw === 'ios' ? raw : 'unknown';
}

export type KnownPlatform = Exclude<ClientPlatform, 'unknown'>;
/** For a column that is NULL when the sender did not say. */
export function knownPlatform(raw: unknown): KnownPlatform | null {
  const platform = parseClientPlatform(raw);
  return platform === 'unknown' ? null : platform;
}
export const PLATFORM_LABEL: Record<KnownPlatform, string> = { web: 'Website', android: 'Android app', ios: 'iPhone app' };
