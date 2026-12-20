import { randomUUID } from 'node:crypto';
import { sql } from '../../../../db/index.js';
import { logger } from '../../../../core/logger.js';
import { rankLayerKnown } from '../../../rank/rank.db.js';
import { rankRepo } from '../../../rank/rank.repo.js';
import { roomRepo } from '../../room.repo.js';
import { acquireLock, extendLock, releaseLock } from '../../../../realtime/locks.js';
import { getRedisClient } from '../../../../realtime/redis.js';
import type { ZoneMatchCommand, ZoneMatchContent, ZoneMatchView } from './zone-match.engine.js';
import { cardPhase, DRAFT_BANS, draftBans, draftRanked, type MatchState } from './engine/zoneMatch.machine.js';
import { itemCrowds } from '../../room.item-crowd.js';
import { abilityAt, answerTimeMs, averageRight, EMPTY_MIND, guessNumber, guessOption, knowsChance, labelCrowd, topicLeans, type BotMind } from './zone-match.knowledge.js';
import type { QuizballServer } from '../../../../realtime/socket-server.js';

/**
 * The zone-match practice bot: one server-side player (a real users row, is_ai) seated by the lobby start when a host
 * plays alone (ZONE_MATCH_BOT_ENABLED), or by the queue when no human turns up. It plays through the same command path
 * as a socket would — the engine validates its moves like anyone's. Nothing a player sees marks it as a bot: it has an
 * ordinary player's nickname, card and record.
 *
 * One replica drives each bot seat, holding a short Redis lease it renews every step. A driver whose lease is gone (its
 * replica restarted or stalled) is replaced by the room maintenance's recovery sweep on any replica, so a restart pauses
 * the bot for at most a lease and a sweep instead of leaving the match to the idle forfeit.
 *
 * Skill: the driver reads the match content (it is the server), then answers as a person of its strength would
 * (`zoneBotPlay`, zone-match.knowledge): right on what people know, wrong where people go wrong, quick when it knows.
 */

/** How one computer player plays, from its strength (0..1; 0.5 is the season's starting Elo). */
export interface ZoneBotPlay {
  /** How much more (or less) it knows than people do (zone-match.knowledge). */
  ability: number;
  /** Its share of the time people take to answer: better players answer sooner, which the engine pays. */
  pace: number;
  /** How far off its number guesses are, as a share of how far off people are. */
  miss: number;
  /** How often it reaches for a helpline on a question (free for it: bots are never charged). */
  helplines: number;
}
export function zoneBotPlay(skill = 0.5): ZoneBotPlay {
  const s = Math.min(1, Math.max(0, skill));
  return { ability: abilityAt(s), pace: 1.12 - 0.6 * Math.max(0, s - 0.3), miss: 1.7 - 1.4 * s, helplines: 0.1 + 0.16 * s };
}
/** Attacks it feels, like a person would: Crowd Noise (answers shaking) and Shuffle Press (answers scrambled). */
export const BOT_ATTACK_PENALTY = {
  noise: { ability: 0.75, slowMs: 1500 },
  shuffle: { ability: 0.5, slowMs: 1200 },
} as const;
const TICK_MS = 1100;
const MAX_DRIVER_MS = 45 * 60 * 1000;
const LEASE_PREFIX = 'zone_match:bot:lease:';
/** A driver renews its lease every step (~1.1–1.5 s); a lease left this long is a driver that is gone. */
const LEASE_MS = 10_000;

