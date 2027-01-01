import { z } from 'zod';
import { READ_PARTS, type HomeGame, type HomeQuestion, type Point, type State } from './harness.home-checks.rules.js';
import type { HomeStockLine } from './harness.home-stock.js';

// Pure helpers and schemas for HQ -> Local content (Tato's desk): player-view extraction, weekly need ranking,
// review decision mapping, nightly order caps, and idea plan validation. Zero DB access.

export const LOCAL_DESK_GAMES = ['moneyDrop', 'careerPath', 'missingXi', 'countdown'] as const;
export type LocalDeskGame = (typeof LOCAL_DESK_GAMES)[number];
export type LocalDeskGameOrDay = LocalDeskGame | 'ticTacToe';

/**
 * The games something makes for an order, by what the agents' worker writes down that it can do (harness.worker_skills). A
 * worker from before the ordinary line made them says 'local_desk:moneyDrop': its repeat guard does not see local questions.
 */
export const DESK_MAKERS = { moneyDrop: 'local_line:moneyDrop' } as const;
export type OrderableGame = keyof typeof DESK_MAKERS;
/** Where the questions of one country stand in the bank: a category of its own, switched off and for that country alone. */
export const LOCAL_CATEGORY = 'local-football-';

/** How many questions may be ordered a night, while local_desk.per_night and local_desk.per_country_night say nothing else. */
export const MAX_ITEMS_PER_NIGHT = 20;
export const MAX_ITEMS_PER_GAME_COUNTRY_NIGHT = 5;
export interface NightLimits { total: number; perCountry: number }
/** Pure: the limits HQ set. What is no whole number from 0 to 200 counts as not set. */
export function nightLimits(policies: ReadonlyMap<string, unknown>): NightLimits {
  const of = (key: string, otherwise: number) => { const v = policies.get(key); return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 200 ? v : otherwise; };
  return { total: of('local_desk.per_night', MAX_ITEMS_PER_NIGHT), perCountry: of('local_desk.per_country_night', MAX_ITEMS_PER_GAME_COUNTRY_NIGHT) };
}

export const REJECT_REASONS = ['fact_wrong', 'too_hard', 'too_obvious', 'weak_options', 'bad_wording', 'not_local'] as const;
export type LocalDeskRejectReason = (typeof REJECT_REASONS)[number];

export const localDeskReadQuerySchema = z.object({
  country: z.string().regex(/^[a-z]{2,8}$/).optional(),
  game: z.enum(LOCAL_DESK_GAMES).optional(),
  filter: z.enum(['open', 'seen', 'out', 'held', 'failed', 'all']).default('open'),
  /**
   * Which question of the list is looked at, by its own place in time and not by a number: others come and go meanwhile. `at`: the
   * `key` of the one on screen; alone it is that one, or the one after it when it is gone. With `step` the one after or before it.
   * `find`: this question, wherever it stands by now. None of them: the first one.
   */
  at: z.string().regex(/^[0-9T:.-]{10,50}~[0-9a-f-]{36}$/).optional(),
  step: z.enum(['next', 'previous']).optional(),
  find: z.string().uuid().optional(),
});
export type LocalDeskReadQuery = z.infer<typeof localDeskReadQuerySchema>;

/** `key`: where or when it came into its list, and its id: no two are the same, and nobody else's work moves it. */
export interface Listed { id: string; key: string }
/** Pure. The list in its order: by that, then id. */
export const inOrder = (list: readonly Listed[], newestFirst = false): Listed[] => [...list].sort((a, b) => (a.key < b.key === newestFirst ? 1 : -1));
/** Pure. Where in a list, in its order, the question stands that is looked at. `missing`: the one to find is not in it. */
export function placeIn(list: readonly Listed[], look: Pick<LocalDeskReadQuery, 'at' | 'step' | 'find'>, newestFirst = false): { index: number; missing: boolean } {
  const found = look.find ? list.findIndex((x) => x.id === look.find) : -1;
  const missing = Boolean(look.find) && found < 0;
  if (found >= 0 || !look.at) return { index: Math.max(0, found), missing };
  const { at } = look;
  const isBefore = (x: Listed) => x.key !== at && x.key < at !== newestFirst;
  const before = list.filter(isBefore).length;
  const index = look.step === 'previous' ? before - 1 : look.step === 'next' && list[before]?.key === at ? before + 1 : before;
  return { index: Math.max(0, Math.min(index, list.length - 1)), missing };
}

