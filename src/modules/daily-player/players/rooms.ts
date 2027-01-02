import { activeArabicVersion, arabicIndex } from '../../footballers/footballers.arabic.js';
import { activeGreekVersion, greekIndex } from '../../footballers/footballers.greek.js';
import { activeRussianVersion, russianIndex } from '../../footballers/footballers.russian.js';
import { ONLINE_GAMES, ONLINE_TABLES } from '../../online/online.registry.js';
import { trebleBotPolicy } from '../../room/games/football-treble/football-treble.bot.js';
import { trebleRoomEngine, type TrebleContent } from '../../room/games/football-treble/football-treble.room.js';
import { packFaults } from '../../room/games/zone-match/zone-match.pack-check.js';
import { zoneBotInternals } from '../../room/games/zone-match/zone-match.bot.js';
import type { ZoneMatchContent, ZoneMatchView } from '../../room/games/zone-match/zone-match.engine.js';
import { ZONE_MATCH_DRAFT_VERSION, zoneMatchRoomEngine } from '../../room/games/zone-match/zone-match.room.js';
import { withBots } from '../../room/kit/with-bots.js';
import type { AnyRoomEngine, RoomEngineState, RoomPoolPick, RoomStartContext } from '../../room/room.engine.js';
import { roomRepo } from '../../room/room.repo.js';
import type { RoomGameId } from '../../room/room.types.js';
import type { GamePlayer, Sheet, Unit } from '../daily-player.sheet.js';
import { compareScreens, inLettersOf, LOCALES, type Locale } from '../daily-player.texts.js';

export const pickFor = (game: RoomGameId): RoomPoolPick => (wanted, tag, opts) =>
  roomRepo.pickPool(game, [], wanted, tag ?? null, opts?.audience ?? null, opts?.categories ?? null, opts?.source ?? 'pool');

/** Every deadline of a match one after the other: more than any real match has, so only a stuck one gets there. */
const MOST_STEPS = 20_000;
/** The names a match freezes, in memory before it starts (the game refuses to load them once it runs). */
async function frozenNames(): Promise<Pick<RoomStartContext, 'russianVersion' | 'greekVersion' | 'arabicVersion'>> {
  const [russianVersion, greekVersion, arabicVersion] = await Promise.all([activeRussianVersion(), activeGreekVersion(), activeArabicVersion()]);
  if (russianVersion) await russianIndex(russianVersion);
  if (greekVersion) await greekIndex(greekVersion);
  if (arabicVersion) await arabicIndex(arabicVersion);
  return { russianVersion, greekVersion, arabicVersion };
}
/** Matches of every online game a day. */
const MATCHES = 2;
const START = Date.parse('2026-01-01T12:00:00Z');

/** Everybody's screen in every language. */
function checkScreens(sheet: Sheet, piece: string, engine: AnyRoomEngine, state: RoomEngineState, content: unknown): void {
  sheet.readIn.add('en');
  const english = engine.view(state as never, content as never, 0, 'en');
  for (const locale of LOCALES.slice(1)) compareScreens(sheet, piece, english, engine.view(state as never, content as never, 0, locale), locale);
}

interface Room { id: string; name: string; covers: readonly string[]; game: RoomGameId; engine: AnyRoomEngine; options: unknown; seats: number }

/** Football Treble with computer players only: the online table of the site closes when no person is left at it. */
export const trebleTable = withBots(trebleRoomEngine, trebleBotPolicy) as unknown as AnyRoomEngine;
/** A Treble table is dealt wholly in one language; every table takes the next one, so each language has its turn. */
function trebleLanguage(today: string, n: number): Locale {
  return LOCALES[(Math.round(Date.parse(`${today}T00:00:00Z`) / 86_400_000) * MATCHES + n) % LOCALES.length]!;
}

