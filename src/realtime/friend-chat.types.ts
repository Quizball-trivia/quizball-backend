export const friendPresets = ['⚽', '🔥', '👏', '😂', '👋', 'game', 'again', 'come'] as const;
export type FriendPreset = (typeof friendPresets)[number];
export type FriendMessage = { id: number; from: string; preset: FriendPreset };
export type FriendActivity = {
  friendId: string;
  status: 'offline' | 'online' | 'hosting' | 'playing';
  game?: string;
  inviteCode?: string;
  canInvite?: false;
  unread?: { count: number; last: FriendPreset };
  stage?: 'lobby' | 'searching' | 'playing';
  mode?: 'ranked' | 'online' | 'friends';
  seats?: { taken: number; total: number };
  idle?: true;
  lastSeenAt?: number;
};
export type FriendsCommand =
  | { op: 'list' }
  | { op: 'history'; friendId: string }
  | { op: 'send'; friendId: string; preset: FriendPreset }
  | { op: 'read'; friendId: string; through: number };
export type FriendsResult =
  | { ok: false; error: 'unavailable' | 'forbidden' | 'limited' }
  | { ok: true; friends: FriendActivity[] }
  | { ok: true; messages: FriendMessage[] }
  | { ok: true; updated: true };