export const localDeskReviewParamSchema = z.object({
  itemId: z.string().uuid(),
});
export type LocalDeskReviewParam = z.infer<typeof localDeskReviewParamSchema>;

export const localDeskDecisionParamSchema = z.object({
  decisionId: z.string().uuid(),
});
export type LocalDeskDecisionParam = z.infer<typeof localDeskDecisionParamSchema>;

export const localDeskOrderParamSchema = z.object({
  orderId: z.string().uuid(),
});
export type LocalDeskOrderParam = z.infer<typeof localDeskOrderParamSchema>;

export const localDeskIdeaParamSchema = z.object({
  ideaId: z.string().uuid(),
});
export type LocalDeskIdeaParam = z.infer<typeof localDeskIdeaParamSchema>;

/** Takes back what was said against a question: just what the person saw (`against` of the card), as it was then. */
export const localDeskBringBackBodySchema = z.object({
  game: z.enum(LOCAL_DESK_GAMES), market: z.string().regex(/^[a-z]{2,8}$/),
  /** `textHash` of the card this is about, as for a review. A page from before does not send it. */
  text: z.string().regex(/^[0-9a-f]{32}$/).optional(),
  seen: z.array(z.object({ id: z.string().uuid(), at: z.string().regex(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(\.\d+)?[+-]\d\d(:?\d\d)?$/) })).min(1).max(50),
});
export type LocalDeskBringBackBody = z.infer<typeof localDeskBringBackBodySchema>;

/** "I read it, it is right", for a clue or a fact that was changed since the checks: just what nobody has checked (`held.read` of the card), of exactly the text on screen. */
export const localDeskReadItBodySchema = z.object({
  game: z.enum(LOCAL_DESK_GAMES), market: z.string().regex(/^[a-z]{2,8}$/),
  /** `textHash` of the card, and `whole` of what was read. */
  text: z.string().regex(/^[0-9a-f]{32}$/), whole: z.string().regex(/^[0-9a-f]{32}$/),
  parts: z.array(z.enum(READ_PARTS)).min(1).max(READ_PARTS.length),
});
export type LocalDeskReadItBody = z.infer<typeof localDeskReadItBodySchema>;

export const localDeskReviewBodySchema = z
  .object({
    game: z.enum(LOCAL_DESK_GAMES),
    market: z.string().regex(/^[a-z]{2,8}$/),
    action: z.enum(['good', 'change', 'not_good']),
    reason: z.enum(REJECT_REASONS).optional(),
    note: z.string().trim().max(450).default(''),
    /** `textHash` of the card this is about. A page from before does not send it, and can approve nothing. */
    seen: z.string().regex(/^[0-9a-f]{32}$/).optional(),
  })
  .superRefine((body, ctx) => {
    if (body.action === 'not_good' && !body.reason) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['reason'], message: 'Choose a reason when refusing an item.' });
    }
    if (body.action === 'change' && body.note.length < 2) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['note'], message: 'Write one short line saying what should change.' });
    }
  });
export type LocalDeskReviewBody = z.infer<typeof localDeskReviewBodySchema>;

const level = z.enum(['easy', 'medium', 'hard', 'mixed']);
const count = z.number().int().min(1).max(MAX_ITEMS_PER_GAME_COUNTRY_NIGHT);
const line = (max: number) => z.string().trim().min(1).max(max);
const inBoth = (max: number) => z.object({ en: line(max), ka: line(max) });

