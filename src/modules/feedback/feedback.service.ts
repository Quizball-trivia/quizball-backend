import { PLATFORM_LABEL, type KnownPlatform } from '../../core/client-platform.js';
import { config } from '../../core/config.js';
import { ExternalServiceError, InternalError } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { feedbackStorageService } from './feedback-storage.service.js';
import { FEEDBACK_CATEGORY_LABEL, type SubmitFeedbackBody } from './feedback.schemas.js';
import { feedbackInbox } from '../harness/harness.feedback.js';

const RESEND_ENDPOINT = 'https://api.resend.com/emails';
const EMAIL_TIMEOUT_MS = 10_000;
/** The longest the email waits for the message to be saved for HQ. */
const SAVE_WAIT_MS = 2_000;

const CATEGORY_LABEL = FEEDBACK_CATEGORY_LABEL;

/** Extra context the route attaches about who submitted (when authenticated). */
export interface FeedbackSubmitter {
  userId?: string | null;
  username?: string | null;
  email?: string | null;
  platform?: KnownPlatform | null;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export const feedbackService = {
  /**
   * Email a player's contact/feedback submission to the support inbox via
   * Resend. Mirrors ops.service's transactional send — the Resend key lives
   * only in the backend.
   */
  async submit(input: SubmitFeedbackBody, submitter: FeedbackSubmitter): Promise<void> {
    // Upload any attachments first; the email carries links (not the bytes).
    let attachmentUrls: string[] = [];
    if (input.attachments && input.attachments.length > 0) {
      attachmentUrls = await feedbackStorageService.uploadAttachments(input.attachments);
    }

    const replyTo = input.email?.trim() || submitter.email?.trim() || undefined;
    const nickname = input.nickname?.trim() || submitter.username?.trim() || undefined;
    const subject = `[QuizBall] ${CATEGORY_LABEL[input.category]}`;

    // Kept for HQ's Feedback page before the email goes out, so a message is not lost when the email fails or is
    // not configured. Never in the way of the email: a save that fails is only logged, and one that hangs is not
    // waited for beyond a moment (it finishes, or fails, on its own).
    const saved = feedbackInbox
      .saveForm({ category: input.category, message: input.message, email: replyTo, nickname, userId: submitter.userId, context: input.context, platform: submitter.platform, attachments: attachmentUrls })
      .then(() => undefined)
      .catch((err: unknown) => logger.warn({ err }, 'Feedback not saved for HQ'));
    await Promise.race([saved, new Promise<void>((resolve) => setTimeout(resolve, SAVE_WAIT_MS).unref())]);

    if (!config.RESEND_API_KEY) {
      throw new InternalError('Email delivery is not configured (RESEND_API_KEY unset)');
    }

    const lines: string[] = [
      `<p><strong>Category:</strong> ${escapeHtml(CATEGORY_LABEL[input.category])}</p>`,
      `<p><strong>Message:</strong></p><p style="white-space:pre-wrap">${escapeHtml(input.message)}</p>`,
    ];
    if (submitter.platform) lines.push(`<p><strong>From:</strong> ${PLATFORM_LABEL[submitter.platform]}</p>`);
    if (nickname) lines.push(`<p><strong>Nickname:</strong> ${escapeHtml(nickname)}</p>`);
    if (replyTo) lines.push(`<p><strong>Reply-to:</strong> ${escapeHtml(replyTo)}</p>`);
    // Server-verified account, only when an authenticated request attached one.
    if (submitter.userId) {
      lines.push(
        `<p><strong>User:</strong> ${escapeHtml(submitter.username ?? '—')} (${escapeHtml(submitter.userId)})</p>`,
      );
    }
    if (input.context) lines.push(`<p><strong>Context:</strong> ${escapeHtml(input.context)}</p>`);
    if (attachmentUrls.length > 0) {
      const links = attachmentUrls
        .map((url, i) => `<a href="${escapeHtml(url)}">Attachment ${i + 1}</a>`)
        .join(' &middot; ');
      lines.push(`<p><strong>Attachments:</strong> ${links}</p>`);
    }

    let response: Response;
    try {
      response = await fetch(RESEND_ENDPOINT, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.RESEND_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: config.RESEND_FROM_EMAIL,
          to: config.FEEDBACK_RECIPIENT_EMAIL,
          subject,
          html: lines.join('\n'),
          ...(replyTo ? { reply_to: replyTo } : {}),
        }),
        // Bound the request so a hung provider doesn't tie up the handler.
        signal: AbortSignal.timeout(EMAIL_TIMEOUT_MS),
      });
    } catch (err) {
      logger.error({ err }, 'Resend request failed (network/timeout) for feedback');
      throw new ExternalServiceError('Failed to reach email provider');
    }

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      logger.error({ status: response.status, detail }, 'Resend rejected feedback email');
      throw new ExternalServiceError('Email provider rejected the message');
    }

    logger.info(
      { category: input.category, userId: submitter.userId ?? null },
      'Feedback submission emailed',
    );
  },
};
