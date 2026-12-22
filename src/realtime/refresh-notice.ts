import { randomUUID } from 'crypto';
import type { NotificationPayload } from './socket.types.js';

/**
 * Tells a tab opened before a release to refresh, in words it can show. A page shows a refusal in its own copy for that
 * code, which by now can be wrong (a ticket-era tab reads the old ranked quiz's refusal as "Not enough tickets"); but
 * every bundle since June 2026 shows the title of a new notification as a toast. Sent to this tab only and never saved:
 * the player's other tabs may be current, and the bell has nothing to keep.
 */
const TITLE: Record<string, string> = {
  en: 'QuizBall was updated. Refresh the page to play.',
  ka: 'QuizBall განახლდა. სათამაშოდ გვერდი განაახლე.',
  es: 'QuizBall se ha actualizado. Recarga la página para jugar.',
  tr: 'QuizBall güncellendi. Oynamak için sayfayı yenile.',
  ru: 'QuizBall обновился. Обнови страницу, чтобы играть.',
  pt: 'O QuizBall foi atualizado. Recarregue a página para jogar.',
  de: 'QuizBall wurde aktualisiert. Lade die Seite neu, um zu spielen.',
  id: 'QuizBall telah diperbarui. Muat ulang halaman untuk bermain.',
  ar: 'تم تحديث QuizBall. حدّث الصفحة لتلعب.',
  it: 'QuizBall è stato aggiornato. Ricarica la pagina per giocare.',
  fr: 'QuizBall a été mis à jour. Recharge la page pour jouer.',
  el: 'Το QuizBall ενημερώθηκε. Ανανέωσε τη σελίδα για να παίξεις.',
};

/** A refused tab asks again on its own within a few seconds (its retry): one toast per try, not one per request. */
export const REFRESH_NOTICE_GAP_MS = 10_000;

interface NoticeSocket {
  emit(event: 'notification:new', payload: NotificationPayload): unknown;
}

const lastSentAt = new WeakMap<object, number>();

/** True when the notice was sent, false when this tab was told moments ago. */
export function emitRefreshNotice(socket: NoticeSocket, now = Date.now()): boolean {
  const last = lastSentAt.get(socket);
  if (last !== undefined && now - last < REFRESH_NOTICE_GAP_MS) return false;
  lastSentAt.set(socket, now);
  socket.emit('notification:new', {
    id: randomUUID(),
    type: 'client_update',
    title: { ...TITLE },
    body: null,
    data: {},
    readAt: null,
    createdAt: new Date(now).toISOString(),
  });
  return true;
}