export const localDeskCreateOrderBodySchema = z.object({
  game: z.enum(['moneyDrop', 'careerPath', 'missingXi', 'countdown', 'ticTacToe']),
  market: z.string().regex(/^[a-z]{2,8}$/),
  count,
  difficulty: level.default('mixed'),
  /** The web is searched for this. */
  topic: z.string().trim().max(300).default(''),
  /** For the planner and the writer, beside the topic. */
  note: z.string().trim().max(300).default(''),
  /** One for each press of the button. */
  requestKey: z.string().uuid(),
});
export type LocalDeskCreateOrderBody = z.infer<typeof localDeskCreateOrderBodySchema>;

/** Accepting an idea, as it is or changed. */
export const localDeskConfirmIdeaBodySchema = z.object({ count: count.optional(), difficulty: level.optional(), note: z.string().trim().max(300).optional() });
export type LocalDeskConfirmIdeaBody = z.infer<typeof localDeskConfirmIdeaBodySchema>;
export const localDeskPressParamSchema = z.object({ requestKey: z.string().uuid() });
export type LocalDeskPressParam = z.infer<typeof localDeskPressParamSchema>;
export const localDeskDeclineIdeaBodySchema = z.object({ reason: z.enum(['club_history', 'wrong_timing', 'not_local', 'wrong_level', 'one_club', 'wrong_date']).optional() });
export type LocalDeskDeclineIdeaBody = z.infer<typeof localDeskDeclineIdeaBodySchema>;