/** First names from the game's audiences, and the ways players dress them up as handles. */
const FIRST_NAMES = [
  'luka', 'mateo', 'lucas', 'gabriel', 'leo', 'hugo', 'noah', 'theo', 'enzo', 'nathan', 'louis', 'arthur', 'emre',
  'mert', 'burak', 'can', 'kerem', 'yusuf', 'nikos', 'giorgos', 'kostas', 'dimitris', 'andrei', 'ivan', 'dima', 'artem',
  'sasha', 'pedro', 'joao', 'rafa', 'diego', 'pablo', 'javi', 'alvaro', 'sergio', 'marco', 'luca', 'matteo', 'tom',
  'jack', 'ollie', 'harry', 'sam', 'max', 'felix', 'jonas', 'finn', 'paul', 'nika', 'giorgi', 'saba', 'dato', 'beka',
  'tornike', 'sandro', 'levan', 'omar', 'ali', 'karim', 'thiago', 'bruno', 'caio', 'gustavo', 'vini', 'kai', 'milan',
];
const anyOf = <T>(xs: readonly T[]): T => xs[Math.floor(Math.random() * xs.length)];
const digits = (n: number) => String(Math.floor(Math.random() * 10 ** n)).padStart(n, '0');
const HANDLE_STYLES: ReadonlyArray<(name: string) => string> = [
  (n) => `${n}${digits(2)}`,
  (n) => `${n}_${1995 + Math.floor(Math.random() * 15)}`,
  (n) => `${n}${n.at(-1)!.repeat(1 + Math.floor(Math.random() * 3))}`,
  (n) => `${n[0].toUpperCase()}${n.slice(1)}`,
  (n) => `${n}_${digits(1 + Math.floor(Math.random() * 2))}`,
  (n) => `${n}.${String.fromCharCode(97 + Math.floor(Math.random() * 26))}`,
  (n) => `${n}${digits(3)}`,
];

/** A nickname that reads like a player's (a handle off a first name), none a real player holds. */
export async function zoneBotNickname(): Promise<string> {
  // Batches of handles, each checked against real players; later batches carry a longer number (fewer clashes).
  for (let batch = 0; batch < 3; batch += 1) {
    const candidates = Array.from({ length: 6 }, () => anyOf(HANDLE_STYLES)(anyOf(FIRST_NAMES)).slice(0, 14))
      .map((c) => (batch === 0 ? c : `${c}${digits(2 + batch * 2)}`));
    try {
      const taken = await sql<Array<{ name: string }>>`
        SELECT lower(nickname) AS name FROM users WHERE NOT is_ai AND lower(nickname) = ANY(${candidates.map((c) => c.toLowerCase())}::text[])`;
      const free = candidates.find((c) => !taken.some((t) => t.name === c.toLowerCase()));
      if (free) return free;
    } catch {
      // The check failed: the next batch tries again.
    }
  }
  throw new Error('No free bot nickname');
}

/**
 * One fresh bot user per match: room_seats has UNIQUE(user_id) WHERE active, so a shared identity would allow one
 * practice match in the whole system. 'ephemeral' keeps it out of every persistent-AI roster (Weekend League picks
 * ai_kind='persistent' bots straight off the users table).
 */
export async function createZoneBotUser(): Promise<string> {
  const id = randomUUID();
  const nickname = await zoneBotNickname();
  await sql`INSERT INTO users (id, nickname, is_ai, ai_kind, onboarding_complete) VALUES (${id}, ${nickname}, true, 'ephemeral', true)`;
  return id;
}

/** A bot minted for a start that then failed: its row goes now, not with the weekly ephemeral sweep. */
export async function deleteZoneBotUser(id: string): Promise<void> {
  await sql`DELETE FROM users WHERE id = ${id} AND is_ai AND ai_kind = 'ephemeral'`;
}

interface Driver {
  timer: ReturnType<typeof setTimeout> | null;
  /** This driver's lease on the bot seat (null until taken). */
  lease: string | null;
  /** Question key → when the planned answer goes in (a human-ish delay from when the bot first saw it). */
  planned: Map<string, number>;
  startedAt: number;
  /** Read from the match's admission on the driver's first step (a driver that takes over plays the same). */
  play: ZoneBotPlay | null;
  /** What it knows: the crowd on this match's questions, and its own strong and weak categories. */
  mind: BotMind | null;
}
const drivers = new Map<string, Driver>();

