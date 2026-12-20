import { createHash } from 'node:crypto';
import type { Sql } from 'postgres';
import { z } from 'zod';
import type { QuestionContent } from './sky-shot.library.js';
import { canonical } from '../pistas/pistas.seed.js';
import { contentHash } from './sky-shot.seed.js';

/**
 * Where a question's answers came from and who checked them, kept beside the question for HQ (the game never reads
 * it), and the log of what changed since.
 */
const text = (max: number) => z.string().max(max);
export const originSchema = z.object({
  builtAt: text(40).optional(),
  /** How many answers each search brought: our data, published lists, region by region, memory. */
  found: z.record(z.number().int().min(0)).default({}),
  /** How the answers were proved: two sources that agree, looked up one by one, and so on. */
  proved: z.record(z.number().int().min(0)).default({}),
  sources: z.array(text(500)).max(60).default([]),
  leftOut: z.array(z.object({ name: text(160), why: text(600) })).max(600).default([]),
  /** `read`: the version of the question the reviewer read (reviewedVersion); `hash`: the whole content when it was loaded (-1: an earlier version). */
  reviews: z.array(z.object({ by: text(60), verdict: z.enum(['approved', 'changes']), note: text(1_000), at: text(40), hash: z.number().optional(), read: text(40).optional(), slot: z.enum(['facts', 'players']).optional() })).max(20).default([]),
  /** By answer id. */
  answers: z.record(z.object({ from: z.array(text(20)).max(8), fact: text(600), check: text(800) })).default({}),
});
export type Origin = z.infer<typeof originSchema>;

export const originOf = (value: unknown): Origin => {
  const parsed = originSchema.safeParse(value ?? {});
  return parsed.success ? parsed.data : originSchema.parse({});
};

/**
 * What a reviewer's approval is of: the English question, the rule, the English names of the answers, the kind of answer
 * and whether the list is closed or open. A correction of a name in another language, a spelling or a rarity keeps it;
 * anything else needs the reviewers again. The pipeline computes the same (sheet.mjs, pack.mjs).
 */
type Reviewed = Pick<QuestionContent, 'question' | 'rule' | 'answers' | 'kind' | 'open'>;
export const reviewedVersion = (content: Reviewed): string =>
  createHash('sha1').update(JSON.stringify([content.question.en, content.rule, content.answers.map((a) => a.name.en).sort(), content.kind, content.open])).digest('hex').slice(0, 10);

/** Which of the two reviews a review is: one reads the facts, one reads it as players in the 12 languages. A reviewer
 * replaced by another model keeps its place, so only the newest review in each place counts. */
export const slotOf = (review: Origin['reviews'][number]): string =>
  review.slot ?? (/fable|\(facts\)/i.test(review.by) ? 'facts' : /neon|\(players/i.test(review.by) ? 'players' : review.by);

/** A question built by agents may be played only when the newest review in both places is "approved", of this version. */
/**
 * Both reviewers approved it at some point (HQ may have fixed a spelling or dropped an answer since). A question the
 * builder made that nobody reviewed never goes into a day.
 */
export function everApproved(origin: Origin): boolean {
  const ordered = [...origin.reviews].sort((a, b) => a.at.localeCompare(b.at));
  const latest = new Map(ordered.map((review) => [slotOf(review), review]));
  return latest.size >= 2 && [...latest.values()].every((review) => review.verdict === 'approved');
}

export function approvedAsItStands(origin: Origin, content: Reviewed): boolean {
  const ordered = [...origin.reviews].sort((a, b) => a.at.localeCompare(b.at));
  const latest = new Map(ordered.map((review) => [slotOf(review), review]));
  const version = reviewedVersion(content);
  return latest.size >= 2 && [...latest.values()].every((review) => review.verdict === 'approved' && review.hash !== -1 && review.read === version);
}

/** Pure: the reviews, each saying whether the question is still as the reviewer read it. */
export const reviewsOf = (origin: Origin, content: unknown) => {
  const hash = origin.reviews.length ? contentHash(content) : 0;
  return origin.reviews.map(({ hash: read, ...review }) => ({ ...review, changedSince: read !== undefined && read !== hash }));
};

export type Actor = 'pipeline' | 'learner' | 'hq';
export type ChangeKind = 'question' | 'edit' | 'answer' | 'spelling' | 'settled' | 'disputed';
export interface Change { questionId: string; actor: Actor; kind: ChangeKind; detail: string; source?: string | null; userId?: string | null; before?: QuestionContent | null }

/** `before`: the whole question as it was, kept with a person's edit and a rebuild, so that either can be undone. */
export async function logChange(db: Sql, change: Change): Promise<void> {
  await db`
    INSERT INTO sky_shot_changes (question_id, actor, kind, detail, source_url, user_id, before)
    VALUES (${change.questionId}, ${change.actor}, ${change.kind}, ${change.detail.slice(0, 500)}, ${change.source ?? null}, ${change.userId ?? null}, ${change.before ? db.json(change.before as never) : null})`;
}

/** Pure: what an edit did to a question, in words; empty when it is the same. */
export function editDetail(before: QuestionContent, after: QuestionContent): string {
  const old = new Map(before.answers.map((a) => [a.id, a]));
  const now = new Set(after.answers.map((a) => a.id));
  const list = (names: string[]) => names.slice(0, 5).join(', ') + (names.length > 5 ? ` and ${names.length - 5} more` : '');
  const added = after.answers.filter((a) => !old.has(a.id)).map((a) => a.name.en);
  const removed = before.answers.filter((a) => !now.has(a.id)).map((a) => a.name.en);
  const changed = after.answers.filter((a) => old.has(a.id) && canonical(old.get(a.id)) !== canonical(a)).map((a) => a.name.en);
  const parts = [canonical(before.question) !== canonical(after.question) && 'question text changed', before.rule !== after.rule && 'rule changed',
    before.kind !== after.kind && `answers are now a ${after.kind}`, before.open !== after.open && (after.open ? 'more answers may fit than listed' : 'the list is now complete')];
  return [...parts, added.length && `added ${list(added)}`, removed.length && `removed ${list(removed)}`, changed.length && `changed ${list(changed)}`].filter(Boolean).join('; ');
}