/** An idea of the morning's agent. The two examples show the direction: nobody has checked them. */
const questionsPlanSchema = z.object({
  /** Ideas from before had one kind. */
  kind: z.literal('questions').default('questions'),
  country: z.string().regex(/^[a-z]{2,8}$/), game: z.literal('moneyDrop'), count, difficulty: level, topic: line(250),
  clubs: z.array(line(80)).max(4).default([]),
  title: inBoth(120), why: inBoth(300), examples: z.array(inBoth(200)).length(2),
});
const day = z.string().regex(/^\d{4}-\d\d-\d\d$/);
/** Whose website an address is: "www.orvel.co.uk." and "news.orvel.co.uk" are one. '' for what is no address of a page. */
export function siteOf(url: string): string {
  let u: URL;
  try { u = new URL(url); } catch { return ''; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
  const parts = u.hostname.replace(/\.+$/, '').split('.');
  const two = parts.length > 2 && parts[parts.length - 1]!.length === 2 && /^(?:com?|org|net|gov|gob|gouv|edu|ac|or|ne|gen|web|info)$/.test(parts[parts.length - 2]!);
  return parts.slice(two ? -3 : -2).join('.');
}
/**
 * The day of a campaign and the pages on which code found it. `past`: it is remembered on that day, and one page is enough. A match still to
 * come needs two pages of two websites (`also`); an older worker, which does not say which of the two it is, is not believed.
 */
const eventSchema = z.object({ what: line(400), day, past: z.boolean(), url: z.string().max(500), also: z.string().max(500).optional() })
  .refine((e) => siteOf(e.url) !== '' && (e.also === undefined ? e.past : siteOf(e.also) !== '' && (e.past || siteOf(e.also) !== siteOf(e.url))), 'its day is not proven');
/** Questions over some days around a day in the country's calendar. */
const campaignPlanSchema = z.object({
  kind: z.literal('campaign'), country: z.string().regex(/^[a-z]{2,8}$/), starts: day, ends: day,
  event: eventSchema,
  days: z.array(z.object({ day, game: z.enum(Object.keys(DESK_MAKERS) as [OrderableGame, ...OrderableGame[]]), count: z.number().int().min(1).max(3), difficulty: z.enum(['easy', 'medium', 'mixed']), topic: line(250) })).min(2).max(6),
  clubs: z.array(line(80)).max(4).default([]), title: inBoth(120), why: inBoth(300), examples: z.array(inBoth(200)).length(2),
}).refine((p) => p.days.every((d) => d.day >= p.starts && d.day <= p.ends), 'a day outside the campaign');
/** A Kick Off topic for one country, from the prepared list (harness.local_topics). `back`: one that was switched off before, with its old questions. */
const topicPlanSchema = z.object({
  kind: z.literal('topic'), country: z.string().regex(/^[a-z]{2,8}$/), topicId: z.string().uuid(), back: z.boolean(), title: inBoth(120), why: inBoth(600), imageUrl: z.string().url().max(500),
  needs: z.object({ questions: z.number().int(), numbers: z.number().int() }),
});
export type TopicPlan = z.infer<typeof topicPlanSchema>;
export const localDeskTopicParamSchema = z.object({ topicId: z.string().uuid() });
export type LocalDeskTopicParam = z.infer<typeof localDeskTopicParamSchema>;
export const deskIdeaPlanSchema = z.union([campaignPlanSchema, topicPlanSchema, questionsPlanSchema]);
export type CampaignPlan = z.infer<typeof campaignPlanSchema>;
export type DeskIdeaPlan = z.infer<typeof deskIdeaPlanSchema>;
export const localDeskCampaignParamSchema = z.object({ campaignId: z.string().uuid() });
export type LocalDeskCampaignParam = z.infer<typeof localDeskCampaignParamSchema>;

/** 'nothing': the checks let none through. 'trouble': it ended for a reason that is not the questions', with `ready` of them there. */
export type OrderStage = 'waiting' | 'making' | 'done' | 'short' | 'nothing' | 'trouble' | 'cancelled';
/** Pure. What an order is doing, from what is really there. */
export function orderStage(o: { state: string; working: boolean; built_count: number; wanted: number; ended_by?: string | null; refused?: Record<string, number> | null }): OrderStage {
  if (o.state === 'cancelled') return 'cancelled';
  if (o.state === 'queued' || o.state === 'running') return o.working ? 'making' : 'waiting';
  if (o.built_count >= o.wanted) return 'done';
  if (o.ended_by || o.refused?.broken) return 'trouble';
  return o.built_count > 0 ? 'short' : 'nothing';
}

export interface CountryMeta {
  name: string;
  nameKa: string;
  flag: string;
  firstWave: boolean;
}

export const COUNTRY_META: Readonly<Record<string, CountryMeta>> = {
  ge: { name: 'Georgia', nameKa: 'საქართველო', flag: '🇬🇪', firstWave: true },
  tr: { name: 'Turkey', nameKa: 'თურქეთი', flag: '🇹🇷', firstWave: true },
  es: { name: 'Spain', nameKa: 'ესპანეთი', flag: '🇪🇸', firstWave: false },
  it: { name: 'Italy', nameKa: 'იტალია', flag: '🇮🇹', firstWave: false },
  uk: { name: 'UK', nameKa: 'დიდი ბრიტანეთი', flag: '🇬🇧', firstWave: false },
  fr: { name: 'France', nameKa: 'საფრანგეთი', flag: '🇫🇷', firstWave: false },
  de: { name: 'Germany', nameKa: 'გერმანია', flag: '🇩🇪', firstWave: false },
  br: { name: 'Brazil', nameKa: 'ბრაზილია', flag: '🇧🇷', firstWave: false },
};

const COUNTRY_ORDER = ['ge', 'tr', 'es', 'it', 'uk', 'fr', 'de', 'br'] as const;

export const GAME_META: Readonly<
  Record<
    LocalDeskGameOrDay,
    {
      name: string;
      nameKa: string;
      unit: string;
      unitKa: string;
      whereEn: (country: string) => string;
      whereKa: (countryKa: string) => string;
      readyTime: string;
      readyTimeKa: string;
      makerAvailable: boolean;
      makerNote: string | null;
      makerNoteKa: string | null;
    }
  >
> = {
  countdown: {
    name: 'Countdown',
    nameKa: 'ათვლა',
    unit: 'lists',
    unitKa: 'სია',
    whereEn: (c) => `1 of 2 rounds in ${c}'s daily Countdown.`,
    whereKa: (c) => `2 რაუნდიდან 1 ${c}-ს ყოველდღიურ ათვლაში.`,
    readyTime: 'Cannot be ordered yet',
    readyTimeKa: 'ჯერ ვერ შეუკვეთავ',
    makerAvailable: false,
    makerNote: 'Cannot be ordered yet.',
    makerNoteKa: 'ჯერ ვერ შეუკვეთავ.',
  },
  missingXi: {
    name: 'Missing XI',
    nameKa: 'გამოტოვებული XI',
    unit: 'line-ups',
    unitKa: 'შემადგენლობა',
    whereEn: (c) => `1 of 3 matches in ${c}'s daily Missing XI.`,
    whereKa: (c) => `3 მატჩიდან 1 ${c}-ს ყოველდღიურ Missing XI-ში.`,
    readyTime: 'Cannot start from HQ yet',
    readyTimeKa: 'HQ-დან ჯერ ვერ იწყება',
    makerAvailable: false,
    makerNote: 'Missing XI has no HQ maker yet.',
    makerNoteKa: 'Missing XI-ს HQ-დან გაშვება ჯერ არ აქვს.',
  },
  careerPath: {
    name: 'Career Path',
    nameKa: 'კარიერის გზა',
    unit: 'careers',
    unitKa: 'კარიერა',
    whereEn: (c) => `1 of 3 footballers in ${c}'s daily Career Path.`,
    whereKa: (c) => `3 ფეხბურთელიდან 1 ${c}-ს ყოველდღიურ კარიერის გზაში.`,
    readyTime: 'Cannot be ordered yet',
    readyTimeKa: 'ჯერ ვერ შეუკვეთავ',
    makerAvailable: false,
    makerNote: 'Cannot be ordered yet.',
    makerNoteKa: 'ჯერ ვერ შეუკვეთავ.',
  },
  moneyDrop: {
    name: 'Money Drop',
    nameKa: 'ფულის წვეთი',
    unit: 'questions',
    unitKa: 'კითხვა',
    whereEn: (c) => `1 of 5 questions in ${c}'s daily Money Drop.`,
    whereKa: (c) => `5 კითხვიდან 1 ${c}-ს ყოველდღიურ Money Drop-ში.`,
    readyTime: 'Comes to this desk when every check has passed',
    readyTimeKa: 'ამ გვერდზე მოვა, როცა ყველა შემოწმებას გაივლის',
    makerAvailable: true,
    makerNote: null,
    makerNoteKa: null,
  },
  ticTacToe: {
    name: 'Tic Tac Toe',
    nameKa: 'ჯვარედინი',
    unit: 'boards',
    unitKa: 'დაფა',
    whereEn: (c) => `Whole daily board for players in ${c}.`,
    whereKa: (c) => `მთელი ყოველდღიური დაფა ${c}-ს მოთამაშეებისთვის.`,
    readyTime: 'Cannot start from HQ yet',
    readyTimeKa: 'HQ-დან ჯერ ვერ იწყება',
    makerAvailable: false,
    makerNote: 'Board maker cannot be started from HQ yet.',
    makerNoteKa: 'დაფების გენერატორი HQ-დან ჯერ ვერ იწყება.',
  },
};

export interface PlayerPreviewText {
  heading: string;
  subheading?: string;
  prompt?: string;
  slots?: string[];
  options?: string[];
  steps?: string[];
  listSample?: string[];
  expected: string;
}

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});
const arr = (v: unknown): Array<Record<string, unknown>> => (Array.isArray(v) ? v.filter((x) => x && typeof x === 'object') : []);
const localized = (v: unknown, lang: 'en' | 'ka'): string => {
  const m = rec(v);
  const picked = m[lang];
  if (typeof picked === 'string' && picked.trim()) return picked.trim();
  const en = m.en;
  return typeof en === 'string' ? en.trim() : '';
};

