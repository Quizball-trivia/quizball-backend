import { z } from 'zod';
import { flairSchema } from '../badges/badges.schemas.js';
import { avatarCustomizationSchema } from '../users/avatar-customization.js';
import { DUEL_GAMES } from '../duel/duel.types.js';
import { ROOM_GAMES } from '../room/room.types.js';
import { LOBBY_GAME_MODES } from './lobby-modes.js';

export const listPublicLobbiesQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).optional().default(20),
  joinableOnly: z.coerce.boolean().optional().default(false),
  /** Room games the page can draw (comma-separated); rooms of a gated game are listed only to pages that declare it. */
  // (Comma-joined declaration: Season 3's 17 entries are 185 characters, and three more games would pass 200.)
  games: z.string().max(1_000).optional(),
});

export const publicLobbyResponseSchema = z.object({
  lobbyId: z.string().uuid(),
  inviteCode: z.string(),
  displayName: z.string(),
  gameMode: z.enum(LOBBY_GAME_MODES),
  /** The game of a duel room; null for every other mode. */
  duelGame: z.enum(DUEL_GAMES).nullable(),
  /** The game of a room-game room; null for every other mode. */
  roomGame: z.enum(ROOM_GAMES).nullable(),
  isPublic: z.boolean(),
  createdAt: z.string().datetime(),
  memberCount: z.number().int(),
  /** Non-host seats, in join order. Null selects the default avatar. */
  participantAvatars: z.array(avatarCustomizationSchema.nullable()).max(9),
  maxMembers: z.number().int(),
  host: z.object({
    id: z.string().uuid(),
    username: z.string().nullable(),
    avatarUrl: z.string().url().nullable(),
    avatarCustomization: avatarCustomizationSchema.nullable(),
    /** Season 3: the host's frame + stamp, earned title, pin 1 (absent when switched off or not read in time). */
    flair: flairSchema.nullable().optional(),
  }),
});

export const listPublicLobbiesResponseSchema = z.object({
  items: z.array(publicLobbyResponseSchema),
});

export const inviteRoomParamSchema = z.object({
  code: z.string().min(3).max(12).regex(/^[A-Za-z0-9]+$/, 'Invite code must be alphanumeric'),
});

export const inviteRoomResponseSchema = z.object({
  roomState: z.enum(['open', 'in_progress', 'ended', 'unknown']),
  gameMode: z.string().nullable(),
  duelGame: z.string().nullable(),
  roomGame: z.string().nullable(),
  hostNickname: z.string().nullable(),
});

export type InviteRoomParam = z.infer<typeof inviteRoomParamSchema>;
export type ListPublicLobbiesQuery = z.infer<typeof listPublicLobbiesQuerySchema>;
export type PublicLobbyResponse = z.infer<typeof publicLobbyResponseSchema>;
export type ListPublicLobbiesResponse = z.infer<typeof listPublicLobbiesResponseSchema>;