/** One match between computer players, dealt for people of every language (or of one), from the first whistle to the last. */
function matchUnit(room: Room, n: number, only?: Locale): Unit {
  let dealt: Promise<{ itemIds: string[]; content: unknown } | null> | null = null;
  return {
    day: null, id: `match ${n + 1}${only ? ` (${only})` : ''}`,
    async play(sheet) {
      const { engine } = room;
      const languages: readonly Locale[] = only ? [only] : LOCALES;
      dealt ??= engine.deal(pickFor(room.game), room.options as never, room.seats, { locales: [...languages], unknownLocale: false, ranked: true });
      const pack = await dealt.catch((error: unknown) => { dealt = null; throw error; });
      if (pack === null) dealt = null;
      if (!sheet.check(pack !== null, 'missing', 'the match', 'the stock cannot fill one match')) return;
      const parsed = engine.parseContent(pack!.content);
      if (!sheet.check(parsed !== null, 'broken', 'the match', 'the game cannot read what it dealt itself')) return;
      const seats = Array.from({ length: room.seats }, (_, i) => i);
      const context: RoomStartContext = { locales: seats.map((i) => languages[i % languages.length]!), ...await frozenNames(), hostSeat: 0,
        bots: seats.map(() => true), botSkill: seats.map((i) => (i % 2 ? 0.9 : 0.5)) };
      const first = engine.hydrate ? await engine.hydrate(parsed as never, null) : parsed;
      let state = engine.start(room.seats, first as never, START, context) as RoomEngineState;
      const content = engine.hydrate ? await engine.hydrate(first as never, state as never) : first;
      const screens = (piece: string) => { if (!only) checkScreens(sheet, piece, engine, state, content); };
      if (only) for (const card of cardsOf(content)) sheet.check(inLettersOf(card.prompt.en, only), 'text_english', `question "${card.prompt.en}"`, `on a table in ${only}`);
      screens('on the screen');
      let steps = 0;
      const looks = new Set<string>();
      for (; steps < MOST_STEPS && engine.terminal(state as never) === null; steps += 1) {
        if (!Number.isFinite(state.deadline)) break;
        const next = engine.tick(state as never, content as never, state.deadline) as RoomEngineState;
        if (next === state) break;
        state = next;
        // Not every step: a new question is about every tenth, and the texts of one screen are the same till then.
        if (steps % 10 === 0 && looks.size < 40) { const look = JSON.stringify(engine.view(state as never, content as never, 0, 'en')).slice(0, 4_000); if (!looks.has(look)) { looks.add(look); screens('on the screen'); } }
      }
      const end = engine.terminal(state as never);
      if (sheet.check(end === 'completed', 'cannot_finish', 'the match', `it stopped after ${steps} steps (${end ?? 'still running'})`) && only) sheet.playedIn.add(only);
      const played = engine.participation?.(state as never);
      // Strong and ordinary computer players answer from the stored answers: nobody ever right means the answers are not read.
      if (end === 'completed' && played) sheet.check(played.some((p) => p.scored), 'refused', 'the match', 'computer players who know the answers got nothing right in the whole match');
      screens('on the screen');
    },
  };
}
const cardsOf = (content: unknown) => { const { pack } = content as TrebleContent; return [...pack.challenges, ...pack.scouting]; };

const TITLES: Partial<Record<RoomGameId, [string, readonly string[]]>> = {
  tenable: ['Top 10 (online)', ['tenable']], shared_player: ['Played for Both (online)', ['shared-player']], draft: ['Football Draft (online)', ['football-draft']],
  darts501: ['Darts 501 (online)', ['football-darts-501']], aproximado: ['Aproximado (online)', ['aproximado', 'daily-statSniper']], minuto: ['Minuto (online)', ['minuto']],
  buscaminas: ['Minesweeper (online)', ['buscaminas']], dato_falso: ['Dato Falso (online)', ['dato-falso-futbolero']], name_chain: ['Name Chain (online)', ['name-chain']],
  conexiones: ['Conexiones (online)', ['conexiones-futboleras']], football_race: ['Horserace (online)', ['football-horserace']], pistas: ['Who Am I (online)', ['pistas']],
  countdown: ['Countdown (online)', ['daily-countdown']], career_path: ['Career Path (online)', ['daily-careerPath']], football_treble: ['Football Treble', ['football-treble']],
};
/** Last Answer Standing is off the Play page. */
export const ROOMS_LEFT_OUT: ReadonlySet<string> = new Set(['ultimo']);