/**
 * Pure: extracts what a player sees in the game for EN or KA from questions + question_payloads.
 * L5: returns ALL accepted Countdown answers (never truncated to 6) so editorial review sees the whole list.
 */
export function buildPlayerPreview(question: HomeQuestion, lang: 'en' | 'ka'): PlayerPreviewText {
  const { prompt, payload } = question;
  switch (payload.type) {
    case 'mcq_single': {
      const opts = arr(payload.options);
      const right = opts.find((o) => o.is_correct === true);
      return {
        heading: lang === 'ka' ? 'ფულის წვეთი' : 'Money Drop',
        prompt: localized(prompt, lang),
        options: opts.map((o) => localized(o.text, lang)).filter(Boolean),
        expected: right ? localized(right.text, lang) : '',
      };
    }
    case 'career_path': {
      const clubs = arr(payload.clubs).map((c) => localized(c, lang)).filter(Boolean);
      return {
        heading: lang === 'ka' ? 'გამოიცანი ფეხბურთელი' : 'Guess the footballer',
        steps: clubs,
        expected: localized(payload.display_answer, lang),
      };
    }
    case 'missing_xi': {
      const team = localized(payload.team, lang);
      const opponent = localized(payload.opponent, lang);
      const label = localized(payload.match_label, lang);
      const slots = arr(payload.slots).map((s) => localized(s.name, lang)).filter(Boolean);
      return {
        heading: `${team} v ${opponent}`.trim(),
        subheading: label || undefined,
        prompt: lang === 'ka' ? 'გამოიცანი გამოტოვებული ფეხბურთელი' : 'Name the missing starter',
        slots,
        expected: slots.join(', '),
      };
    }
    case 'countdown_list': {
      const groups = arr(payload.answer_groups).map((g) => localized(g.display, lang)).filter(Boolean);
      return {
        heading: localized(payload.prompt, lang) || localized(prompt, lang),
        subheading: lang === 'ka' ? `${groups.length} სწორი პასუხი` : `${groups.length} accepted answers`,
        listSample: groups,
        expected: lang === 'ka' ? `${groups.length} სწორი პასუხი` : `${groups.length} accepted entries`,
      };
    }
    default:
      return {
        heading: localized(prompt, lang),
        expected: '',
      };
  }
}

