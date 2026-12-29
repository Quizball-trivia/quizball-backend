import { z } from 'zod';
import type { HomeGame, HomeQuestion, Point, State } from './harness.home-checks.rules.js';
import type { HomeStockLine } from './harness.home-stock.js';

// Pure helpers and schemas for HQ -> Local content (Tato's desk): player-view extraction, weekly need ranking,
// and mapping review decisions to harness.content_marks. Zero DB access.

export const LOCAL_DESK_GAMES = ['moneyDrop', 'careerPath', 'missingXi', 'countdown'] as const;
export type LocalDeskGame = (typeof LOCAL_DESK_GAMES)[number];
export type LocalDeskGameOrDay = LocalDeskGame | 'ticTacToe';

export const REJECT_REASONS = ['fact_wrong', 'too_hard', 'too_obvious', 'weak_options', 'bad_wording', 'not_local'] as const;
export type LocalDeskRejectReason = (typeof REJECT_REASONS)[number];

export const localDeskReviewParamSchema = z.object({
  itemId: z.string().uuid(),
});
export type LocalDeskReviewParam = z.infer<typeof localDeskReviewParamSchema>;

export const localDeskReviewBodySchema = z
  .object({
    game: z.enum(LOCAL_DESK_GAMES),
    market: z.string().regex(/^[a-z]{2,8}$/),
    action: z.enum(['good', 'change', 'not_good']),
    reason: z.enum(REJECT_REASONS).optional(),
    note: z.string().trim().max(450).default(''),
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

export const localDeskUndoQuerySchema = z.object({
  game: z.enum(LOCAL_DESK_GAMES),
  market: z.string().regex(/^[a-z]{2,8}$/),
});
export type LocalDeskUndoQuery = z.infer<typeof localDeskUndoQuerySchema>;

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
    readyTime: 'Ready tomorrow morning',
    readyTimeKa: 'მზად იქნება ხვალ დილით',
    makerAvailable: true,
    makerNote: null,
    makerNoteKa: null,
  },
  missingXi: {
    name: 'Missing XI',
    nameKa: 'გამოტოვებული XI',
    unit: 'line-ups',
    unitKa: 'შემადგენლობა',
    whereEn: (c) => `1 of 3 matches in ${c}'s daily Missing XI.`,
    whereKa: (c) => `3 მატჩიდან 1 ${c}-ს ყოველდღიურ Missing XI-ში.`,
    readyTime: 'Manual script only (cannot start from HQ yet)',
    readyTimeKa: 'მხოლოდ ხელით გასაშვები სკრიპტი (HQ-დან ჯერ ვერ იწყება)',
    makerAvailable: false,
    makerNote: 'Missing XI has no HQ trigger yet.',
    makerNoteKa: 'Missing XI-ს HQ-დან გაშვება ჯერ არ აქვს.',
  },
  careerPath: {
    name: 'Career Path',
    nameKa: 'კარიერის გზა',
    unit: 'careers',
    unitKa: 'კარიერა',
    whereEn: (c) => `1 of 3 footballers in ${c}'s daily Career Path.`,
    whereKa: (c) => `3 ფეხბურთელიდან 1 ${c}-ს ყოველდღიურ კარიერის გზაში.`,
    readyTime: 'Ready in about 15 min (script)',
    readyTimeKa: 'მზად იქნება ~15 წუთში (სკრიპტი)',
    makerAvailable: true,
    makerNote: null,
    makerNoteKa: null,
  },
  moneyDrop: {
    name: 'Money Drop',
    nameKa: 'ფულის წვეთი',
    unit: 'questions',
    unitKa: 'კითხვა',
    whereEn: (c) => `1 of 5 questions in ${c}'s daily Money Drop.`,
    whereKa: (c) => `5 კითხვიდან 1 ${c}-ს ყოველდღიურ Money Drop-ში.`,
    readyTime: 'Ready tomorrow morning',
    readyTimeKa: 'მზად იქნება ხვალ დილით',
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
    readyTime: 'Manual board run only (cannot start from HQ yet)',
    readyTimeKa: 'დაფების გაშვება HQ-დან ჯერ არ არის',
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

/** Pure: extracts what a player sees in the game for EN or KA from questions + question_payloads. */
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
      const sample = groups.slice(0, 6);
      if (groups.length > 6) {
        sample.push(lang === 'ka' ? `+ კიდევ ${groups.length - 6} სწორი პასუხი` : `+ ${groups.length - 6} more accepted answers`);
      }
      return {
        heading: localized(payload.prompt, lang) || localized(prompt, lang),
        subheading: lang === 'ka' ? `${groups.length} სწორი პასუხი` : `${groups.length} accepted answers`,
        listSample: sample,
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
  unit: string;
  unitKa: string;
  have: number;
  target: number;
  level: string;
  levelKa: string;
  why: string;
  whyKa: string;
  where: string;
  whereKa: string;
  readyTime: string;
  readyTimeKa: string;
  afterNext: string;
  afterNextKa: string;
  makerAvailable: boolean;
  makerNote: string | null;
  makerNoteKa: string | null;
  ownerLive: boolean;
  priority: number;
  estPct: number;
}

const mapStockGame = (game: string): LocalDeskGameOrDay | null => {
  if (game === 'grid-daily') return 'ticTacToe';
  if ((LOCAL_DESK_GAMES as readonly string[]).includes(game)) return game as LocalDeskGame;
  return null;
};

/**
 * Pure: computes weekly needs from real homeStock lines, most urgent first (first-wave countries GE/TR and 0-stock
 * prioritized). Returns all gaps under `floor` sorted by priority so the page can slice top 5 overall or per country.
 */
export function buildNeeds(
  lines: readonly HomeStockLine[],
  marketNames: ReadonlyMap<string, string>,
  floor: number
): LocalDeskNeed[] {
  const candidates = lines
    .flatMap((line) => {
      const game = mapStockGame(line.game);
      if (!game) return [];
      const have = line.daysIfOpenPass;
      const needed = Math.max(0, floor - have);
      if (needed === 0) return [];
      const cMeta = COUNTRY_META[line.market] ?? {
        name: marketNames.get(line.market) ?? line.market.toUpperCase(),
        nameKa: marketNames.get(line.market) ?? line.market.toUpperCase(),
        flag: '🏳️',
        firstWave: false,
      };
      const gMeta = GAME_META[game];
      const softOnly = line.missing.soft > 0 && line.ready + line.open > 0 && line.daysIfOpenPass < floor && game === 'careerPath';
      const why = softOnly && line.market === 'ge'
        ? `${cMeta.name} has ${have} days of careers (mostly hard) — ${needed} easy or medium are needed.`
        : `${cMeta.name} has ${have} ${have === 1 ? gMeta.unit.replace(/s$/, '') : gMeta.unit} in ${gMeta.name}, ${floor} are needed.`;
      const whyKa = `${cMeta.nameKa}-ს ${have} ${gMeta.unitKa} აქვს (${gMeta.nameKa}), საჭიროა ${floor}.`;
      return [{
        line,
        game,
        needed,
        have,
        cMeta,
        gMeta,
        why,
        whyKa,
      }];
    })
    .sort((a, b) => {
      // Zero stock first, then first-wave countries (Georgia & Turkey), then lowest daysIfOpenPass, then country order.
      const zeroDiff = Number(b.have === 0) - Number(a.have === 0);
      if (zeroDiff !== 0) return zeroDiff;
      const waveDiff = Number(b.cMeta.firstWave) - Number(a.cMeta.firstWave);
      if (waveDiff !== 0) return waveDiff;
      const haveDiff = a.have - b.have;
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
    count: c.needed,
    unit: c.gMeta.unit,
    unitKa: c.gMeta.unitKa,
    have: c.have,
    target: floor,
    level: 'Easy & medium',
    levelKa: 'მარტივი და საშუალო',
    why: c.why,
    whyKa: c.whyKa,
    where: c.gMeta.whereEn(c.cMeta.name),
    whereKa: c.gMeta.whereKa(c.cMeta.nameKa),
    readyTime: c.gMeta.readyTime,
    readyTimeKa: c.gMeta.readyTimeKa,
    afterNext: `Ordered · checks a–g run automatically, then ready for you to look at (${c.gMeta.readyTime.toLowerCase()}).`,
    afterNextKa: `შეკვეთილია · a–g შემოწმება ავტომატურად გაეშვება (${c.gMeta.readyTimeKa}).`,
    makerAvailable: c.gMeta.makerAvailable,
    makerNote: c.gMeta.makerNote,
    makerNoteKa: c.gMeta.makerNoteKa,
    ownerLive: c.line.on,
    priority: idx + 1,
    estPct: Math.max(1, Math.min(25, Math.round(c.needed * (c.game === 'careerPath' || c.game === 'missingXi' ? 0.15 : 0.4)))),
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
