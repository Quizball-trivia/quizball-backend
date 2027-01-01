import type { BotEmoteEvent } from '../../../emotes/bot-emotes.js';
import { createHash, randomUUID } from 'node:crypto';
import { sql } from '../../../../db/index.js';
import { logger } from '../../../../core/logger.js';
import { rankLayerKnown } from '../../../rank/rank.db.js';
import { rankRepo } from '../../../rank/rank.repo.js';
import { roomRepo } from '../../room.repo.js';
import { acquireLock, extendLock, releaseLock } from '../../../../realtime/locks.js';
import { getRedisClient } from '../../../../realtime/redis.js';
import { isRetired } from '../../../../realtime/serving-servers.js';
import { optionOrder, type ZoneMatchCommand, type ZoneMatchContent, type ZoneMatchView } from './zone-match.engine.js';
import { DRAFT_BANS, draftBans, draftRanked, hasSkipped } from './engine/zoneMatch.machine.js';
import { itemCrowds } from '../../room.item-crowd.js';
import { abilityAt, answerTimeMs, averageRight, beatTheClock, EMPTY_MIND, guessNumber, guessOption, knowsChance, labelCrowd, numberTimeMs, tempoOf, topicLeans, type BotMind } from './zone-match.knowledge.js';
import type { RoomSignal } from '../../../../realtime/services/room-signals.service.js';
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
}
export function zoneBotPlay(skill = 0.5): ZoneBotPlay {
  const s = Math.min(1, Math.max(0, skill));
  return { ability: abilityAt(s), pace: 1.12 - 0.6 * Math.max(0, s - 0.3), miss: 1.7 - 1.4 * s };
}
const TICK_MS = 1100;
/** The next look: a tick from now, or right when the next planned move is due (else every answer came up to a tick and a half late). */
function nextStepMs(planned: Iterable<number>, now: number): number {
  let next = TICK_MS + Math.random() * 400;
  for (const at of planned) if (at > now) next = Math.min(next, Math.max(20, at - now));
  return next;
}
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
  botUserId: string;
  /** The step in progress, for a stopping server to wait for. */
  running: Promise<void> | null;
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
  /** Moments it has already had the chance to send an emote about; null until its first look (what was over before is not remarked on). */
  noticed: Set<string> | null;
  /** Look at the match now, not at the next planned look. */
  wake?: () => void;
}
const drivers = new Map<string, Driver>();
/** This server is stopping: it lets its seats go and takes no new ones. */
let released = false;

const delay = (minMs: number, maxMs: number) => minMs + Math.random() * (maxMs - minMs);
/** Mostly the first, now and then the second or third: a person's choice, not a formula the rival can read. */
const mostlyFirst = <T>(xs: readonly T[]): T | undefined => {
  const r = Math.random();
  return xs[r < 0.65 || xs.length === 1 ? 0 : r < 0.9 || xs.length === 2 ? 1 : 2];
};

/** Repeatable "random" numbers for one key: the same bot shows the same history wherever it is asked. */
function seeded(key: string): () => number {
  const bytes = createHash('sha256').update(key).digest();
  let at = 0;
  return () => {
    const n = bytes.readUInt32BE(at % 28);
    at += 4;
    return n / 2 ** 32;
  };
}

const HISTORY_FROM = Date.UTC(2026, 11, 1);
const DAY_MS = 86_400_000;

/**
 * A bot's record in each draft category: bots are never marked as bots, so it must read like a player's — some
 * history (more in a few categories, nothing in some), right about as often as the bot answers right there. A roster
 * bot's record is its own: the same from match to match, and growing a little day by day like anybody's.
 */