export interface LocalDeskNeed {
  id: string;
  country: string;
  game: LocalDeskGameOrDay;
  gameName: string;
  gameNameKa: string;
  count: number;
  orderBatchMax: number;
  unit: string;
  unitKa: string;
  have: number;
  target: number;
  places: number;
  level: string;
  levelKa: string;
  why: string;
  whyKa: string;
  where: string;
  whereKa: string;
  readyTime: string;
  readyTimeKa: string;
  makerAvailable: boolean;
  makerNote: string | null;
  makerNoteKa: string | null;
  ownerLive: boolean;
  priority: number;
}

const mapStockGame = (game: string): LocalDeskGameOrDay | null => {
  if (game === 'grid-daily') return 'ticTacToe';
  if ((LOCAL_DESK_GAMES as readonly string[]).includes(game)) return game as LocalDeskGame;
  return null;
};

/**
 * Pure: computes weekly needs from real homeStock lines, most urgent first (first-wave countries GE/TR and 0-stock
 * prioritized). L4: item counts come from `missingIfOpenPass.items` (respects `places > 1`), not `floor - days`.
 */
export function buildNeeds(
  lines: readonly HomeStockLine[],
  marketNames: ReadonlyMap<string, string>,
  floor: number,
): LocalDeskNeed[] {
  const candidates = lines
    .flatMap((line) => {
      const game = mapStockGame(line.game);
      if (!game) return [];
      const neededItems = line.missingIfOpenPass?.items ?? Math.max(0, (floor - line.daysIfOpenPass) * line.places);
      if (neededItems <= 0) return [];
      const haveItems = line.share === 'day' ? line.ready : line.ready + line.open;
      const targetItems = floor * line.places;
      const cMeta = COUNTRY_META[line.market] ?? {
        name: marketNames.get(line.market) ?? line.market.toUpperCase(),
        nameKa: marketNames.get(line.market) ?? line.market.toUpperCase(),
        flag: '🏳️',
        firstWave: false,
      };
      const gMeta = GAME_META[game];
      const softNeeded = line.missingIfOpenPass?.soft ?? 0;
      const why = softNeeded > 0 && game === 'careerPath' && haveItems >= targetItems
        ? `${cMeta.name} needs ${softNeeded} easy or medium ${gMeta.unit} in ${gMeta.name} (${floor} days target).`
        : `${cMeta.name} has ${haveItems} ${haveItems === 1 ? gMeta.unit.replace(/s$/, '') : gMeta.unit} in ${gMeta.name}, ${targetItems} are needed for ${floor} days.`;
      const whyKa = `${cMeta.nameKa}-ს ${haveItems} ${gMeta.unitKa} აქვს (${gMeta.nameKa}), ${floor} დღისთვის საჭიროა ${targetItems}.`;
      return [{
        line,
        game,
        neededItems,
        haveItems,
        targetItems,
        cMeta,
        gMeta,
        why,
        whyKa,
      }];
    })
    .sort((a, b) => {
      const zeroDiff = Number(b.haveItems === 0) - Number(a.haveItems === 0);
      if (zeroDiff !== 0) return zeroDiff;
      const waveDiff = Number(b.cMeta.firstWave) - Number(a.cMeta.firstWave);
      if (waveDiff !== 0) return waveDiff;
      const haveDiff = a.haveItems - b.haveItems;
      if (haveDiff !== 0) return haveDiff;
      const ordA = COUNTRY_ORDER.indexOf(a.line.market as (typeof COUNTRY_ORDER)[number]);
      const ordB = COUNTRY_ORDER.indexOf(b.line.market as (typeof COUNTRY_ORDER)[number]);
      return (ordA === -1 ? 99 : ordA) - (ordB === -1 ? 99 : ordB) || a.game.localeCompare(b.game);
    });

  return candidates.map((c, idx) => ({
    id: `need-${c.line.market}-${c.game}`,
    country: c.line.market,
    game: c.game,
    gameName: c.gMeta.name,
    gameNameKa: c.gMeta.nameKa,
    count: c.neededItems,
    orderBatchMax: Math.min(c.neededItems, MAX_ITEMS_PER_GAME_COUNTRY_NIGHT),
    unit: c.gMeta.unit,
    unitKa: c.gMeta.unitKa,
    have: c.haveItems,
    target: c.targetItems,
    places: c.line.places,
    level: 'Easy & medium',
    levelKa: 'მარტივი და საშუალო',
    why: c.why,
    whyKa: c.whyKa,
    where: c.gMeta.whereEn(c.cMeta.name),
    whereKa: c.gMeta.whereKa(c.cMeta.nameKa),
    readyTime: c.gMeta.readyTime,
    readyTimeKa: c.gMeta.readyTimeKa,
    makerAvailable: c.gMeta.makerAvailable,
    makerNote: c.gMeta.makerNote,
    makerNoteKa: c.gMeta.makerNoteKa,
    ownerLive: c.line.on,
    priority: idx + 1,
  }));
}

