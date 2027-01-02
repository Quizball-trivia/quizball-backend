/**
 * Seeds the private room-game pool (room_pool) for one game. Dry run unless --write.
 *
 *   npx tsx scripts/room-seed-pool.ts --game aproximado --file <pool.json> --target local|staging|production [--write]
 *
 * <pool.json> is {game, items: [{item_id, difficulty, fingerprint, payload, tags?}]}, produced by the game's private
 * generator (~/dev/quizball-private/…), which keeps the pool disjoint from the daily. Every payload is validated
 * against the game's schema. A "played for both" pool belongs to one footballer release, which must already be seeded
 * (scripts/wordgames-seed-release.ts); pairs of any other release are switched off. Prints counts only, never a value.
 * Kick Off (zone_match) also needs --manifest (the assembler's). A question goes live only when two AI models of different families agreed with it as it is now, or a
 * person kept it (content_checks, loaded first with scripts/content-checks-load.ts; content-checks.ts loadable). An unchecked
 * new one goes in switched off, an unchecked rewrite is switched off. Release order: docs/KICKOFF-CONTENT-RELEASE.md.
 */
import 'dotenv/config';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import postgres from 'postgres';
import { z } from 'zod';
import { languageGaps } from '../src/modules/room/room.languages.js';
import { choicesOf, contentHash, CORRECTED, heldElsewhere, isOldText, keepsLive, kickOffPoolId, kickOffStatPoolId, loadable, ZONE_PUBLISH_LOCK } from '../src/modules/room/content-checks.js';
import { aproximadoItemSchema, ROOM_GAMES, ROOM_PACK_WANTED, type RoomGameId } from '../src/modules/room/room.types.js';
import { FACE_TAG, OBJECT_TAG } from '../src/modules/room/games/codenames/codenames.room.js';
import { BOARD_FACES, BOARD_SIZE, codenamesCardSchema } from '../src/modules/room/games/codenames/codenames.rules.js';
import { DATO_FALSO_CONTENT_LOCK, DF_PACK_WANTED, dfCardSchema, dfPlayerKeys } from '../src/modules/room/games/dato-falso/dato-falso.rules.js';
import { CX_MATCH_ORDER } from '../src/modules/room/games/conexiones/conexiones.engine.js';
import { ZONE_DRAFT_MIN, zoneMcqPoolItemSchema, zoneStatPoolItemSchema } from '../src/modules/room/games/zone-match/zone-match.engine.js';
import { ZONE_MCQS_WANTED, ZONE_STATS_PER_CATEGORY } from '../src/modules/room/games/zone-match/zone-match.room.js';
import { MATCH_PER_CATEGORY, ZONE_PICKABLE_MIN, ZONE_PICKABLE_STATS_MIN } from '../src/modules/room/games/zone-match/zone-match.categories.js';
import { CONEXIONES_CONTENT_LOCK, cxBoardSchema } from '../src/modules/room/games/conexiones/conexiones.rules.js';
import { refuseOverlap, requireApproved, writeLedger } from '../src/modules/conexiones/conexiones.seed.js';
import { nameChainItemSchema } from '../src/modules/room/games/name-chain/name-chain.room.js';
import { checkPairs } from '../src/modules/room/games/shared-player/official.js';
import { sharedPlayerItemSchema } from '../src/modules/room/games/shared-player/shared-player.engine.js';
import { SHARED_PLAYER_DIFFICULTIES, SHARED_PLAYER_SCOPES } from '../src/modules/room/games/shared-player/shared-player.room.js';
import { ofCountryDays } from '../src/modules/daily/daily.countries.table.js';
import { resolvePistasSeedTarget, SEED_TARGETS, type PistasSeedTarget } from '../src/modules/pistas/pistas.seed.js';
import { clubPairKey, WORDGAMES_CONTENT_LOCK } from '../src/modules/wordgame-daily/wordgame-daily.seed.js';
import { stopOnBrokenWords } from '../src/modules/questions/check-words.js';

const rowSchema = z.object({
  item_id: z.string().min(1).max(64),
  difficulty: z.enum(['easy', 'medium', 'hard']),
  fingerprint: z.string().min(8).max(64),
  payload: z.record(z.unknown()),
  tags: z.array(z.string().min(1).max(16)).max(8).default([]),
}).strict();
type Text = Partial<Record<string, string>>;
/** Kick Off: more live questions than this going away in one load needs --allow-shrink. */
const MAX_SHRINK = 100;
class DryRun extends Error {}  // message: the counts, as JSON
interface CheckRow { item_id: string; checker: string; content_hash: string; verdict: string; review_run: string | null; checked_at: Date }
interface Done { inserted: number; updated: number; enabled: Record<string, number>; retired: number; notCheckedByTwo?: number; leftOff?: number; retiredOld?: number; dryRun?: true }
const SEED_BATCH = 300;
/** Kick Off: what the private assembler says it built (kickoff/assemble.py writes it next to the pool file). */
const manifestSchema = z.object({
  game: z.literal('zone_match'), sha256: z.string().regex(/^[0-9a-f]{64}$/), items: z.number().int(), mcq: z.number().int(), stat: z.number().int(),
  categories: z.array(z.string().min(1)).min(1), inputs: z.array(z.string().regex(/^\S+ [0-9a-f]{64}$/)).min(1),
}).strict();
const fileSchema = z.object({ game: z.enum(ROOM_GAMES), items: z.array(rowSchema).min(1) }).strict();
/** Games whose pool belongs to one footballer release (seeded first with wordgames-seed-release). */
const RELEASE_GAMES: ReadonlySet<RoomGameId> = new Set(['shared_player', 'name_chain']);
/** A scope must hold this many times a match's pairs of a difficulty, or a group meets the same pairs at once. */
const SCOPE_DEPTH = 2;