const delay = (minMs: number, maxMs: number) => minMs + Math.random() * (maxMs - minMs);
/** Mostly the first, now and then the second or third: a person's choice, not a formula the rival can read. */
const mostlyFirst = <T>(xs: readonly T[]): T | undefined => {
  const r = Math.random();
  return xs[r < 0.65 || xs.length === 1 ? 0 : r < 0.9 || xs.length === 2 ? 1 : 2];
};

/**
 * A bot's record in each draft category: bots are never marked as bots, so it must read like a player's — some
 * history (more in a few categories, nothing in some), right about as often as the bot answers right there.
 */
export function botCategoryStats(categoryIds: readonly string[], strength?: number, leans: Readonly<Record<string, number>> = {}): Record<string, [number, number]> {
  const { ability } = zoneBotPlay(strength);
  const experience = 4 + Math.random() * 30;
  const out: Record<string, [number, number]> = {};
  for (const id of categoryIds) {
    const lean = leans[id] ?? 0;
    const answered = Math.round(experience * Math.random() * (1.6 + Math.max(0, lean)));
    if (answered === 0) continue;
    const skill = Math.min(0.95, Math.max(0.2, averageRight(ability + lean) + (Math.random() - 0.5) * 0.1));
    const correct = Math.min(answered, Math.max(0, Math.round(answered * skill + (Math.random() - 0.5) * 2)));
    out[id] = [answered, correct];
  }
  return out;
}

/** The draft: its bans, one after the other — mostly the rival's best categories by their record, else any. */
function draftMove(view: ZoneMatchView, d: Driver, now: number): ZoneMatchCommand | null {
  const draft = view.match.draft;
  if (!draft || draft.step !== 'ban') return null;
  const mine = draftBans(draft, 'player');
  if (mine.length >= DRAFT_BANS) return null;
  const key = `ban-${mine.length}`;
  const at = d.planned.get(key) ?? d.planned.set(key, now + (mine.length === 0 ? delay(1500, 5000) : delay(900, 3200))).get(key)!;
  if (now < at) return null;
  const open = draft.pool.filter((id) => !mine.includes(id));
  if (open.length === 0) return null;
  return { type: 'ban', categoryId: mostlyFirst(draftRanked(draft, 'opponent', open)) ?? anyOf(open) };
}

/** The attacks on the bot's open question (its own view): Crowd Noise on its answers, a Shuffle Press order. */
export function attacksOn(m: MatchState): Array<keyof typeof BOT_ATTACK_PENALTY> {
  const out: Array<keyof typeof BOT_ATTACK_PENALTY> = [];
  if (m.mcq?.noiseUntil?.player) out.push('noise');
  if (m.mcq?.order?.player) out.push('shuffle');
  return out;
}