export function botCategoryStats(categoryIds: readonly string[], strength?: number, leans: Readonly<Record<string, number>> = {}, botId?: string, now = Date.now()): Record<string, [number, number]> {
  const { ability } = zoneBotPlay(strength);
  const random = botId ? seeded(`zone-history:${botId}`) : Math.random;
  const experience = 4 + random() * 30;
  const days = Math.max(0, Math.floor((now - HISTORY_FROM) / DAY_MS));
  const out: Record<string, [number, number]> = {};
  for (const id of categoryIds) {
    const r = botId ? seeded(`zone-history:${botId}:${id}`) : Math.random;
    const lean = leans[id] ?? 0;
    const base = experience * r() * (1.6 + Math.max(0, lean));
    // Played since: a share of days, more where the bot already plays a lot.
    const grown = botId && base >= 1 ? Math.floor(days * r() * 0.4 * (1 + Math.max(0, lean))) : 0;
    const answered = Math.round(base) + grown;
    if (answered === 0) continue;
    const skill = Math.min(0.95, Math.max(0.2, averageRight(ability + lean) + (r() - 0.5) * 0.1));
    const correct = Math.min(answered, Math.max(0, Math.round(answered * skill + (r() - 0.5) * 2)));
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

/** Which of its open categories it attacks with, made up once a round (its hand has been on that tile: see `fidget`). */
function categoryChoice(d: Driver, round: number, open: number): number {
  const key = `cat-${round}-choice`;
  const at = d.planned.get(key) ?? d.planned.set(key, Math.floor(Math.random() * open)).get(key)!;
  return Math.min(at, open - 1);
}

/** Now and then it has seen enough of a reveal; more often when the rival is already waiting to go on. */
function skipMove(view: ZoneMatchView, d: Driver, now: number): ZoneMatchCommand | null {
  const m = view.match;
  if (!view.canSkip || hasSkipped(m, 'player')) return null;
  // Nobody hurries past his own goal.
  const scored = m.battleStep === 'outcome' && m.outcome?.kind === 'goal' && m.outcome.scorer === 'player';
  const plan = (key: string, chance: number, minMs: number, maxMs: number) =>
    d.planned.get(key) ?? d.planned.set(key, Math.random() < chance ? now + delay(minMs, maxMs) : Infinity).get(key)!;
  const alone = plan(`skip-${m.seq}`, scored ? 0.05 : 0.3, 900, 1700);
  const asked = hasSkipped(m, 'opponent') ? plan(`skip-${m.seq}-asked`, scored ? 0.35 : 0.8, 250, 800) : Infinity;
  return now >= Math.min(alone, asked) ? { type: 'skip', seq: m.seq } : null;
}

/**
 * What its hand is doing right now, for the rival's screen: over a category or two before it picks one, on the first
 * digit of its number. Each moment is played once, against the time already planned for the move itself.
 */
function fidget(view: ZoneMatchView, d: Driver, now: number, say: (signal: RoomSignal) => void): void {
  const m = view.match;
  if (view.phase !== 'match' || m.stage !== 'play') return;
  const once = (key: string) => !d.planned.has(key) && Boolean(d.planned.set(key, 0));
  const later = (atMs: number, signal: RoomSignal) => { setTimeout(() => say(signal), Math.max(0, atMs - now)).unref?.(); };
  const pickAt = d.planned.get(`cat-${m.round}`);
  if (m.battleStep === 'category' && m.possession.attacker === 'player' && pickAt !== undefined && pickAt > now && once(`touch-${m.round}`)) {
    const open = m.categories.player.filter((c) => !m.usedCategories.player.includes(c.id));
    const choice = open[categoryChoice(d, m.round, open.length)];
    const span = pickAt - now;
    // A phone player goes straight for the tile; somebody with a mouse passes over another on the way.
    if (open.length > 1 && Math.random() < 0.45) later(now + span * delay(0.25, 0.55), { kind: 'touch', key: m.round, categoryId: anyOf(open).id });
    if (choice) later(pickAt - delay(120, 500), { kind: 'touch', key: m.round, categoryId: choice.id });
  }
  const guessAt = m.numeric ? d.planned.get(`num-${m.numeric.key}`) : undefined;
  if (m.battleStep === 'numeric' && m.numeric && guessAt !== undefined && Number.isFinite(guessAt) && guessAt > now && once(`typing-${m.numeric.key}`)) {
    later(guessAt - delay(900, 2400), { kind: 'typing', key: m.numeric.key });
  }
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
  const skip = skipMove(view, d, now);
  if (skip) return skip;
  if (m.stage === 'draft') return draftMove(view, d, now);
  if (m.stage === 'play' && m.battleStep === 'category' && m.possession.attacker === 'player') {
    const open = m.categories.player.filter((c) => !m.usedCategories.player.includes(c.id));
    if (open.length === 0) return null;
    const key = `cat-${m.round}`;
    const at = d.planned.get(key) ?? d.planned.set(key, now + delay(1200, 4000)).get(key)!;
    return now >= at ? { type: 'category', round: m.round, categoryId: open[categoryChoice(d, m.round, open.length)].id } : null;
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
    const ability = play.ability + (mind.leans[pack?.categoryId ?? ''] ?? 0);
    // One draw per question: looking again never changes its mind.
    const drawKey = `know-${m.mcq.key}`;
    const draw = d.planned.get(drawKey) ?? d.planned.set(drawKey, Math.random()).get(drawKey)!;
    const knows = Boolean(pack) && m.mcq.firstMiss.player === null && draw < knowsChance(shares, pack!.correctIndex, ability);
    // (A second try is thought over again.)
    const key = `mcq-${m.mcq.key}${m.mcq.firstMiss.player === null ? '' : '-again'}`;
    // Its own clock: the shared deadline less any squeeze on it.
    const ownDeadline = m.mcq.deadline - (m.mcq.squeeze?.player ?? 0);
    const thought = answerTimeMs(shares[pack?.correctIndex ?? 0], knows, play.pace * (mind.tempo ?? 1));
    const at = d.planned.get(key) ?? d.planned.set(key, Math.max(now, beatTheClock(
      (m.mcq.firstMiss.player === null ? m.mcq.startedAt : now) + thought,
      ownDeadline,
    ))).get(key)!;
    if (now < at) return null;
    const open = [0, 1, 2, 3].filter((i) => i !== m.mcq!.firstMiss.player);
    const index = knows ? pack!.correctIndex : pack ? guessOption(shares, pack.correctIndex, open) : anyOf(open);
    return { type: 'answer', key: m.mcq.key, index };
  }
  if (m.stage === 'play' && m.battleStep === 'numeric' && m.numeric && !m.numeric.result && m.numeric.guesses.player.value === null) {
    const key = `num-${m.numeric.key}`;
    const at = d.planned.get(key) ?? d.planned.set(key, Math.max(now, beatTheClock(m.numeric.startedAt + numberTimeMs(play.pace * (mind.tempo ?? 1)), m.numeric.deadline))).get(key)!;
    if (now < at) return null;
    const prompt = m.numeric.question.prompt.en ?? Object.values(m.numeric.question.prompt)[0];
    const pack = content.numerics.find((q) => (q.prompt.en ?? Object.values(q.prompt)[0]) === prompt);
    return { type: 'guess', key: m.numeric.key, value: guessNumber(pack ?? { value: 50, step: 1 }, pack && mind.crowd.get(pack.id)?.guess, play.miss) };
  }
  return null;
}

/** The moments of the match so far that a player might send an emote about, oldest first (from the bot's side). */
export function emoteMoments({ match: m, opponentAnswered }: Pick<ZoneMatchView, 'match' | 'opponentAnswered'>): Array<{ key: string; event: BotEmoteEvent }> {
  const out: Array<{ key: string; event: BotEmoteEvent }> = [];
  if (m.stage === 'draft' || m.stage === 'categories' || m.stage === 'lineup') out.push({ key: 'start', event: 'start' });
  if (m.stage === 'play') {
    if (m.battleStep === 'outcome' && m.outcome?.kind === 'goal') out.push({ key: `goal-${m.score.player}-${m.score.opponent}`, event: m.outcome.scorer === 'player' ? 'scored' : 'conceded' });
    // It has answered and the rival is still thinking.
    if (m.battleStep === 'mcq' && m.mcq && m.mcq.answers.player !== null && !opponentAnswered) out.push({ key: `wait-${m.mcq.key}`, event: 'rivalThinking' });
  }
  if (m.stage === 'shootout' && m.shootout) {
    out.push({ key: 'penalties', event: 'penaltiesStart' });
    m.shootout.kicks.forEach((kick, i) => {
      if (kick.shooter === 'opponent' && kick.result !== 'goal') out.push({ key: `kick-${i}`, event: 'penaltyMissedByRival' });
      else if (kick.shooter === 'player' && kick.result === 'saved') out.push({ key: `kick-${i}`, event: 'penaltySaved' });
      else if (kick.shooter === 'player' && kick.result === 'goal') out.push({ key: `kick-${i}`, event: 'scored' });
    });
  }
  const winner = m.stage === 'fulltime' ? m.shootout?.winner ?? (m.score.player === m.score.opponent ? null : m.score.player > m.score.opponent ? 'player' : 'opponent') : null;
  if (winner) out.push({ key: 'end', event: winner === 'player' ? 'won' : 'lost' });
  return out;
}

/** What has happened since its last look; on the first one nothing has but the start. */
function newMoment(view: ZoneMatchView, d: Driver): BotEmoteEvent | null {
  const now = emoteMoments(view);
  const first = d.noticed === null;
  const seen = (d.noticed ??= new Set());
  const fresh = now.filter(({ key }) => !seen.has(key));
  for (const { key } of fresh) seen.add(key);
  const last = fresh.at(-1);
  return last && (!first || last.event === 'start') ? last.event : null;
}

/** Holds (or renews) this driver's lease on the match's bot seat; false when another driver has it. */
async function holdLease(matchId: string, d: Driver): Promise<boolean> {
  if (released) return false;
  const key = `${LEASE_PREFIX}${matchId}`;
  if (d.lease) return extendLock(key, d.lease, LEASE_MS);
  const lock = await acquireLock(key, LEASE_MS);
  const token = lock.acquired && lock.token ? lock.token : null;
  // Let go while the lease was on its way: the seat already belongs to whoever takes it next.
  if (token && released) {
    await releaseLock(key, token);
    return false;
  }
  d.lease = token;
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
  const asked = new Map(content.mcqs.map((q) => [q.id, q]));
  return {
    leans,
    tempo: tempoOf(botUserId),
    crowd: new Map([...items.values()].map((i) => {
      const q = asked.get(i.itemId);
      // The crowd is counted in the stored order; this match shows its own.
      const shares = i.options && q ? optionOrder(q).map((from) => i.options![from]) : i.options;
      return [i.itemId, { options: shares ?? labelCrowd(i.difficulty, q?.correctIndex ?? 0), ...(i.guess ? { guess: i.guess } : {}) }];
    })),
  };
}

/** Drives the bot's seat until the match ends, while this process holds the seat's lease. */
export function startZoneMatchBot(io: QuizballServer, matchId: string, botUserId: string): void {
  if (released) {
    io.serverSideEmit('zone:bots_released', [{ matchId, botUserId }]);
    return;
  }
  if (drivers.has(matchId)) return;
  const d: Driver = { botUserId, running: null, timer: null, lease: null, planned: new Map(), startedAt: Date.now(), play: null, mind: null, noticed: null };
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
      const [{ roomService }, { roomRealtimeService }, { matchEmotesRealtimeService }, { roomSignalsService }] = await Promise.all([
        import('../../room.service.js'),
        import('../../../../realtime/services/room-realtime.service.js'),
        import('../../../../realtime/services/match-emotes-realtime.service.js'),
        import('../../../../realtime/services/room-signals.service.js'),
      ]);
      const snap = await roomService.snapshot(matchId, botUserId);
      const view = (snap?.view ?? null) as ZoneMatchView | null;
      if (snap && snap.status !== 'cancelled' && (view?.phase === 'match' || view?.phase === 'over')) {
        const event = newMoment(view, d);
        const asked = view.match.mcq?.key;
        const stillThinking = async () => {
          const now = (await roomService.snapshot(matchId, botUserId))?.view as ZoneMatchView | null | undefined;
          return now?.phase === 'match' && now.match.battleStep === 'mcq' && now.match.mcq?.key === asked && !now.opponentAnswered;
        };
        if (event) void matchEmotesRealtimeService.botSays(io, { source: 'room', matchId }, botUserId, event, event === 'rivalThinking' ? stillThinking : undefined);
      }
      if (!snap || snap.status === 'completed' || snap.status === 'cancelled') return stop();
      if (snap.status === 'active' && view) {
        // The snapshot above already holds the content of a live match; reading its half megabyte back on every step flooded the database link.
        const content = (roomService.liveContent(matchId) ?? await roomRepo.getContent(undefined, matchId)) as ZoneMatchContent | null;
        const cmd = content ? decide(view, content, d, Date.now(), d.play ??= await playOf(matchId, botUserId), d.mind ??= await mindOf(content, botUserId)) : null;
        fidget(view, d, Date.now(), (signal) => roomSignalsService.say(io, matchId, botUserId, signal));
        // The reads above can be slow: the move goes in only while this driver still holds the seat.
        if (cmd && !(await holdLease(matchId, d))) {
          d.lease = null;
          return stop();
        }
        if (cmd) {
          const { result, effects, told } = await roomService.command(matchId, botUserId, randomUUID(), cmd, performance.now());
          if (result.ok) roomSignalsService.taken(io, matchId, botUserId, cmd, told);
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
    if (drivers.get(matchId) === d) d.timer = setTimeout(run, woken ? 0 : nextStepMs(d.planned.values(), Date.now()));
    woken = false;
  };
  let woken = false;
  const run = () => { d.running = step().finally(() => { d.running = null; }); };
  d.wake = () => {
    if (d.running) { woken = true; return; }
    if (d.timer) clearTimeout(d.timer);
    d.timer = setTimeout(run, 0);
  };
  d.timer = setTimeout(run, TICK_MS);
  logger.info({ matchId, botUserId }, 'Zone bot driver started');
}

/** The rival asked to move on: the bot sees it at once, like anyone looking at the screen (only when it is driven here). */
export function wakeZoneMatchBot(matchId: string): void {
  drivers.get(matchId)?.wake?.();
}

/** Another server let go of these seats: whoever gets the lease plays on. */
export function takeOverZoneMatchBots(io: QuizballServer, seats: Array<{ matchId: string; botUserId: string }>): void {
  for (const seat of seats) startZoneMatchBot(io, seat.matchId, seat.botUserId);
}

/**
 * A stopping server lets its bot seats go, so another one can play on at once instead of after the lease and a sweep.
 * Each is announced as soon as it is free: one stuck step does not hold up the others.
 */
export async function releaseZoneMatchBots(announce: (seat: { matchId: string; botUserId: string }) => void): Promise<number> {
  released = true;
  const held = [...drivers].map(([matchId, d]) => ({ matchId, botUserId: d.botUserId, d }));
  drivers.clear();
  await Promise.allSettled(held.map(async ({ matchId, botUserId, d }) => {
    if (d.timer) clearTimeout(d.timer);
    // A step that ends now forgets its lease without giving it back.
    const held = d.lease;
    await d.running;
    const lease = d.lease ?? held;
    d.lease = null;
    if (lease) await releaseLock(`${LEASE_PREFIX}${matchId}`, lease);
    announce({ matchId, botUserId });
  }));
  return held.length;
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
  if (!redis?.isOpen || isRetired()) return 0;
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
export const zoneBotInternals = { decide, fidget, mindOf, nextStepMs, takeSeatsAgain: () => { released = false; } };