/** Maps Local Desk rejection reason to harness.content_marks MARK_REASONS.bad keys. */
const MARK_REASON_MAP: Record<LocalDeskRejectReason, string> = {
  fact_wrong: 'wrong',
  too_hard: 'hard',
  too_obvious: 'boring',
  weak_options: 'given_away',
  bad_wording: 'language',
  not_local: 'unclear',
};

/** Pure: maps Tato's review decision onto harness.content_marks fields + hardStop flag. */
export function mapReviewToMark(body: LocalDeskReviewBody): {
  mark: 'good' | 'bad';
  reasons: string[];
  note: string;
  hardStop: boolean;
} {
  if (body.action === 'good') {
    return { mark: 'good', reasons: [], note: body.note, hardStop: false };
  }
  if (body.action === 'change') {
    return {
      mark: 'bad',
      reasons: ['unclear'],
      note: `change: ${body.note}`.slice(0, 500),
      hardStop: false,
    };
  }
  const reason = body.reason!;
  const hardStop = reason === 'fact_wrong';
  const note = body.note || (hardStop ? 'Fact marked wrong on Local Desk' : reason);
  return {
    mark: 'bad',
    reasons: [MARK_REASON_MAP[reason]],
    note: note.slice(0, 500),
    hardStop,
  };
}