function decide(view: ZoneMatchView, content: ZoneMatchContent, d: Driver, now: number, play: ZoneBotPlay = zoneBotPlay(), mind: BotMind = EMPTY_MIND): ZoneMatchCommand | null {
  if (view.phase === 'loadout') {
    if (view.loadoutIn.you) return null;
    const key = 'loadout';
    const at = d.planned.get(key) ?? d.planned.set(key, now + delay(1500, 5000)).get(key)!;
    // Only a match stored before loadouts were removed is still at this step; its cards are ignored.
    return now >= at ? { type: 'loadout', cards: [] } : null;
  }
  if (view.phase !== 'match') return null;
  const m = view.match;
  if (m.stage === 'draft') return draftMove(view, d, now);
  if (m.stage === 'play' && m.battleStep === 'category' && m.possession.attacker === 'player') {
    const open = m.categories.player.filter((c) => !m.usedCategories.player.includes(c.id));
    if (open.length === 0) return null;
    const key = `cat-${m.round}`;
    const at = d.planned.get(key) ?? d.planned.set(key, now + delay(1200, 4000)).get(key)!;
    return now >= at ? { type: 'category', round: m.round, categoryId: open[Math.floor(Math.random() * open.length)].id } : null;
  }
  if (m.stage === 'play' && m.battleStep === 'cards' && m.choice.player === undefined) {
    const key = `card-${m.duelNo}`;
    const at = d.planned.get(key) ?? d.planned.set(key, now + delay(1000, 3500)).get(key)!;
    if (now < at) return null;
    // Mostly passes; sometimes tries a card it still holds — an illegal one just comes back 'rejected'.
    const held = m.deck.player.filter((id) => !m.used.player.includes(id));
    const card = Math.random() < 0.35 && held.length > 0 ? held[Math.floor(Math.random() * held.length)] : null;
    return { type: 'card', duel: m.duelNo, card };
  }
  if ((m.stage === 'play' || m.stage === 'shootout') && m.battleStep === 'mcq' && m.mcq && m.mcq.answers.player === null && view.question) {
    // The view hides the right answer; being the server, the bot looks it up, and answers it as well as its strength says.
    const pack = content.mcqs.find((q) => (q.prompt.en ?? Object.values(q.prompt)[0]) === view.question!.prompt);
    const shares = (pack && mind.crowd.get(pack.id)?.options) ?? labelCrowd(null, pack?.correctIndex ?? 0);
    const attacks = attacksOn(m);
    const ability = play.ability + (mind.leans[pack?.categoryId ?? ''] ?? 0)
      - attacks.reduce((sum, a) => sum + BOT_ATTACK_PENALTY[a].ability, 0);
    // One draw per question: an attack can make it lose what it knew, looking again never changes its mind.
    const drawKey = `know-${m.mcq.key}`;
    const draw = d.planned.get(drawKey) ?? d.planned.set(drawKey, Math.random()).get(drawKey)!;
    const knows = Boolean(pack) && m.mcq.firstMiss.player === null && draw < knowsChance(shares, pack!.correctIndex, ability);
    // Once per question, now and then (mostly when it doesn't know): a helpline it still holds (Fog only while the human hasn't answered).
    const helpKey = `help-${m.mcq.key}`;
    if (m.stage === 'play' && !d.planned.has(helpKey)) {
      d.planned.set(helpKey, now);
      // Live ones only (Second Ball is live in a Season 3 match); the attacks only while the human hasn't answered.
      const open = m.deck.player.filter((id) => !m.used.player.includes(id) && cardPhase(m, id) === 'live'
        && ((id !== 'fog' && id !== 'crowd-noise') || !view.opponentAnswered));
      if (m.played.player.length === 0 && open.length > 0 && Math.random() < play.helplines * (knows ? 0.4 : 1.8)) {
        return { type: 'live', duel: m.duelNo, key: m.mcq.key, card: open[Math.floor(Math.random() * open.length)] };
      }
    }
    // (A Second Ball try is thought over again.)
    const key = `mcq-${m.mcq.key}${m.mcq.firstMiss.player === null ? '' : '-again'}`;
    // Its own clock: the shared deadline less any squeeze on it (a human's Freeze Frame moves the deadline, not its window).
    const ownDeadline = m.mcq.deadline - (m.mcq.squeeze?.player ?? 0);
    const thought = answerTimeMs(shares[pack?.correctIndex ?? 0], knows, play.pace);
    let at = d.planned.get(key) ?? d.planned.set(key, Math.max(now, Math.min(
      ownDeadline - 600 - Math.random() * 1500,
      m.mcq.firstMiss.player === null ? m.mcq.startedAt + thought : now + thought,
    ))).get(key)!;
    // An attack slows it down once per question, an answer already planned included (it thinks again).
    for (const attack of attacks) {
      const felt = `${attack}-${m.mcq.key}`;
      if (d.planned.has(felt)) continue;
      d.planned.set(felt, now);
      // Slower, but never past its own clock (an answer that late would be refused).
      at = Math.min(at + BOT_ATTACK_PENALTY[attack].slowMs, Math.max(now + 300, ownDeadline - 400));
      d.planned.set(key, at);
    }
    if (now < at) return null;
    // Its view lists the options in the order it sees them (a Shuffle Press): the answer goes in at that place.
    const hidden = m.mcq.hidden.player;
    const order = m.mcq.order?.player;
    const place = (option: number) => (order ? order.indexOf(option) : option);
    const open = [0, 1, 2, 3].filter((i) => !hidden.includes(i) && i !== m.mcq!.firstMiss.player);
    // Its own Ask the Fans poll (display order, like the options): a bot that doesn't know goes with the crowd.
    const poll = m.mcq.fans?.player;
    const crowd = poll ? open.reduce((best, i) => (poll[i] > poll[best] ? i : best), open[0]) : null;
    const index = knows ? place(pack!.correctIndex)
      : crowd ?? (pack ? place(guessOption(shares, pack.correctIndex, [0, 1, 2, 3].filter((i) => open.includes(place(i))))) : anyOf(open));
    return { type: 'answer', key: m.mcq.key, index };
  }
  if (m.stage === 'play' && m.battleStep === 'numeric' && m.numeric && !m.numeric.result && m.numeric.guesses.player.value === null) {
    const key = `num-${m.numeric.key}`;
    const at = d.planned.get(key) ?? d.planned.set(key, now + delay(2500, 9000)).get(key)!;
    if (now < at) return null;
    const prompt = m.numeric.question.prompt.en ?? Object.values(m.numeric.question.prompt)[0];
    const pack = content.numerics.find((q) => (q.prompt.en ?? Object.values(q.prompt)[0]) === prompt);
    return { type: 'guess', key: m.numeric.key, value: guessNumber(pack ?? { value: 50, step: 1 }, pack && mind.crowd.get(pack.id)?.guess, play.miss) };
  }
  return null;
}