interface GameSeed {
  /** The payload schema, or one per item when a game's pool mixes kinds (picked by the row's tags). */
  item: z.ZodTypeAny | ((tags: string[]) => z.ZodTypeAny);
  /** What one match deals per difficulty, per tag ('' = the whole pool). */
  needs: Array<{ tag: string; difficulty: string; n: number }>;
}
const GAME_SEEDS: Partial<Record<RoomGameId, GameSeed>> = {
  aproximado: { item: aproximadoItemSchema, needs: Object.entries(ROOM_PACK_WANTED).map(([difficulty, n]) => ({ tag: '', difficulty, n })) },
  shared_player: {
    item: sharedPlayerItemSchema,
    // Every scope offers every difficulty, so each needs enough pairs for more than one match of a single difficulty.
    needs: SHARED_PLAYER_SCOPES.flatMap((tag) => SHARED_PLAYER_DIFFICULTIES.map((difficulty) => ({ tag, difficulty, n: 10 * SCOPE_DEPTH }))),
  },
  // The name chain has no questions: its one item says which release the matches are played on.
  name_chain: { item: nameChainItemSchema, needs: [{ tag: '', difficulty: 'easy', n: 1 }] },
  // One item per picture card; a board takes 6 caricatures and 14 other cards, so the pool needs several boards of each.
  codenames: { item: codenamesCardSchema, needs: [{ tag: FACE_TAG, difficulty: 'easy', n: BOARD_FACES * 4 }, { tag: OBJECT_TAG, difficulty: 'easy', n: (BOARD_SIZE - BOARD_FACES) * 4 }] },
  // A match deals 3/4/3 and draws twice that to keep one card per footballer; several matches' worth before repeats.
  dato_falso: { item: dfCardSchema, needs: Object.entries(DF_PACK_WANTED).map(([difficulty, n]) => ({ tag: '', difficulty, n: n * 4 })) },
  conexiones: { item: cxBoardSchema, needs: (['easy', 'medium', 'hard'] as const).map((difficulty) => ({ tag: '', difficulty, n: CX_MATCH_ORDER.filter((d) => d === difficulty).length * 4 })) },
  // Zone match's private pool holds two kinds: the ranked MCQs (tag mcq, category embedded) and the number questions
  // (tag stat, each about its own category). Both are dealt per category: the per-category floors are checked below.
  zone_match: {
    item: (tags) => (tags.includes('mcq') ? zoneMcqPoolItemSchema : zoneStatPoolItemSchema),
    needs: Object.keys(ZONE_MCQS_WANTED).flatMap((difficulty) => [{ tag: 'stat', difficulty, n: 40 }, { tag: 'mcq', difficulty, n: 40 }]),
  },
};