/** Why a country has no new ideas by noon, as harness.local_ideas_missing says it. */
export type IdeasMissingWhy = 'no_worker' | 'accounts' | 'login' | 'shut' | 'tries' | 'waiting' | 'none';
export interface IdeasMissing { country: string; why: IdeasMissingWhy }
const MISSING_WORDS: Record<IdeasMissingWhy, string> = {
  no_worker: 'no agent that runs can make them: the agents have to be released or started again', accounts: 'the AI accounts are used up', login: 'an AI account has to be logged in again',
  shut: 'HQ is paused, or its AI runs of the day are used up', tries: 'it was tried to the end and nothing usable came', waiting: 'they are still being made or wait for their turn', none: 'the run for all countries brought none for it',
};
/** Pure: what HQ says of a morning that did not bring all its ideas; null when nothing is missing. */
export function ideasMissingSays(missing: readonly IdeasMissing[]): string | null {
  if (missing.length === 0) return null;
  const by = new Map<IdeasMissingWhy, string[]>();
  for (const m of missing) by.set(m.why, [...(by.get(m.why) ?? []), COUNTRY_META[m.country]?.name ?? m.country.toUpperCase()]);
  return `Local ideas of this morning are missing. ${[...by].map(([why, names]) => `${names.join(', ')}: ${MISSING_WORDS[why] ?? why}`).join('. ')}`;
}

/** Pure: validates nightly order caps. */
export function checkNightlyOrderCap(params: {
  wanted: number;
  usedTotalTonight: number;
  usedForGameCountryTonight: number;
  limits?: NightLimits;
}): string | null {
  const { wanted, usedTotalTonight, usedForGameCountryTonight, limits = nightLimits(new Map()) } = params;
  if (usedForGameCountryTonight + wanted > limits.perCountry) {
    const left = Math.max(0, limits.perCountry - usedForGameCountryTonight);
    return left === 0
      ? `Limit reached for this game and country tonight (max ${limits.perCountry}).`
      : `At most ${limits.perCountry} items per game and country a night (${left} left tonight).`;
  }
  if (usedTotalTonight + wanted > limits.total) {
    const left = Math.max(0, limits.total - usedTotalTonight);
    return left === 0
      ? `Nightly limit reached across all games (max ${limits.total}).`
      : `At most ${limits.total} items a night across all games (${left} left tonight).`;
  }
  return null;
}

/** Pure: converts home-checks state into Local Desk check state ('not done' -> 'open'). */
export function toDeskCheckState(state: State): 'passed' | 'open' | 'failed' {
  return state === 'not done' ? 'open' : state;
}

/** Pure: human-readable fallback detail for a check point when the stored row has no note. */
export function checkDetail(point: Point, state: State, guess: boolean, note: string | null, by: string | null): string {
  if (note && note.trim()) return note.trim();
  if (state === 'passed') {
    if (point === 'e' && guess) return 'Passed (reader guess — under 20 plays)';
    return by ? `Passed (${by})` : 'Passed';
  }
  if (state === 'failed') return by ? `Failed (${by})` : 'Failed';
  return 'Not done yet';
}

/** Maps a HomeGame key to the harness.content_marks game key used across HQ. */
export function contentMarkGame(game: HomeGame): string {
  return `local-${game}`;
}

/** B5: country-scoped shelf key in harness.content_marks so a decision for one country never hides another. */
export function contentMarkShelf(market: string): string {
  return `home:${market}`;
}

/** B2: maps Local Desk game key to normal public.game_reports (game, shelf) so playerReports routes it to Question Checker. */
export function reportTargetForGame(game: LocalDeskGame): { game: string; shelf: 'bank' | 'types' } {
  return game === 'moneyDrop'
    ? { game: 'ranked', shelf: 'bank' }
    : { game: 'daily-challenges', shelf: 'types' };
}
