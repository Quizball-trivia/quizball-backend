import '../setup.js';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { sql } from '../../src/db/index.js';
import { friendsRepo } from '../../src/modules/friends/friends.repo.js';

const hasDb = await sql`SELECT 1 FROM friend_requests LIMIT 1`.then(
  () => true,
  () => false,
);

it.skipIf(!hasDb)('rejects stale requests before cleanup and allows a fresh request', async () => {
  const a = randomUUID();
  const b = randomUUID();
  try {
    await sql`INSERT INTO users (id) VALUES (${a}), (${b})`;
    const [old] = await sql`
      INSERT INTO friend_requests (sender_user_id, receiver_user_id, status, created_at)
      VALUES (${a}, ${b}, 'pending', NOW() - INTERVAL '14 days') RETURNING id
    `;
    expect(await friendsRepo.listIncomingRequests(b)).toHaveLength(0);
    expect(await friendsRepo.listOutgoingRequests(a)).toHaveLength(0);
    expect(await friendsRepo.getPendingRequestById(old.id)).toBeNull();
    expect(await friendsRepo.acceptRequest(old.id, b)).toBe('not_found');
    expect(await friendsRepo.declineRequest(old.id, b)).toBe(false);
    expect(await friendsRepo.cancelRequest(old.id, a)).toBe(false);
    expect(await friendsRepo.friendshipExists(a, b)).toBe(false);

    const fresh = await friendsRepo.createFriendRequest(a, b);
    expect(fresh).toBeTruthy();
    expect(await friendsRepo.acceptRequest(fresh!.id, b)).toBe('accepted');
    expect(await friendsRepo.friendshipExists(b, a)).toBe(true);
  } finally {
    await sql`DELETE FROM friendships WHERE user_low_id IN (${a}, ${b})`;
    await sql`DELETE FROM friend_requests WHERE sender_user_id = ${a}`;
    await sql`DELETE FROM users WHERE id IN (${a}, ${b})`;
  }
});