function parseArgs(argv: string[]) {
  const args: { game?: RoomGameId; file?: string; manifest?: string; approved?: string; target?: PistasSeedTarget; write: boolean; allowShrink: boolean } = { write: false, allowShrink: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => (arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : argv[++i]);
    if (arg === '--write') args.write = true;
    else if (arg === '--allow-shrink') args.allowShrink = true;
    else if (arg.startsWith('--game')) {
      const game = value();
      if (!ROOM_GAMES.includes(game as RoomGameId)) throw new Error(`--game must be one of ${ROOM_GAMES.join(', ')}`);
      args.game = game as RoomGameId;
    } else if (arg.startsWith('--file')) args.file = value();
    else if (arg.startsWith('--manifest')) args.manifest = value();
    else if (arg.startsWith('--approved')) args.approved = value();
    else if (arg.startsWith('--target')) {
      const target = value();
      if (!SEED_TARGETS.includes(target as PistasSeedTarget)) throw new Error('--target must be local, staging or production');
      args.target = target as PistasSeedTarget;
    } else throw new Error(`Unknown argument ${arg}`);
  }
  return args;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const target = resolvePistasSeedTarget(process.env.DATABASE_URL, args.target);
  if (!args.game) throw new Error('--game is required');
  if (!args.file) throw new Error('--file <pool.json> is required');
  await stopOnBrokenWords(target, args.file);
  let raw: unknown;
  let bytes: Buffer;
  try {
    bytes = readFileSync(resolve(args.file));
    raw = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error(`${args.file}: unreadable or not JSON`);
  }
  const parsed = fileSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`Invalid pool: ${parsed.error.issues.slice(0, 5).map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`);
  if (parsed.data.game !== args.game) throw new Error(`File is for ${parsed.data.game}, not ${args.game}`);
  let rows = parsed.data.items;
  const seed = GAME_SEEDS[args.game];
  if (!seed) throw new Error(`${args.game} has no pool to seed`);
  const schemaOf = (tags: string[]) => (typeof seed.item === 'function' ? seed.item(tags) : seed.item);
  const badPayloads = rows.filter((r) => !schemaOf(r.tags).safeParse(r.payload).success).length;
  if (badPayloads > 0) throw new Error(`${badPayloads} items do not match the ${args.game} item schema`);
  // Owner's rule: a question and its answers are written in every language the game is played in, or not loaded at all.
  if (args.game === 'zone_match') {
    // The assembler's manifest: this very file (its hash), and the counts and categories it was built with. A file cut
    // short or edited after the build, or a build that lost an input, does not match it.
    if (!args.manifest) throw new Error('--manifest <manifest.json> (written by the assembler next to the pool) is required for Kick Off');
    const manifest = manifestSchema.parse(JSON.parse(readFileSync(resolve(args.manifest), 'utf8')));
    const mcqs = rows.filter((r) => r.tags.includes('mcq')).length;
    const categories = [...new Set(rows.map((r) => String((r.payload.category as { id?: unknown } | undefined)?.id ?? '')))].sort();
    const mismatch = [
      manifest.sha256 !== createHash('sha256').update(bytes).digest('hex') && 'file hash',
      manifest.items !== rows.length && 'items', manifest.mcq !== mcqs && 'four-option count', manifest.stat !== rows.length - mcqs && 'number count',
      JSON.stringify([...manifest.categories].sort()) !== JSON.stringify(categories) && 'categories',
    ].filter(Boolean);
    if (mismatch.length) throw new Error(`The pool file does not match its manifest (${mismatch.join(', ')}); nothing written`);
    console.log(`Manifest: ${manifest.items} questions in ${manifest.categories.length} categories, built from ${manifest.inputs.join('; ')}`);
    // One kind each: a row tagged both would count twice toward the per-category floors.
    const kinds = rows.filter((r) => r.tags.filter((t) => t === 'mcq' || t === 'stat').length !== 1).length;
    if (kinds > 0) throw new Error(`${kinds} items are not tagged exactly one of mcq / stat`);
    // The file is the whole pool: what is live and not in it is switched off below. A file of one kind would empty the other.
    if (!rows.some((r) => r.tags.includes('mcq')) || !rows.some((r) => r.tags.includes('stat'))) throw new Error('A Kick Off file is the whole pool: it must hold both four-option (mcq) and number (stat) questions');
    const gaps = rows.flatMap((r) => {
      const p = r.payload as { prompt: Text; options?: Text[]; unit?: Text; category: { name?: Text } };
      const found = [...languageGaps({ sentences: [p.prompt], options: p.options, optional: p.unit ? [p.unit] : [] }), ...languageGaps({ sentences: p.category.name ? [p.category.name] : [] })];
      return found.length > 0 ? [`${r.item_id}: ${found.join('; ')}`] : [];
    });
    if (gaps.length > 0) throw new Error(`${gaps.length} questions are not in every language: ${gaps.slice(0, 5).join(' | ')}`);
  }
  const releases = [...new Set(rows.map((r) => r.payload.release).filter((release): release is string => typeof release === 'string'))];
  const ofRelease = RELEASE_GAMES.has(args.game);
  if (ofRelease && releases.length !== 1) throw new Error(`A ${args.game} pool must be of one release (found ${releases.length})`);
  for (const [field, pick] of [['item_id', (r: typeof rows[number]) => r.item_id], ['fingerprint', (r: typeof rows[number]) => r.fingerprint]] as const) {
    if (new Set(rows.map(pick)).size !== rows.length) throw new Error(`Duplicate ${field} in the pool`);
  }
  if (rows.some((r) => r.payload.id !== r.item_id)) throw new Error('payload.id must equal item_id');
  if ((args.game === 'dato_falso' || args.game === 'conexiones') && rows.some((r) => r.payload.difficulty !== r.difficulty)) throw new Error('payload.difficulty must equal difficulty');
  // Conexiones boards go in only as the fact-check approved them.
  if (args.game === 'conexiones') requireApproved(rows.map((r) => cxBoardSchema.parse(r.payload)), args.approved);
  const counts = rows.reduce<Record<string, number>>((acc, r) => ({ ...acc, [r.difficulty]: (acc[r.difficulty] ?? 0) + 1 }), {});
  console.log(`${args.game} room pool: ${rows.length} items ${JSON.stringify(counts)} -> ${target.label}`);
  // A pool short of what a match deals would fail at the first start. A game of several kinds (tags) may seed them
  // in separate files: only the kinds this file brings are checked, the others must already be in the pool.
  const inFile = (need: GameSeed['needs'][number]) => rows.filter((r) => r.difficulty === need.difficulty && (!need.tag || r.tags.includes(need.tag))).length;
  const tagsInFile = new Set(rows.flatMap((r) => r.tags));
  for (const need of seed.needs) {
    if (need.tag && !tagsInFile.has(need.tag)) {
      console.log(`Note: no ${need.tag} items in this file — the pool must already hold them.`);
      continue;
    }
    if (inFile(need) < need.n) throw new Error(`Pool needs at least ${need.n} ${need.difficulty} items${need.tag ? ` tagged ${need.tag}` : ''} (has ${inFile(need)})`);
  }
  // Kick Off's file is the whole pool: its dry run does the whole load in a transaction and rolls it back, so it shows
  // what would go off before anything does.
  if (!args.write && args.game !== 'zone_match') {
    console.log('Dry run: nothing written (add --write).');
    return;
  }
  const sql = postgres(process.env.DATABASE_URL!, {
    max: 1, prepare: false, connect_timeout: 15, onnotice: () => undefined, ssl: target.kind === 'local' ? false : 'require',
  });
  try {
    const result: Done = await sql.begin(async (t): Promise<Done> => {
      const tx = t as unknown as typeof sql;
      await tx`SET LOCAL statement_timeout = '120s'`;
      await tx`SET LOCAL idle_in_transaction_session_timeout = '120s'`;
      // What the change log (content_changes) says about this load.
      await tx`SELECT set_config('quizball.content_reason', 'Content load', true)`;
      if (ofRelease) {
        // The dailies' seed takes the same lock: the daily / room overlap check cannot be raced.
        await tx`SELECT pg_advisory_xact_lock(hashtext(${WORDGAMES_CONTENT_LOCK}))`;
        if (args.game === 'shared_player') {
          await checkPairs(tx, rows.map(r => sharedPlayerItemSchema.parse(r.payload)));
          // By id and by the two clubs: the same pair under another id would leak just the same.
          const clubs = rows.flatMap((r) => {
            const { a, b } = r.payload as { a?: { key?: unknown }; b?: { key?: unknown } };
            return typeof a?.key === 'string' && typeof b?.key === 'string' ? [clubPairKey(a.key, b.key)] : [];
          });
          const countries = await ofCountryDays(tx, () => tx<Array<{ pair: unknown }>>`
            SELECT jsonb_array_elements(content->'pairs')->'pair' AS pair FROM daily_country_days WHERE game = 'shared-player'
            -- The world's day they stood in, once that was changed: a run begun before still asks those.
            UNION ALL SELECT jsonb_array_elements(content->'beside'->'pairs') FROM daily_country_days WHERE game = 'shared-player'`);
          const [{ n: inDaily }] = await tx<Array<{ n: number }>>`
            SELECT count(*)::int AS n FROM (SELECT jsonb_array_elements(pairs->'pairs') AS pair FROM shared_player_days UNION ALL SELECT jsonb_array_elements(${tx.json(countries.map((c) => c.pair) as never)}::jsonb)) AS p
            WHERE p.pair->>'id' = ANY(${tx.array(rows.map((r) => r.item_id))}::text[])
               OR least(p.pair->'a'->>'key', p.pair->'b'->>'key') || '|' || greatest(p.pair->'a'->>'key', p.pair->'b'->>'key') = ANY(${tx.array(clubs)}::text[])`;
          if (inDaily > 0) throw new Error(`${inDaily} room pair(s) are also daily pairs; refused (a room reveal would hand out a daily answer)`);
        }
        const [release] = await tx<Array<{ id: string }>>`SELECT id FROM wordgame_releases WHERE id = ${releases[0]}`;
        if (!release) throw new Error(`Footballer release ${releases[0]} is not seeded here; run wordgames-seed-release first`);
        // Every accepted footballer must be one the release knows, or a right answer could never be named.
        const accepted = [...new Set(rows.flatMap((r) => (Array.isArray(r.payload.accepted) ? (r.payload.accepted as string[]) : [])))];
        let unknown = 0;
        for (let i = 0; i < accepted.length; i += 5_000) {
          const [{ n }] = await tx<Array<{ n: number }>>`
            SELECT count(*)::int AS n FROM unnest(${tx.array(accepted.slice(i, i + 5_000))}::text[]) AS a(pid)
            WHERE NOT EXISTS (SELECT 1 FROM wordgame_players p WHERE p.release_id = ${releases[0]} AND p.pid = a.pid)`;
          unknown += n;
        }
        if (unknown > 0) throw new Error(`${unknown} accepted footballers are not in release ${releases[0]}; nothing written`);
      }
      if (args.game === 'dato_falso') {
        // The days' seed takes the same lock. A footballer is on one side only, by id and by name, against everything
        // the dailies ever showed (corrected days included).
        await tx`SELECT pg_advisory_xact_lock(hashtext(${DATO_FALSO_CONTENT_LOCK}))`;
        const keys = rows.map((r) => dfPlayerKeys(dfCardSchema.parse(r.payload)));
        const [{ n: inDaily }] = await tx<Array<{ n: number }>>`
          SELECT count(*)::int AS n FROM dato_falso_ledger
          WHERE side = 'daily' AND (player_id = ANY(${tx.array(keys.map((k) => k.id))}::text[]) OR player_name = ANY(${tx.array(keys.map((k) => k.name))}::text[]))`;
        if (inDaily > 0) throw new Error(`${inDaily} daily card(s) are about footballers of this pool; refused (a room reveal would help with a daily)`);
        await tx`
          INSERT INTO dato_falso_ledger (side, card_id, player_id, player_name)
          SELECT 'room', * FROM unnest(${tx.array(rows.map((r) => r.item_id))}::text[], ${tx.array(keys.map((k) => k.id))}::text[], ${tx.array(keys.map((k) => k.name))}::text[])
          ON CONFLICT DO NOTHING`;
      }
      if (args.game === 'conexiones') {
        // The days' seed takes the same lock; no group may give away one the dailies ever showed.
        await tx`SELECT pg_advisory_xact_lock(hashtext(${CONEXIONES_CONTENT_LOCK}))`;
        const boards = rows.map((r) => cxBoardSchema.parse(r.payload));
        await refuseOverlap(tx, 'room', boards);
        await writeLedger(tx, 'room', boards.map((board) => ({ board })));
      }
      // A release that was switched off as a whole (a newer one replaced it) comes back whole when it is seeded again;
      // single items disabled by hand inside a live release stay disabled.
      const [{ retiredBefore }] = ofRelease
        ? await tx<Array<{ retiredBefore: boolean }>>`
            SELECT (count(*) > 0 AND count(*) FILTER (WHERE enabled) = 0) AS "retiredBefore"
            FROM room_pool WHERE game = ${args.game!} AND payload->>'release' = ${releases[0]}`
        : [{ retiredBefore: false }];
      // Kick Off: the file is the whole pool. Under the lock every Kick Off publisher takes before reading or writing
      // (the one-live-copy trigger takes it too): which questions may load on, word for word as they are in this file,
      // and what else is live gives way, unless a person kept it as it reads now or the daily check or the bank add (harness.bank-add.ts) put it in.
      let unchecked: string[] = [];
      // Kick Off: stored off only for want of agreement, nobody objecting: the daily check's to ask about (content_pending).
      let pending: Array<{ item_id: string; hash: string }> = [];
      let heldCount = 0;
      /** Rows of a file from before a correction, whose questions stay as the pool has them. */
      let leftAsTheyAre: string[] = [];
      let freed: string[] = [];
      let retiredOld = 0;
      let before: { live: Set<string>; playable: string[] } = { live: new Set(), playable: [] };
      if (args.game === 'zone_match') {
        // The daily check's lock order: shows, Weekend League, then publishing. Under them, what a show or a weekend holds
        // now (this file was built from an earlier export of that) stays off, as itself (zq-) or made into a number (zs-).
        await tx`SELECT pg_advisory_xact_lock(hashtext('harness_show_pack_build'))`;
        await tx`SELECT pg_advisory_xact_lock(hashtext('wl_content_allocation'))`;
        await tx`SELECT pg_advisory_xact_lock(hashtext(${ZONE_PUBLISH_LOCK}))`;
        const reserved = await heldElsewhere(tx as never, rows.map((r) => ({ item_id: r.item_id, prompt: r.payload.prompt })));
        const liveRows = await tx<Array<{ item_id: string; category: string | null; tags: string[] }>>`
          SELECT item_id, payload->'category'->>'id' AS category, tags FROM room_pool WHERE game = 'zone_match' AND enabled`;
        // The pool before number questions had a category ('numeric') dealt them to any category: there a category with
        // enough four-option questions was playable.
        const legacyNumbers = liveRows.filter((r) => r.tags.includes('numeric')).length >= ZONE_STATS_PER_CATEGORY;
        const perCategory = new Map<string, { mcq: number; stat: number }>();
        for (const r of liveRows) {
          if (!r.category) continue;
          const c = perCategory.get(r.category) ?? { mcq: 0, stat: 0 };
          if (r.tags.includes('mcq')) c.mcq += 1;
          if (r.tags.includes('stat')) c.stat += 1;
          perCategory.set(r.category, c);
        }
        before = {
          live: new Set(liveRows.map((r) => r.item_id)),
          playable: [...perCategory].filter(([, c]) => c.mcq >= MATCH_PER_CATEGORY && (c.stat >= ZONE_STATS_PER_CATEGORY || legacyNumbers)).map(([id]) => id),
        };
        const checks = await tx<CheckRow[]>`SELECT item_id, checker, content_hash, verdict, review_run, checked_at FROM content_checks WHERE game = 'zone_match'`;
        const byItem = new Map<string, CheckRow[]>();
        for (const c of checks) byItem.set(c.item_id, [...(byItem.get(c.item_id) ?? []), c]);
        // A question live now and unchanged stays unless a person said no or what let it in no longer does (keepsLive):
        // switching live questions off on objections is the daily check's alone, under its own daily limit. Anything new
        // or reworded needs two families' agreement as it reads in the file.
        const current = new Map((await tx<Array<{ item_id: string; payload: Record<string, unknown>; enabled: boolean }>>`
          SELECT item_id, payload, enabled FROM room_pool WHERE game = 'zone_match' AND item_id = ANY(${tx.array(rows.map((r) => r.item_id))}::text[])`).map((r) => [r.item_id, r]));
        // From before a correction of its question: the pool keeps what it has, on or off as it is.
        const banks = new Map((await tx<Array<{ item_id: string; prompt: unknown; options: Array<{ text?: unknown; is_correct?: boolean }> | null; corrected: boolean }>>`
          SELECT m.item_id, m.prompt, qp.payload->'options' AS options, EXISTS (SELECT 1 FROM content_changes c WHERE c.game = 'zone_match' AND c.item_id = m.item_id AND c.action = 'rewritten' AND starts_with(c.reason, ${CORRECTED})) AS corrected
            FROM (SELECT id, prompt, unnest(ARRAY[${kickOffPoolId(tx`id`)}, ${kickOffStatPoolId(tx`id`)}]) AS item_id FROM questions WHERE type = 'mcq_single' AND status = 'published') m
            JOIN question_payloads qp ON qp.question_id = m.id AND jsonb_typeof(qp.payload->'options') = 'array' WHERE m.item_id = ANY(${tx.array(rows.map((r) => r.item_id))}::text[])`).map((b) => [b.item_id, b]));
        const old = new Set(rows.filter((r) => {
          const [copy, b] = [current.get(r.item_id), banks.get(r.item_id)];
          if (!copy || !b?.options) return false;
          const right = b.options.findIndex((o) => o.is_correct);
          const number = String((b.options[right]?.text as Text | undefined)?.en ?? '').replace(/[^0-9.]/g, '');
          const bank = Array.isArray(copy.payload.options) ? { prompt: b.prompt, options: b.options.map((o) => o.text), correctIndex: right } : { prompt: b.prompt, value: number === '' ? NaN : Number(number) };
          return isOldText(r.payload, copy.payload, bank, b.corrected);
        }).map((r) => r.item_id));
        if (old.size > 0) console.log(`${old.size} question(s) of the file are older than a correction of the question bank: left as they are in the pool. Build the file anew.`);
        // But what a show or a weekend holds now goes off, however old its text in the file is. The corrected text stays.
        const heldOld = [...old].filter((id) => reserved.has(id));
        leftAsTheyAre = [...old].filter((id) => !reserved.has(id));
        heldCount += heldOld.length;
        if (heldOld.length > 0) await tx`UPDATE room_pool SET enabled = false, updated_at = now() WHERE game = 'zone_match' AND enabled AND item_id = ANY(${tx.array(heldOld)}::text[])`;
        const inFile = rows.map((r) => r.item_id);
        rows = rows.filter((r) => !old.has(r.item_id));
        for (const r of rows) {
          const hash = contentHash(r.payload);
          const kind = r.tags.includes('stat') ? 'stat' : 'mcq';
          const live = current.get(r.item_id);
          const mine = byItem.get(r.item_id) ?? [];
          // Taken by a show or a weekend since the file was built: off, and not the daily check's to bring back.
          if (reserved.has(r.item_id)) { unchecked.push(r.item_id); heldCount += 1; continue; }
          const goesOff = live?.enabled && contentHash(live.payload) === hash ? keepsLive(mine, hash, kind) !== 'keep' : !loadable(mine, hash, kind);
          if (!goesOff) continue;
          unchecked.push(r.item_id);
          if (!mine.some((c) => c.content_hash === hash && c.verdict !== 'ok' && c.verdict !== 'unsure')) pending.push({ item_id: r.item_id, hash });
        }
        const others = await tx<Array<{ item_id: string; payload: Record<string, unknown>; added_by_check: boolean }>>`
          SELECT p.item_id, p.payload, EXISTS (SELECT 1 FROM content_changes c WHERE c.game = p.game AND c.item_id = p.item_id AND c.action = 'added' AND c.actor IN ('daily check', 'bank add')) AS added_by_check
            FROM room_pool p WHERE p.game = 'zone_match' AND p.enabled AND NOT (p.item_id = ANY(${tx.array(inFile)}::text[]))`;
        const keptByPerson = (o: (typeof others)[number]) => (byItem.get(o.item_id) ?? []).some((c) => c.checker === 'person' && c.verdict === 'ok' && c.content_hash === contentHash(o.payload));
        const retire = others.filter((o) => !o.added_by_check && !keptByPerson(o)).map((o) => o.item_id);
        const otherChoices = rows.filter((r) => { const was = current.get(r.item_id); return was && choicesOf(was.payload) !== choicesOf(r.payload); }).map((r) => r.item_id);
        if (otherChoices.length) await tx`DELETE FROM room_item_crowd WHERE game = 'zone_match' AND item_id = ANY(${tx.array(otherChoices)}::text[])`;
        // Who owns a wording is settled before anything changes, with the database's own normalising: two questions of
        // the file going live with one wording, or one taking the wording of a question that stays live, would leave one
        // of them off by the order the rows come in.
        const off = new Set(unchecked);
        const goingLive = rows.filter((r) => !off.has(r.item_id)).map((r) => String((r.payload.prompt as Text).en ?? ''));
        const staying = [...others.filter((o) => !retire.includes(o.item_id)), ...[...current.values()].filter((c) => c.enabled && leftAsTheyAre.includes(c.item_id))].map((o) => String((o.payload.prompt as Text | undefined)?.en ?? ''));
        const [{ twice, taken }] = await tx<Array<{ twice: number; taken: number }>>`
          WITH f AS (SELECT zone_prompt_key(en) AS k FROM unnest(${tx.array(goingLive)}::text[]) AS f(en)),
               s AS (SELECT zone_prompt_key(en) AS k FROM unnest(${tx.array(staying)}::text[]) AS s(en))
          SELECT (SELECT count(*) FROM (SELECT k FROM f GROUP BY k HAVING count(*) > 1) d)::int AS twice,
                 (SELECT count(*) FROM f WHERE k IN (SELECT k FROM s))::int AS taken`;
        if (twice > 0 || taken > 0) {
          throw new Error(`Wording clash: ${twice} wordings on two questions of the file that would both go live, ${taken} on a question that stays live outside the file; nothing written. Fix the file.`);
        }
        retiredOld = retire.length === 0 ? 0 : (await tx`
          UPDATE room_pool SET enabled = false, updated_at = now() WHERE game = 'zone_match' AND enabled AND item_id = ANY(${tx.array(retire)}::text[])`).count;
        // A live question of the file that is reworded or goes off frees its wording first: another question of the file
        // taking that wording over is then not kept off by the one-live-copy trigger, whatever order the rows come in.
        const reworded = rows.map((r) => ({ id: r.item_id, en: String((r.payload.prompt as Text).en ?? '') }));
        freed = (await tx<Array<{ item_id: string }>>`
          UPDATE room_pool p SET enabled = false, updated_at = now()
            FROM unnest(${tx.array(reworded.map((r) => r.id))}::text[], ${tx.array(reworded.map((r) => r.en))}::text[]) AS f(id, en)
           WHERE p.game = 'zone_match' AND p.enabled AND p.item_id = f.id
             AND (f.id = ANY(${tx.array(unchecked)}::text[]) OR zone_prompt_key(p.payload->'prompt'->>'en') IS DISTINCT FROM zone_prompt_key(f.en))
          RETURNING p.item_id`).map((r) => r.item_id);
      }
      let inserted = 0;
      // A few hundred rows per statement: one round trip each (row by row, 900 round trips through the pooler took
      // long enough for it to drop the connection mid-transaction).
      // Kick Off only (another game's seed must not need its tables, e.g. after its rollback): checked and agreed now,
      // it comes back on, unless the daily check or a person switched it off.
      const comesBack = args.game === 'zone_match'
        ? tx`WHEN EXCLUDED.enabled AND NOT room_pool.enabled AND NOT EXISTS (
               SELECT 1 FROM content_changes c WHERE c.game = room_pool.game AND c.item_id = room_pool.item_id AND c.action = 'switched_off'
                  AND c.actor IS NOT NULL AND c.actor <> 'content load') THEN true`
        : tx``;
      for (let i = 0; i < rows.length; i += SEED_BATCH) {
        const batch = rows.slice(i, i + SEED_BATCH);
        const written = await tx<Array<{ inserted: boolean }>>`
          INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags, enabled)
          SELECT ${args.game!}, t.item_id, t.difficulty, t.fingerprint, p.item->'payload', ARRAY(SELECT jsonb_array_elements_text(p.item->'tags')),
            NOT (t.item_id = ANY(${tx.array(unchecked)}::text[]))
          FROM unnest(
            ${batch.map((r) => r.item_id)}::text[], ${batch.map((r) => r.difficulty)}::text[], ${batch.map((r) => r.fingerprint)}::text[]
          ) WITH ORDINALITY AS t(item_id, difficulty, fingerprint, n)
          JOIN jsonb_array_elements(${tx.json(batch.map((r) => ({ payload: r.payload, tags: r.tags })) as never)}) WITH ORDINALITY AS p(item, n) USING (n)
          ON CONFLICT (game, item_id) DO UPDATE SET difficulty = EXCLUDED.difficulty, payload = EXCLUDED.payload,
            fingerprint = EXCLUDED.fingerprint, tags = EXCLUDED.tags, updated_at = now(),
            -- An id that last belonged to another release (switched off with it) is this release's item now; within
            -- one release a row disabled by hand stays disabled.
            -- Kick Off: not loadable now (no two-family agreement at this version, or an objection) goes off, also when unchanged.
            enabled = CASE WHEN NOT EXCLUDED.enabled THEN false
                           -- Kick Off: live before this load and switched off above only to free its wording.
                           WHEN room_pool.item_id = ANY(${tx.array(freed)}::text[]) THEN true
                           ${comesBack}
                           WHEN room_pool.payload->>'release' IS DISTINCT FROM EXCLUDED.payload->>'release' THEN true ELSE room_pool.enabled END
          RETURNING (xmax = 0) AS inserted
        `;
        inserted += written.filter((row) => row.inserted).length;
      }
      if (args.game === 'zone_match') {
        // The list is this load's: what it no longer holds, or holds live, is not waiting any more. A row switched off
        // by the daily check or a person stays off and is not on it.
        // (One left as it is keeps waiting, if it did.)
        await tx`DELETE FROM content_pending WHERE game = 'zone_match' AND NOT (item_id = ANY(${tx.array(leftAsTheyAre)}::text[]))`;
        if (pending.length > 0) {
          await tx`
            INSERT INTO content_pending (game, item_id, content_hash)
            SELECT 'zone_match', f.id, f.hash FROM unnest(${tx.array(pending.map((p) => p.item_id))}::text[], ${tx.array(pending.map((p) => p.hash))}::text[]) AS f(id, hash)
              JOIN room_pool p ON p.game = 'zone_match' AND p.item_id = f.id AND NOT p.enabled
             WHERE NOT EXISTS (SELECT 1 FROM content_changes c WHERE c.game = 'zone_match' AND c.item_id = f.id AND c.action = 'switched_off'
                                  AND c.actor IS NOT NULL AND c.actor <> 'content load')`;
        }
      }
      if (retiredBefore) await tx`UPDATE room_pool SET enabled = true, updated_at = now() WHERE game = ${args.game!} AND NOT enabled AND payload->>'release' = ${releases[0]}`;
      // Items of an older footballer release are switched off: a match is always dealt from one release.
      const retired = ofRelease
        ? (await tx`UPDATE room_pool SET enabled = false, updated_at = now() WHERE game = ${args.game!} AND enabled AND payload->>'release' IS DISTINCT FROM ${releases[0]}`).count
        : 0;
      // What a match can actually draw from: enabled rows only (a row disabled on purpose stays disabled). Short on
      // any difficulty: roll back rather than leave a pool that fails at the first start.
      const enabled = await tx<Array<{ difficulty: string; tags: string[]; n: number }>>`
        SELECT difficulty, tags, count(*)::int AS n FROM room_pool WHERE game = ${args.game!} AND enabled GROUP BY difficulty, tags
      `;
      const have = (need: GameSeed['needs'][number]) => enabled.filter((e) => e.difficulty === need.difficulty && (!need.tag || e.tags.includes(need.tag))).reduce((sum, e) => sum + e.n, 0);
      for (const need of seed.needs) {
        if (have(need) >= need.n) continue;
        // A kind this file doesn't bring may legitimately not be in the pool yet (a fresh pool seeds its kinds one
        // file at a time): the game can't start until it is, but this file's items are good.
        if (need.tag && !tagsInFile.has(need.tag)) {
          console.log(`Warning: the pool holds ${have(need)}/${need.n} ${need.difficulty} items tagged ${need.tag} — ${args.game} cannot start until they are seeded.`);
          continue;
        }
        throw new Error(`Enabled pool needs at least ${need.n} ${need.difficulty} items${need.tag ? ` tagged ${need.tag}` : ''} (has ${have(need)}); nothing written`);
      }
      // Zone match deals 12 categories × 10 MCQs: per-difficulty counts alone can pass while every deal fails
      // (120 MCQs across 6 categories). The grouping the deal needs is checked here, in the same transaction.
      if (args.game === 'zone_match') {
        // A random match needs 12 categories that each have both enough questions and enough number questions.
        const [{ n: fullCategories }] = await tx<Array<{ n: number }>>`
          SELECT count(*)::int AS n FROM (
            SELECT payload->'category'->>'id' AS category
            FROM room_pool WHERE game = 'zone_match' AND enabled
            GROUP BY 1
            HAVING count(*) FILTER (WHERE tags @> ARRAY['mcq']::text[]) >= ${MATCH_PER_CATEGORY}
               AND count(*) FILTER (WHERE tags @> ARRAY['stat']::text[]) >= ${ZONE_STATS_PER_CATEGORY}
          ) full_categories
        `;
        if (fullCategories < 12) throw new Error(`zone_match needs at least 12 categories with ${MATCH_PER_CATEGORY}+ enabled MCQs and ${ZONE_STATS_PER_CATEGORY}+ number questions (has ${fullCategories}); nothing written`);
        // The deal samples a bounded number of MCQs per difficulty before grouping: one category hoarding a
        // difficulty could crowd the sample and leave fewer than 12 full categories in it. Cap any category's share.
        const skewed = await tx<Array<{ difficulty: string; category: string; share: number }>>`
          SELECT difficulty, category, share FROM (
            SELECT p.difficulty, p.payload->'category'->>'id' AS category,
                   count(*)::float / sum(count(*)) OVER (PARTITION BY p.difficulty) AS share
            FROM room_pool p WHERE p.game = 'zone_match' AND p.enabled AND p.tags @> ARRAY['mcq']::text[]
            GROUP BY 1, 2
          ) shares WHERE share > 0.25
        `;
        if (skewed.length > 0) {
          const worst = skewed[0];
          throw new Error(`zone_match MCQs are skewed: category ${worst.category} holds ${(worst.share * 100).toFixed(0)}% of enabled ${worst.difficulty} questions (max 25%); nothing written`);
        }
      }
      // Every category players can draft has number questions of its own: one left without would drop out of the draft.
      if (args.game === 'zone_match') {
        const pickable = await tx<Array<{ category: string; stats: number }>>`
          SELECT m.category, coalesce(s.n, 0)::int AS stats FROM (
            SELECT payload->'category'->>'id' AS category FROM room_pool
            WHERE game = 'zone_match' AND enabled AND tags @> ARRAY['mcq']::text[] GROUP BY 1 HAVING count(*) >= ${ZONE_PICKABLE_MIN}
          ) m LEFT JOIN (
            SELECT payload->'category'->>'id' AS category, count(*) AS n FROM room_pool
            WHERE game = 'zone_match' AND enabled AND tags @> ARRAY['stat']::text[] GROUP BY 1
          ) s USING (category)`;
        const short = pickable.filter((c) => c.stats < ZONE_PICKABLE_STATS_MIN);
        // Below this many draftable categories every new match silently falls back to a random deal.
        const draftable = pickable.length - short.length;
        if (draftable < ZONE_DRAFT_MIN) throw new Error(`zone_match draft needs ${ZONE_DRAFT_MIN} categories with ${ZONE_PICKABLE_MIN}+ four-option and ${ZONE_PICKABLE_STATS_MIN}+ number questions (would have ${draftable}); nothing written`);
        // A short category just stays out of the draft.
        if (short.length > 0) console.log(`Warning: ${short.length} categories have fewer than ${ZONE_PICKABLE_STATS_MIN} number questions of their own and stay out of the draft (${short.map((c) => `${c.category}: ${c.stats}`).join(', ')}).`);
      }
      if (args.game === 'zone_match') {
        // One live question per wording, checked here too: the trigger that keeps it may have been rolled back.
        const [{ twice }] = await tx<Array<{ twice: number }>>`
          SELECT count(*)::int AS twice FROM (SELECT 1 FROM room_pool WHERE game = 'zone_match' AND enabled GROUP BY zone_prompt_key(payload->'prompt'->>'en') HAVING count(*) > 1) d`;
        if (twice > 0) throw new Error(`${twice} wordings would be live twice; nothing written`);
        // A file missing part of the pool would switch the rest off: many live questions going off (counted one by one,
        // so new ones coming on cannot hide it), or a category that stops being playable, needs --allow-shrink.
        const liveAfter = (await tx<Array<{ item_id: string; category: string | null; tags: string[] }>>`
          SELECT item_id, payload->'category'->>'id' AS category, tags FROM room_pool WHERE game = 'zone_match' AND enabled`);
        const afterIds = new Set(liveAfter.map((r) => r.item_id));
        const playableAfter = new Set([...liveAfter.reduce((m, r) => {
          if (!r.category) return m;
          const c = m.get(r.category) ?? { mcq: 0, stat: 0 };
          if (r.tags.includes('mcq')) c.mcq += 1;
          if (r.tags.includes('stat')) c.stat += 1;
          return m.set(r.category, c);
        }, new Map<string, { mcq: number; stat: number }>())].filter(([, c]) => c.mcq >= MATCH_PER_CATEGORY && c.stat >= ZONE_STATS_PER_CATEGORY).map(([id]) => id));
        const wentOff = [...before.live].filter((id) => !afterIds.has(id)).length;
        const cameOn = [...afterIds].filter((id) => !before.live.has(id)).length;
        const lost = before.playable.filter((c) => !playableAfter.has(c));
        const [{ waiting }] = await tx<Array<{ waiting: number }>>`SELECT count(*)::int AS waiting FROM content_pending WHERE game = 'zone_match'`;
        console.log(`Live questions: ${before.live.size} before, ${afterIds.size} after (${wentOff} went off, ${cameOn} came on). Categories no longer playable: ${lost.length}${lost.length ? ` (${lost.slice(0, 20).join(', ')})` : ''}. Off and waiting for the daily check: ${waiting}. Off because a show or a weekend holds them: ${heldCount}.`);
        if (!args.allowShrink && (wentOff > MAX_SHRINK || before.live.size - afterIds.size > MAX_SHRINK || lost.length > 0)) {
          throw new Error(`This load would switch off ${wentOff} live questions and make ${lost.length} categories unplayable; nothing written. If the file is complete and that is meant, run again with --allow-shrink.`);
        }
      }
      const byDifficulty = enabled.reduce<Record<string, number>>((acc, e) => ({ ...acc, [e.difficulty]: (acc[e.difficulty] ?? 0) + e.n }), {});
      // What the load left off, read back (a row kept off by a person or the daily check counts too).
      const [{ off }] = args.game === 'zone_match'
        ? await tx<Array<{ off: number }>>`SELECT count(*)::int AS off FROM room_pool WHERE game = 'zone_match' AND NOT enabled AND item_id = ANY(${tx.array(rows.map((r) => r.item_id))}::text[])`
        : [{ off: 0 }];
      const done: Done = { inserted, updated: rows.length - inserted, enabled: byDifficulty, retired, ...(args.game === 'zone_match' ? { notCheckedByTwo: unchecked.length, leftOff: off, retiredOld } : {}) };
      // A dry run rolls all of it back.
      if (!args.write) throw new DryRun(JSON.stringify(done));
      return done;
    }).catch((error: unknown) => {
      if (!(error instanceof DryRun)) throw error;
      return { ...(JSON.parse(error.message) as Done), dryRun: true as const };
    });
    console.log(`${result.dryRun ? 'Dry run, rolled back — would be written' : 'Written'}: ${result.inserted} new, ${result.updated} updated${result.retired ? `, ${result.retired} of an older release switched off` : ''}${result.notCheckedByTwo !== undefined ? `, ${result.notCheckedByTwo} not agreed by two checkers, ${result.leftOff} of the file switched off now, ${result.retiredOld} live questions not in the file switched off` : ''}. Enabled per difficulty: ${JSON.stringify(result.enabled)}`);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

main().catch((error: unknown) => {
  console.error((error as Error).message);
  process.exitCode = 1;
});