/** Holds (or renews) this driver's lease on the match's bot seat; false when another driver has it. */
async function holdLease(matchId: string, d: Driver): Promise<boolean> {
  const key = `${LEASE_PREFIX}${matchId}`;
  if (d.lease) return extendLock(key, d.lease, LEASE_MS);
  const lock = await acquireLock(key, LEASE_MS);
  d.lease = lock.acquired && lock.token ? lock.token : null;
  return d.lease !== null;
}

/** How the bot of this match plays: its strength pinned when the table formed, else an ordinary one. */
async function playOf(matchId: string, botUserId: string): Promise<ZoneBotPlay> {
  if (!rankLayerKnown()) return zoneBotPlay();
  const admission = await rankRepo.admission(undefined, 'room', matchId);
  return zoneBotPlay(admission?.seats.find((s) => s.userId === botUserId)?.botSkill);
}

/** What the bot of this match knows (loaded once per driver; it answers from the labels where nothing is known). */
async function mindOf(content: ZoneMatchContent, botUserId: string): Promise<BotMind> {
  const [items, leans] = await Promise.all([
    itemCrowds('zone_match', [...content.mcqs.map((q) => q.id), ...content.numerics.map((n) => n.id)]),
    topicLeans(botUserId, content.categories.map((c) => c.id)),
  ]);
  return {
    leans,
    crowd: new Map([...items.values()].map((i) => [i.itemId, {
      options: i.options ?? labelCrowd(i.difficulty, content.mcqs.find((q) => q.id === i.itemId)?.correctIndex ?? 0),
      ...(i.guess ? { guess: i.guess } : {}),
    }])),
  };
}