const rooms: Room[] = [
  ...Object.values(ONLINE_GAMES).filter((g) => !ROOMS_LEFT_OUT.has(g.game)).map((g) => ({ game: g.game, engine: g.engine, options: g.options, seats: 2 })),
  ...Object.values(ONLINE_TABLES).map((t) => ({ game: t.game, engine: t.game === 'football_treble' ? trebleTable : t.engine, options: t.options, seats: t.seats })),
].map((r) => ({ ...r, id: `online-${r.game.replace(/_/g, '-')}`, name: TITLES[r.game]?.[0] ?? `${r.game} (online)`, covers: TITLES[r.game]?.[1] ?? [] }));

export const ROOM_PLAYERS: readonly GamePlayer[] = rooms.map((room) => ({
  id: room.id, name: room.name, covers: room.covers,
  units: async (ctx) => Array.from({ length: MATCHES }, (_, n) => matchUnit(room, n, room.game === 'football_treble' ? trebleLanguage(ctx.today, n) : undefined)),
}));

// ── Kick Off ──

const zone = zoneMatchRoomEngine as unknown as AnyRoomEngine;
type Driver = Parameters<typeof zoneBotInternals.decide>[2];

/** The computer players throw dice with Math.random: seeded, a second try is the same match. Only for code that awaits nothing. */
function sameDice<T>(rand: () => number, play: () => T): T {
  const real = Math.random;
  Math.random = rand;
  try { return play(); } finally { Math.random = real; }
}

function kickOffMatch(n: number, rand: () => () => number): Unit {
  let dealt: ReturnType<AnyRoomEngine['deal']> | null = null;
  return {
    day: null, id: `match ${n + 1}`,
    async play(sheet) {
      dealt ??= zone.deal(pickFor('zone_match'), null as never, 2, { locales: [...LOCALES], unknownLocale: false, maxVersion: ZONE_MATCH_DRAFT_VERSION });
      const pack = await dealt.catch((error: unknown) => { dealt = null; throw error; });
      if (!sheet.check(pack !== null, 'missing', 'the match', 'the stock cannot fill one match')) return;
      const content = zone.parseContent(pack!.content) as ZoneMatchContent | null;
      if (!sheet.check(content !== null, 'broken', 'the match', 'the game cannot read what it dealt itself')) return;
      const wrong = packFaults(content!, content!.draft ? 'draft' : 'random');
      sheet.check(wrong.length === 0, 'bad_numbers', 'the dealt questions', wrong.join('; '));
      sameDice(rand(), () => {
        let state = zone.start(2, content as never, START) as RoomEngineState;
        const drivers = [0, 1].map(() => ({ planned: new Map<string, number>() }) as unknown as Driver);
        let now = START;
        let refused = 0;
        let steps = 0;
        for (; steps < MOST_STEPS && zone.terminal(state as never) === null; steps += 1) {
          for (const seat of [0, 1]) {
            const view = zone.view(state as never, content as never, seat, 'en') as ZoneMatchView;
            const command = zoneBotInternals.decide(view, content!, drivers[seat]!, now);
            if (!command) continue;
            const said = zone.apply(state as never, content as never, seat, command as never, now);
            state = said.state as RoomEngineState;
            if (said.error && command.type !== 'card') refused += 1;
          }
          const planned = drivers.flatMap((d) => [...(d as unknown as { planned: Map<string, number> }).planned.values()]).filter((at) => at > now);
          now = Math.max(now + 20, Math.min(now + 500, ...planned, Number.isFinite(state.deadline) ? state.deadline : Infinity));
          state = zone.tick(state as never, content as never, now) as RoomEngineState;
          if (steps % 400 === 0) checkScreens(sheet, 'on the screen', zone, state, content);
        }
        sheet.check(zone.terminal(state as never) === 'completed', 'cannot_finish', 'the match', `it stopped after ${steps} steps, ${Math.round((now - START) / 60_000)} minutes of play`);
        sheet.check(refused === 0, 'refused', 'moves', `${refused} allowed moves were refused`);
        const played = zone.participation?.(state as never) ?? [];
        sheet.check(played.some((p) => p.scored), 'refused', 'the match', 'nobody got a question right');
      });
    },
  };
}

export const kickOff: GamePlayer = {
  id: 'kick-off', name: 'Kick Off', covers: ['match', 'friendly', 'zone-match', 'ranked'],
  units: async (ctx) => Array.from({ length: MATCHES }, (_, n) => kickOffMatch(n, () => ctx.rand(`kick-off ${n}`))),
};
