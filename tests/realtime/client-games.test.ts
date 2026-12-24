import { describe, expect, it, vi } from 'vitest';
import { CLIENT_VERSION_TOKENS } from '../../src/modules/room/room.registry.js';
import { ROOM_GAMES } from '../../src/modules/room/room.types.js';
import { declaredGames, declares, declaresRoomOptions, isGated, joinLegacyRooms, legacyRoom, membersCanDraw, roomOptionsToken, roomOptionsVersion, toCapable, zoneMatchMaxVersion } from '../../src/realtime/client-games.js';

describe('client games', () => {
  it('cleans the handshake declaration', () => {
    expect(declaredGames(['tenable', 'name_chain', 'tenable', 7, '', 'x'.repeat(40)])).toEqual(['tenable', 'name_chain']);
    expect(declaredGames('tenable')).toEqual([]);
    expect(declaredGames(Array.from({ length: 80 }, (_, i) => `g${i}`))).toHaveLength(48);
    // Everything a Season 3 tab declares fits, with room for the games still to come (at the old limit of 16 the last
    // token, the newest version, was dropped as soon as one game was added).
    const season3 = [...ROOM_GAMES, ...CLIENT_VERSION_TOKENS];
    expect(season3.length).toBeGreaterThan(16);
    expect(declaredGames(season3)).toEqual(season3);
    expect(season3.length).toBeLessThanOrEqual(48 - 16);
  });

  it('only gated games need a declaration', () => {
    expect(isGated('tenable')).toBe(true);
    expect(isGated('name_chain')).toBe(false);
    expect(declares({}, 'name_chain')).toBe(true);
    expect(declares({}, null)).toBe(true);
    expect(declares({}, 'tenable')).toBe(false);
    expect(declares({ games: ['tenable'] }, 'tenable')).toBe(true);
  });

  it('only the store app joins the store app room of its player', () => {
    const app = { data: { games: [], legacyClient: true, user: { id: 'u1' } }, join: vi.fn() };
    const web = { data: { games: [], legacyClient: false, user: { id: 'u1' } }, join: vi.fn() };
    joinLegacyRooms(app);
    joinLegacyRooms(web);
    expect(app.join).toHaveBeenCalledWith('store-app:u1');
    expect(web.join).not.toHaveBeenCalledWith('store-app:u1');
  });

  it('an old tab joins the legacy room of every gated game it did not declare', () => {
    const old = { data: {}, join: vi.fn() };
    const fresh = { data: { games: ['tenable', 'football_race', 'codenames', 'dato_falso', 'conexiones', 'darts501', 'codenames@2', 'codenames@3', 'zone_match', 'zone_match@2', 'zone_match@4', 'zone_match@5', 'zone_match@6', 'zone_match@7', 'draft', 'minuto', 'buscaminas', 'pistas', 'ultimo', 'countdown', 'career_path', 'football_treble'] }, join: vi.fn() };
    const picturesOnly = { data: { games: ['tenable', 'football_race', 'codenames', 'dato_falso', 'conexiones', 'darts501', 'zone_match', 'zone_match@2', 'zone_match@4', 'zone_match@5', 'zone_match@6', 'zone_match@7', 'draft', 'minuto', 'buscaminas', 'pistas', 'ultimo', 'countdown', 'career_path', 'football_treble'] }, join: vi.fn() };
    const noTimer = { data: { games: ['tenable', 'football_race', 'codenames', 'dato_falso', 'conexiones', 'darts501', 'codenames@2', 'zone_match', 'zone_match@2', 'zone_match@4', 'zone_match@5', 'zone_match@6', 'zone_match@7', 'draft', 'minuto', 'buscaminas', 'pistas', 'ultimo', 'countdown', 'career_path', 'football_treble'] }, join: vi.fn() };
    // A tab from before paid helplines draws free zone matches only.
    const freeZone = { data: { games: ['tenable', 'football_race', 'codenames', 'dato_falso', 'conexiones', 'darts501', 'codenames@2', 'codenames@3', 'zone_match', 'draft', 'minuto', 'buscaminas', 'pistas', 'ultimo', 'countdown', 'career_path', 'football_treble'] }, join: vi.fn() };
    joinLegacyRooms(freeZone);
    expect(freeZone.join.mock.calls).toEqual([[legacyRoom('zone_match@2')], [legacyRoom('zone_match@4')], [legacyRoom('zone_match@5')], [legacyRoom('zone_match@6')], [legacyRoom('zone_match@7')]]);
    joinLegacyRooms(picturesOnly);
    // A tab from before Codenames word boards is kept out of version-2 (word) and version-3 (timer) matches only.
    expect(picturesOnly.join.mock.calls).toEqual([[legacyRoom('codenames@2')], [legacyRoom('codenames@3')]]);
    // A tab from before turn timers, out of version-3 matches only.
    joinLegacyRooms(noTimer);
    expect(noTimer.join.mock.calls).toEqual([[legacyRoom('codenames@3')]]);
    joinLegacyRooms(old);
    joinLegacyRooms(fresh);
    expect(old.join).toHaveBeenCalledWith(legacyRoom('tenable'));
    expect(old.join).toHaveBeenCalledWith(legacyRoom('football_race'));
    expect(old.join).toHaveBeenCalledWith(legacyRoom('codenames'));
    expect(old.join).toHaveBeenCalledWith(legacyRoom('dato_falso'));
    expect(old.join).toHaveBeenCalledWith(legacyRoom('conexiones'));
    expect(old.join).toHaveBeenCalledWith(legacyRoom('darts501'));
    expect(old.join).toHaveBeenCalledWith(legacyRoom('codenames@2'));
    // A tab from before Zone match never gets its matches.
    expect(old.join).toHaveBeenCalledWith(legacyRoom('zone_match'));
    expect(old.join).toHaveBeenCalledWith(legacyRoom('football_treble'));
    expect(fresh.join).not.toHaveBeenCalled();
  });

  it('broadcasts of a gated game skip the legacy room; others do not', () => {
    const except = vi.fn(() => 'filtered');
    const io = { to: vi.fn(() => ({ except })) } as never;
    expect(toCapable(io, 'user:1', 'tenable')).toBe('filtered');
    expect(except).toHaveBeenCalledWith('caps:no-tenable');
    const plain = { marker: true };
    expect(toCapable({ to: () => plain } as never, 'user:1', 'name_chain')).toBe(plain);
    // A Codenames word match (version 2) also skips the tabs that cannot draw word boards; a picture match does not.
    const second = vi.fn(() => 'words-only');
    const chain = { except: vi.fn(() => ({ except: second })) };
    expect(toCapable({ to: () => chain } as never, 'user:1', 'codenames', 2)).toBe('words-only');
    expect(chain.except).toHaveBeenCalledWith('caps:no-codenames');
    expect(second).toHaveBeenCalledWith('caps:no-codenames@2');
    const one = { except: vi.fn(() => 'pictures') };
    expect(toCapable({ to: () => one } as never, 'user:1', 'codenames', 1)).toBe('pictures');
    expect(one.except).toHaveBeenCalledTimes(1);
  });

  it('members can draw: each online member needs one capable tab; offline members pass; errors refuse', async () => {
    const sockets: Record<string, Array<{ data: { games?: string[] } }>> = {
      'user:a': [{ data: { games: ['tenable'] } }, { data: {} }],
      'user:b': [{ data: {} }],
      'user:c': [],
    };
    const io = { in: (room: string) => ({ fetchSockets: async () => sockets[room] ?? [] }) } as never;
    expect(await membersCanDraw(io, ['a', 'c'], 'tenable')).toBe(true);
    expect(await membersCanDraw(io, ['a', 'b'], 'tenable')).toBe(false);
    expect(await membersCanDraw(io, ['b'], 'name_chain')).toBe(true);
    const broken = { in: () => ({ fetchSockets: async () => { throw new Error('adapter timeout'); } }) } as never;
    expect(await membersCanDraw(broken, ['a'], 'tenable')).toBe(false);
  });

  it('a zone match room asks every tab for paid helplines (zone_match@2); the draft is not required to join', () => {
    const lobby = { room_game: 'zone_match', room_options: null };
    expect(roomOptionsToken(lobby)).toBe('zone_match@2');
    expect(roomOptionsVersion(lobby)).toBe(2);
    expect(declaresRoomOptions({ games: ['zone_match'] }, lobby)).toBe(false);
    // A Season-3-off tab (no draft) still plays.
    expect(declaresRoomOptions({ games: ['zone_match', 'zone_match@2'] }, lobby)).toBe(true);
    expect(declaresRoomOptions({ games: ['zone_match', 'zone_match@2', 'zone_match@6'] }, lobby)).toBe(true);
  });

  it('starts the draft (6) only when every player is online with a tab that declares it; else version 2', async () => {
    const sockets: Record<string, Array<{ data: { games: string[] } }>> = {
      drafter: [{ data: { games: ['zone_match', 'zone_match@2', 'zone_match@6'] } }],
      mixed: [{ data: { games: ['zone_match', 'zone_match@2'] } }, { data: { games: ['zone_match', 'zone_match@2', 'zone_match@6'] } }],
      old: [{ data: { games: ['zone_match', 'zone_match@2'] } }],
      // A tab of the turn-by-turn draft (it declared @4 and @5): it cannot draw the bans and the deal.
      picker: [{ data: { games: ['zone_match', 'zone_match@2', 'zone_match@4', 'zone_match@5'] } }],
      offline: [],
    };
    const io = { in: (room: string) => ({ fetchSockets: async () => sockets[room.slice('user:'.length)] ?? [] }) } as never;
    expect(await zoneMatchMaxVersion(io, ['drafter', 'drafter'])).toBe(6);
    // An older tab beside a newer one: which one plays is unknown.
    expect(await zoneMatchMaxVersion(io, ['drafter', 'mixed'])).toBe(2);
    expect(await zoneMatchMaxVersion(io, ['drafter', 'old'])).toBe(2);
    expect(await zoneMatchMaxVersion(io, ['drafter', 'picker'])).toBe(2);
    expect(await zoneMatchMaxVersion(io, ['picker', 'picker'])).toBe(2);
    expect(await zoneMatchMaxVersion(io, ['drafter', 'offline'])).toBe(2);
    const broken = { in: () => ({ fetchSockets: async () => { throw new Error('adapter timeout'); } }) } as never;
    expect(await zoneMatchMaxVersion(broken, ['drafter'])).toBe(2);
  });

  it('starts Season 3 items (7) only with the switch on and every playing tab declaring zone_match@7', async () => {
    const { config } = await import('../../src/core/config.js');
    const flags = config as unknown as { SEASON3_ITEMS_ENABLED: boolean };
    const was = flags.SEASON3_ITEMS_ENABLED;
    const sockets: Record<string, Array<{ data: { games: string[] } }>> = {
      items: [{ data: { games: ['zone_match', 'zone_match@2', 'zone_match@6', 'zone_match@7'] } }],
      drafter: [{ data: { games: ['zone_match', 'zone_match@2', 'zone_match@6'] } }],
    };
    const io = { in: (room: string) => ({ fetchSockets: async () => sockets[room.slice('user:'.length)] ?? [] }) } as never;
    try {
      flags.SEASON3_ITEMS_ENABLED = true;
      expect(await zoneMatchMaxVersion(io, ['items', 'items'])).toBe(7);
      expect(await zoneMatchMaxVersion(io, ['items', 'drafter'])).toBe(6);
      flags.SEASON3_ITEMS_ENABLED = false;
      expect(await zoneMatchMaxVersion(io, ['items', 'items'])).toBe(6);
    } finally {
      flags.SEASON3_ITEMS_ENABLED = was;
    }
  });
});