/** Drives the bot's seat until the match ends, while this process holds the seat's lease. */
export function startZoneMatchBot(io: QuizballServer, matchId: string, botUserId: string): void {
  if (drivers.has(matchId)) return;
  const d: Driver = { timer: null, lease: null, planned: new Map(), startedAt: Date.now(), play: null, mind: null };
  drivers.set(matchId, d);
  const stop = () => {
    if (d.timer) clearTimeout(d.timer);
    d.timer = null;
    drivers.delete(matchId);
    if (d.lease) void releaseLock(`${LEASE_PREFIX}${matchId}`, d.lease).catch(() => {});
    d.lease = null;
  };
  const step = async () => {
    try {
      if (Date.now() - d.startedAt > MAX_DRIVER_MS) return stop();
      // Another replica drives this seat (or took over after this one stalled past the lease).
      if (!(await holdLease(matchId, d))) {
        d.lease = null;
        return stop();
      }
      // Loaded lazily (like the registry's deal): this module is imported before any database is configured.
      const [{ roomService }, { roomRealtimeService }] = await Promise.all([
        import('../../room.service.js'),
        import('../../../../realtime/services/room-realtime.service.js'),
      ]);
      const snap = await roomService.snapshot(matchId, botUserId);
      if (!snap || snap.status === 'completed' || snap.status === 'cancelled') return stop();
      const view = snap.view as ZoneMatchView | null;
      if (snap.status === 'active' && view) {
        const content = (await roomRepo.getContent(undefined, matchId)) as ZoneMatchContent | null;
        const cmd = content ? decide(view, content, d, Date.now(), d.play ??= await playOf(matchId, botUserId), d.mind ??= await mindOf(content, botUserId)) : null;
        // The reads above can be slow: the move goes in only while this driver still holds the seat.
        if (cmd && !(await holdLease(matchId, d))) {
          d.lease = null;
          return stop();
        }
        if (cmd) {
          const { result, effects } = await roomService.command(matchId, botUserId, randomUUID(), cmd);
          // The human's screens hear of the bot's move the way they hear of anyone's: snapshots and timer effects.
          if (effects) await roomRealtimeService.deliver(io, effects);
          if (!result.ok && result.code !== 'stale' && result.code !== 'rejected') {
            logger.debug({ matchId, code: result.code, cmd: cmd.type }, 'Zone bot command refused');
          }
        }
      }
    } catch (error) {
      logger.warn({ matchId, error }, 'Zone bot step failed');
    }
    if (drivers.get(matchId) === d) d.timer = setTimeout(step, TICK_MS + Math.random() * 400);
  };
  d.timer = setTimeout(step, TICK_MS);
  logger.info({ matchId, botUserId }, 'Zone bot driver started');
}

/**
 * Bot seats of live zone matches that no driver holds (their replica restarted): a driver here takes each one over.
 * Run by the room maintenance on every replica; the lease keeps it to one driver per seat. Returns how many it started.
 */
let recoveryCursor: string | null = null;
const RECOVERY_PAGE = 200;
export async function recoverZoneMatchBots(io: QuizballServer): Promise<number> {
  // Only with Redis: without it each replica would grant itself a local lease and several would drive one seat.
  const redis = getRedisClient();
  if (!redis?.isOpen) return 0;
  // One page per sweep in match order, continuing where the last stopped: every live bot seat is looked at in turn.
  const rows = await sql<Array<{ match_id: string; user_id: string }>>`
    SELECT m.id AS match_id, s.user_id
    FROM room_matches m
    JOIN room_seats s ON s.match_id = m.id AND s.active
    JOIN users u ON u.id = s.user_id AND u.is_ai
    WHERE m.game = 'zone_match' AND m.status IN ('ready', 'active')
      ${recoveryCursor ? sql`AND m.id > ${recoveryCursor}` : sql``}
    ORDER BY m.id
    LIMIT ${RECOVERY_PAGE}`;
  recoveryCursor = rows.length === RECOVERY_PAGE ? rows.at(-1)!.match_id : null;
  let started = 0;
  for (const row of rows) {
    if (drivers.has(row.match_id)) continue;
    // A live lease is a driver elsewhere: leave it (its own steps keep it).
    if (await redis.exists(`${LEASE_PREFIX}${row.match_id}`)) continue;
    startZoneMatchBot(io, row.match_id, row.user_id);
    started += 1;
  }
  return started;
}

/** Tests only. */
export const zoneBotDrivers = drivers;

/** Tests only. */
export const zoneBotInternals = { decide };
