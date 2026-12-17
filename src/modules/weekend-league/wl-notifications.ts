/**
 * WL notification waves — recipient-level idempotent AND crash-resumable:
 * the orchestrator re-runs each wave every pass until candidate exhaustion
 * (a pass that inserts nothing AND finds no remaining candidates), so a
 * crash mid-wave just continues next tick, and concurrent workers racing
 * batches terminate on truth rather than on inserted-row counts.
 *
 * Delivery is pull-based by design: rows land in the notifications table
 * and clients pick them up on their normal unread poll — no per-recipient
 * socket emission during a wave (a 600+ recipient burst through the
 * realtime path is exactly what the outbox design avoids).
 */

import { sql } from '../../db/index.js';
import { config } from '../../core/config.js';
import { logger } from '../../core/logger.js';
import { EMAIL_COPY, singleLanguageEmail } from '../retention-email/email-copy.js';

const WAVE_BATCH_SIZE = 200;
// Bound per pass so one wave can never hold the orchestrator lock past its
// TTL — the remainder continues next pass (waves are state-reconciled).
const MAX_BATCHES_PER_PASS = 10;

export type WlWaveKind =
  | 'cancelled' | 'checkin_open' | 'started' | 'qualified' | 'final_checkin_open'
  | 'reminder_1h' | 'reminder_30m' | 'entry_open' | 'final_reminder_30m';

export interface WlWaveContent {
  titleEn: string;
  titleKa: string;
  titleEs: string;
  titleTr: string;
  titlePt: string;
  titleDe: string;
  titleFr: string;
  titleId: string;
  titleAr: string;
  titleIt: string;
  titleEl: string;
  titleRu: string;
  bodyEn: string;
  bodyKa: string;
  bodyEs: string;
  bodyTr: string;
  bodyPt: string;
  bodyDe: string;
  bodyFr: string;
  bodyId: string;
  bodyAr: string;
  bodyIt: string;
  bodyEl: string;
  bodyRu: string;
}

/** The stored {en, ka, es, tr, pt, de, fr, el, it, id, ar, ru} fields; clients show field[locale] ?? field.en. */
export function wlLocalized(content: WlWaveContent) {
  return {
    title: { en: content.titleEn, ka: content.titleKa, es: content.titleEs, tr: content.titleTr, pt: content.titlePt, de: content.titleDe, fr: content.titleFr, id: content.titleId, ar: content.titleAr, it: content.titleIt, el: content.titleEl, ru: content.titleRu },
    body: { en: content.bodyEn, ka: content.bodyKa, es: content.bodyEs, tr: content.bodyTr, pt: content.bodyPt, de: content.bodyDe, fr: content.bodyFr, id: content.bodyId, ar: content.bodyAr, it: content.bodyIt, el: content.bodyEl, ru: content.bodyRu },
  };
}

export const ENTRY_OPEN_CONTENT: WlWaveContent = {
  titleEn: 'You qualified for the Weekend League!',
  titleKa: 'უიქენდის ლიგაზე კვალიფიცირებული ხარ!',
  bodyEn: 'You have enough QP — entry is open. Claim your spot for Saturday now.',
  bodyKa: 'საკმარისი QP გაქვს — რეგისტრაცია ღიაა. დაიკავე ადგილი შაბათისთვის ახლავე.',
  titleEs: '¡Ya puedes jugar la Weekend League!',
  titleTr: 'Weekend League’e katılmaya hak kazandın!',
  titlePt: 'Você se classificou para a Weekend League!',
  titleDe: 'Du hast dich für die Weekend League qualifiziert!',
  titleFr: "Tu as décroché ta place en Weekend League !",
  titleId: "Kamu lolos ke Weekend League!",
  titleAr: "تأهلت إلى دوري نهاية الأسبوع!",
  titleIt: 'Hai conquistato un posto in Weekend League!',
  titleEl: 'Προκρίθηκες στη Weekend League!',
  titleRu: 'Ты прошёл отбор в Weekend League!',
  bodyEs: 'Tienes suficientes QP y la inscripción está abierta. Reserva tu plaza para el sábado.',
  bodyTr: 'Yeterli QP’n var, kayıtlar açık. Cumartesi için yerini şimdi ayır.',
  bodyPt: 'Você tem QP suficiente — as inscrições estão abertas. Garanta sua vaga para sábado agora.',
  bodyDe: 'Du hast genug QP — die Anmeldung ist offen. Sichere dir jetzt deinen Platz für Samstag.',
  bodyFr: 'Tu as assez de QP et les inscriptions sont ouvertes. Réserve ta place pour samedi maintenant.',
  bodyId: "QP-mu cukup — pendaftaran sudah dibuka. Amankan tempatmu untuk hari Sabtu sekarang.",
  bodyAr: "لديك ما يكفي من QP — باب المشاركة مفتوح. احجز مقعدك ليوم السبت الآن.",
  bodyIt: 'Hai abbastanza QP e le iscrizioni sono aperte. Prenota subito il tuo posto per sabato.',
  bodyEl: 'Έχεις αρκετά QP — οι εγγραφές είναι ανοιχτές. Κλείσε τώρα τη θέση σου για το Σάββατο.',
  bodyRu: 'У тебя достаточно QP, регистрация открыта. Займи место на субботу прямо сейчас.',
};

export const REMINDER_1H_CONTENT: WlWaveContent = {
  titleEn: 'Weekend League starts in 1 hour!',
  titleKa: 'უიქენდის ლიგა 1 საათში იწყება!',
  bodyEn: 'You are registered — check-in opens shortly before kickoff. Get ready! 🏆',
  bodyKa: 'დარეგისტრირებული ხარ — ჩექინი დაწყებამდე ცოტა ხნით ადრე გაიხსნება. მოემზადე! 🏆',
  titleEs: '¡La Weekend League empieza en 1 hora!',
  titleTr: 'Weekend League 1 saat sonra başlıyor!',
  titlePt: 'A Weekend League começa em 1 hora!',
  titleDe: 'Die Weekend League beginnt in 1 Stunde!',
  titleFr: 'La Weekend League commence dans 1 heure !',
  titleId: "Weekend League dimulai dalam 1 jam!",
  titleAr: "ينطلق دوري نهاية الأسبوع خلال ساعة واحدة!",
  titleIt: 'La Weekend League inizia tra un’ora!',
  titleEl: 'Η Weekend League αρχίζει σε 1 ώρα!',
  titleRu: 'Weekend League начнётся через 1 час!',
  bodyEs: 'Estás inscrito: podrás confirmar tu asistencia poco antes del inicio. ¡Prepárate! 🏆',
  bodyTr: 'Kaydın var — giriş başlangıçtan kısa süre önce açılır. Hazır ol! 🏆',
  bodyPt: 'Você está inscrito — o check-in abre pouco antes do início da partida. Prepare-se! 🏆',
  bodyDe: 'Du bist angemeldet — der Check-in öffnet kurz vor Anpfiff. Mach dich bereit! 🏆',
  bodyFr: "Ton inscription est validée : le check-in ouvre peu avant le coup d’envoi. Prépare-toi ! 🏆",
  bodyId: "Kamu sudah terdaftar — check-in dibuka sesaat sebelum kick-off. Bersiaplah! 🏆",
  bodyAr: "تم تسجيلك — يُفتح تأكيد الحضور قبل انطلاق المباريات بوقت قصير. استعد! 🏆",
  bodyIt: 'Iscrizione confermata! Il check-in apre poco prima del calcio d’inizio. Preparati! 🏆',
  bodyEl: 'Έχεις εγγραφεί — το check-in ανοίγει λίγο πριν από τη σέντρα. Ετοιμάσου! 🏆',
  bodyRu: 'Ты зарегистрирован: отметиться можно будет незадолго до начала. Готовься! 🏆',
};

export const REMINDER_30M_CONTENT: WlWaveContent = {
  titleEn: 'Weekend League starts in 30 minutes!',
  titleKa: 'უიქენდის ლიგა 30 წუთში იწყება!',
  bodyEn: 'Almost time — do not miss check-in. Good luck! ⚽',
  bodyKa: 'თითქმის დროა — არ გამოტოვო ჩექინი. წარმატებები! ⚽',
  titleEs: '¡La Weekend League empieza en 30 minutos!',
  titleTr: 'Weekend League 30 dakika sonra başlıyor!',
  titlePt: 'A Weekend League começa em 30 minutos!',
  titleDe: 'Die Weekend League beginnt in 30 Minuten!',
  titleFr: 'La Weekend League commence dans 30 minutes !',
  titleId: "Weekend League dimulai dalam 30 menit!",
  titleAr: "ينطلق دوري نهاية الأسبوع خلال 30 دقيقة!",
  titleIt: 'La Weekend League inizia tra 30 minuti!',
  titleEl: 'Η Weekend League αρχίζει σε 30 λεπτά!',
  titleRu: 'Weekend League начнётся через 30 минут!',
  bodyEs: 'Ya casi: no te olvides de confirmar tu asistencia. ¡Suerte! ⚽',
  bodyTr: 'Az kaldı — giriş yapmayı unutma. Bol şans! ⚽',
  bodyPt: 'Quase lá — não perca o check-in. Boa sorte! ⚽',
  bodyDe: 'Gleich geht’s los — verpass den Check-in nicht. Viel Erfolg! ⚽',
  bodyFr: "C’est presque l’heure : ne rate pas le check-in. Bonne chance ! ⚽",
  bodyId: "Sebentar lagi — jangan sampai melewatkan check-in. Semoga berhasil! ⚽",
  bodyAr: "اقترب الموعد — لا تفوّت تأكيد الحضور. حظًا موفقًا! ⚽",
  bodyIt: 'Ci siamo quasi. Non dimenticare il check-in. In bocca al lupo! ⚽',
  bodyEl: 'Λίγο ακόμα — μην ξεχάσεις το check-in. Καλή επιτυχία! ⚽',
  bodyRu: 'Уже скоро: не пропусти отметку. Удачи! ⚽',
};

export const CHECKIN_OPEN_CONTENT: WlWaveContent = {
  titleEn: 'Check-in is open!',
  titleKa: 'ჩექინი გახსნილია!',
  bodyEn: 'Confirm your spot — the games start soon.',
  bodyKa: 'დაადასტურე მონაწილეობა — თამაშები მალე იწყება.',
  titleEs: '¡Ya puedes confirmar tu asistencia!',
  titleTr: 'Giriş açıldı!',
  titlePt: 'Check-in aberto!',
  titleDe: 'Der Check-in ist offen!',
  titleFr: 'Le check-in est ouvert !',
  titleId: "Check-in sudah dibuka!",
  titleAr: "تأكيد الحضور مفتوح!",
  titleIt: 'Il check-in è aperto!',
  titleEl: 'Το check-in είναι ανοιχτό!',
  titleRu: 'Отметка открыта!',
  bodyEs: 'Confirma tu plaza: los partidos empiezan pronto.',
  bodyTr: 'Yerini onayla — maçlar birazdan başlıyor.',
  bodyPt: 'Confirme sua vaga — as partidas começam em breve.',
  bodyDe: 'Bestätige deinen Platz — die Spiele beginnen bald.',
  bodyFr: 'Confirme ta place : les matchs commencent bientôt.',
  bodyId: "Konfirmasi tempatmu — pertandingan segera dimulai.",
  bodyAr: "أكد مقعدك — تبدأ المباريات قريبًا.",
  bodyIt: 'Conferma il tuo posto. Le partite iniziano tra poco.',
  bodyEl: 'Επιβεβαίωσε τη συμμετοχή σου — οι αγώνες αρχίζουν σύντομα.',
  bodyRu: 'Подтверди своё место: игры скоро начнутся.',
};

const GE_OFFSET_MS = 4 * 60 * 60 * 1000;
const GE_DAY_EN = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
// "On <day>" — Georgian marks it with the dative case, not a preposition.
const GE_DAY_KA = ['კვირას', 'ორშაბათს', 'სამშაბათს', 'ოთხშაბათს', 'ხუთშაბათს', 'პარასკევს', 'შაბათს'];
const GE_DAY_ES = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
const GE_DAY_TR = ['Pazar', 'Pazartesi', 'Salı', 'Çarşamba', 'Perşembe', 'Cuma', 'Cumartesi'];
const GE_DAY_PT = ['domingo', 'segunda-feira', 'terça-feira', 'quarta-feira', 'quinta-feira', 'sexta-feira', 'sábado'];
const GE_DAY_DE = ['Sonntag', 'Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag'];
const GE_DAY_ID = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
const GE_DAY_AR = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];
const GE_DAY_IT = ['domenica', 'lunedì', 'martedì', 'mercoledì', 'giovedì', 'venerdì', 'sabato'];
const GE_DAY_FR = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'];
const GE_DAY_EL = ['Κυριακή', 'Δευτέρα', 'Τρίτη', 'Τετάρτη', 'Πέμπτη', 'Παρασκευή', 'Σάββατο'];
// "On <day>": Russian takes the accusative with в/во.
const GE_DAY_RU = ['в воскресенье', 'в понедельник', 'во вторник', 'в среду', 'в четверг', 'в пятницу', 'в субботу'];

/** The final's start and check-in opening on the Georgia clock (fixed UTC+4).
 *  Seconds appear only when a compressed rehearsal is not on whole minutes,
 *  where 'HH:MM' would print an empty window like "22:00–22:00". */
function geFinalWindow(finalStartsAtMs: number, checkinWindowMs: number) {
  const seconds = finalStartsAtMs % 60_000 !== 0 || checkinWindowMs % 60_000 !== 0;
  const clock = (ms: number) => new Date(ms + GE_OFFSET_MS).toISOString().slice(11, seconds ? 19 : 16);
  const weekday = (ms: number) => new Date(ms + GE_OFFSET_MS).getUTCDay();
  const opensAtMs = finalStartsAtMs - checkinWindowMs;
  const start = clock(finalStartsAtMs);
  const opens = clock(opensAtMs);
  const startDay = weekday(finalStartsAtMs);
  const opensDay = weekday(opensAtMs);
  // A final just after midnight opens its check-in on the previous day: name
  // both days then, or a finalist reads the window as a day late.
  const window = (days: string[]) => (opensDay === startDay
    ? `${days[startDay]} ${opens}–${start}`
    : `${days[opensDay]} ${opens} – ${days[startDay]} ${start}`);
  const ptDay = (day: string) => day.endsWith('-feira') ? `na ${day}` : `no ${day}`;
  const windowPt = opensDay === startDay
    ? `${ptDay(GE_DAY_PT[startDay])}, das ${opens} às ${start}`
    : `${ptDay(GE_DAY_PT[opensDay])}, às ${opens} – ${ptDay(GE_DAY_PT[startDay])}, às ${start}`;
  const windowDe = opensDay === startDay
    ? `am ${GE_DAY_DE[startDay]} ${opens}–${start}`
    : `am ${GE_DAY_DE[opensDay]} ${opens} – am ${GE_DAY_DE[startDay]} ${start}`;
  // French writes the clock with an "h": 21h50.
  const startFr = start.replace(':', 'h');
  const opensFr = opens.replace(':', 'h');
  const windowFr = opensDay === startDay
    ? `${GE_DAY_FR[startDay]} de ${opensFr} à ${startFr}`
    : `${GE_DAY_FR[opensDay]} à ${opensFr} – ${GE_DAY_FR[startDay]} à ${startFr}`;
  const windowEl = opensDay === startDay
    ? `την ${GE_DAY_EL[startDay]} ${opens}–${start}`
    : `την ${GE_DAY_EL[opensDay]} ${opens} – την ${GE_DAY_EL[startDay]} ${start}`;
  return {
    start,
    opens,
    startFr,
    opensFr,
    dayEn: GE_DAY_EN[startDay],
    dayKa: GE_DAY_KA[startDay],
    dayEs: GE_DAY_ES[startDay],
    dayTr: GE_DAY_TR[startDay],
    dayPt: ptDay(GE_DAY_PT[startDay]),
    dayDe: GE_DAY_DE[startDay],
    dayId: GE_DAY_ID[startDay],
    dayAr: GE_DAY_AR[startDay],
    dayIt: GE_DAY_IT[startDay],
    dayFr: GE_DAY_FR[startDay],
    dayEl: `την ${GE_DAY_EL[startDay]}`,
    dayRu: GE_DAY_RU[startDay],
    windowEn: window(GE_DAY_EN),
    windowKa: window(GE_DAY_KA),
    windowEs: window(GE_DAY_ES.map((day) => `el ${day}`)),
    windowTr: window(GE_DAY_TR),
    windowPt,
    windowDe,
    windowId: window(GE_DAY_ID),
    windowAr: window(GE_DAY_AR),
    windowIt: window(GE_DAY_IT),
    windowFr,
    windowEl,
    windowRu: window(GE_DAY_RU),
  };
}

/**
 * Final-day copy is built from the tournament's own final start, never a
 * fixed day or hour: a notification is one stored string per language, so it
 * cannot follow the reader's timezone the way the app screens do. Georgian
 * copy gives the Georgia clock; English names the zone and sends the reader
 * to the app for their local time.
 *
 * 2026-08-09 lesson: 6 of 28 finalists missed the Sunday final because
 * nothing told them a SECOND check-in was required — the copy must carry
 * the exact window.
 */
export function qualifiedContent(finalStartsAtMs: number, checkinWindowMs: number): WlWaveContent {
  if (!Number.isFinite(finalStartsAtMs)) {
    return {
      titleEn: 'You made the final! You must check in again',
      titleKa: 'ფინალში გახვედი! ჩექინი ხელახლა არის საჭირო',
      bodyEn: 'You must check in AGAIN just before the final starts. Open the app for the exact time. Don’t be late!',
      bodyKa: 'ფინალის დაწყებამდე ჩექინი ხელახლა არის საჭირო. ზუსტი დრო ნახე აპლიკაციაში. არ დააგვიანო!',
      titleEs: '¡Estás en la final! Tienes que volver a confirmar tu asistencia',
      titleTr: 'Finaldesin! Yeniden giriş yapman gerekiyor',
      titlePt: 'Você chegou à final! Precisa fazer check-in novamente',
      titleDe: 'Du bist im Finale! Check-in erneut nötig',
      titleFr: 'Tu es en finale ! Tu dois refaire le check-in',
      titleId: "Kamu lolos ke final! Kamu harus check-in lagi",
      titleAr: "تأهلت إلى النهائي! يجب عليك تأكيد حضورك مجددًا",
      titleIt: 'Sei in finale! Ripeti il check-in',
      titleEl: 'Προκρίθηκες στον τελικό! Πρέπει να κάνεις check-in ξανά',
      titleRu: 'Ты в финале! Нужно отметиться ещё раз',
      bodyEs: 'Tienes que volver a confirmar tu asistencia justo antes de que empiece la final. Mira la hora exacta en la app. ¡No llegues tarde!',
      bodyTr: 'Final başlamadan hemen önce YENİDEN giriş yapmalısın. Kesin saati uygulamada gör. Geç kalma!',
      bodyPt: 'Você precisa fazer check-in DE NOVO pouco antes do início da final. Abra o app para ver o horário exato. Não se atrase!',
      bodyDe: 'Du musst kurz vor dem Finale ERNEUT einchecken. Die genaue Zeit findest du in der App. Komm nicht zu spät!',
      bodyFr: "Tu dois refaire le check-in juste avant le début de la finale. L’heure exacte est dans l’appli. Ne sois pas en retard !",
      bodyId: "Kamu harus check-in LAGI tepat sebelum final dimulai. Buka aplikasi untuk melihat waktu pastinya. Jangan terlambat!",
      bodyAr: "يجب عليك تأكيد حضورك مجددًا قبل بدء النهائي مباشرة. افتح التطبيق لمعرفة الموعد المحدد. لا تتأخر!",
      bodyIt: 'Devi rifare il check-in poco prima dell’inizio della finale. Controlla l’orario esatto nell’app. Non fare tardi!',
      bodyEl: 'Πρέπει να κάνεις check-in ΞΑΝΑ λίγο πριν αρχίσει ο τελικός. Άνοιξε την εφαρμογή για την ακριβή ώρα. Μην αργήσεις!',
      bodyRu: 'Прямо перед финалом нужно отметиться ЕЩЁ РАЗ. Точное время смотри в приложении. Не опоздай!',
    };
  }
  const { start, opens, startFr, opensFr, dayEn, dayKa, dayEs, dayTr, dayPt, dayDe, dayFr, dayId, dayAr, dayIt, dayEl, dayRu, windowEn, windowKa, windowEs, windowTr, windowPt, windowDe, windowFr, windowId, windowAr, windowIt, windowEl, windowRu } = geFinalWindow(finalStartsAtMs, checkinWindowMs);
  return {
    titleEn: `You made the final! Check in again ${windowEn} Georgia time`,
    titleKa: `ფინალში გახვედი! ჩექინი ${windowKa}`,
    bodyEn: `The final starts ${dayEn} at ${start} Georgia time (GMT+4) — the app shows it in your local time. You must check in AGAIN between ${opens} and ${start}. Don’t be late!`,
    bodyKa: `ფინალი ${dayKa} ${start}-ზეა და ჩექინი ხელახლა არის საჭირო — ${opens}-დან ${start}-მდე. არ დააგვიანო!`,
    titleEs: `¡Estás en la final! Confirma tu asistencia de nuevo ${windowEs}, hora de Georgia`,
    titleTr: `Finaldesin! Gürcistan saatiyle ${windowTr} arasında yeniden giriş yap`,
    titlePt: `Você chegou à final! Faça check-in novamente ${windowPt}, no horário da Geórgia`,
    titleDe: `Du bist im Finale! Checke ${windowDe} erneut ein (georgische Zeit)`,
    titleFr: `Tu es en finale ! Refais le check-in ${windowFr}, heure de Géorgie`,
    titleId: `Kamu lolos ke final! Check-in lagi ${windowId} waktu Georgia`,
    titleAr: `تأهلت إلى النهائي! أكد حضورك مجددًا ${windowAr} بتوقيت جورجيا`,
    titleIt: `Sei in finale! Ripeti il check-in ${windowIt}, ora della Georgia`,
    titleEl: `Προκρίθηκες στον τελικό! Κάνε ξανά check-in ${windowEl}, ώρα Γεωργίας`,
    titleRu: `Ты в финале! Отметься ещё раз ${windowRu} по времени Грузии`,
    bodyEs: `La final empieza el ${dayEs} a las ${start}, hora de Georgia (GMT+4); en la app la ves en tu hora local. Tienes que volver a confirmar tu asistencia entre las ${opens} y las ${start}. ¡No llegues tarde!`,
    bodyTr: `Final ${dayTr} günü Gürcistan saatiyle ${start} itibarıyla başlıyor (GMT+4); uygulamada kendi yerel saatinle görürsün. ${opens} ile ${start} arasında YENİDEN giriş yapmalısın. Geç kalma!`,
    bodyPt: `A final começa ${dayPt} às ${start}, no horário da Geórgia (GMT+4) — o app mostra o horário local para você. Você precisa fazer check-in DE NOVO entre ${opens} e ${start}. Não se atrase!`,
    bodyDe: `Das Finale beginnt am ${dayDe} um ${start} Uhr georgischer Zeit (GMT+4) — in der App siehst du deine Ortszeit. Du musst zwischen ${opens} und ${start} Uhr ERNEUT einchecken. Komm nicht zu spät!`,
    bodyFr: `La finale commence ${dayFr} à ${startFr}, heure de Géorgie (GMT+4) ; l’appli l’affiche à ton heure locale. Tu dois refaire le check-in entre ${opensFr} et ${startFr}. Ne sois pas en retard !`,
    bodyId: `Final dimulai ${dayId} pukul ${start} waktu Georgia (GMT+4) — aplikasi menampilkan waktunya sesuai waktu setempatmu. Kamu harus check-in LAGI antara ${opens} dan ${start}. Jangan terlambat!`,
    bodyAr: `يبدأ النهائي ${dayAr} في ${start} بتوقيت جورجيا (GMT+4) — يعرض التطبيق الموعد حسب توقيتك المحلي. يجب عليك تأكيد حضورك مجددًا بين ${opens} و${start}. لا تتأخر!`,
    bodyIt: `La finale inizia ${dayIt} alle ${start}, ora della Georgia (GMT+4). Nell’app trovi l’ora locale. Devi rifare il check-in tra le ${opens} e le ${start}. Non fare tardi!`,
    bodyEl: `Ο τελικός αρχίζει ${dayEl} στις ${start}, ώρα Γεωργίας (GMT+4) — η εφαρμογή δείχνει την τοπική σου ώρα. Πρέπει να κάνεις check-in ΞΑΝΑ από τις ${opens} έως τις ${start}. Μην αργήσεις!`,
    bodyRu: `Финал начнётся ${dayRu} в ${start} по времени Грузии (GMT+4), в приложении время показано по твоему часовому поясу. Нужно отметиться ЕЩЁ РАЗ с ${opens} до ${start}. Не опоздай!`,
  };
}

/** Absolute times, not "in 30 minutes" — the window-gated wave can first
 *  fire mid-window after a restart. No "today" either: a final just after
 *  midnight, or a reader abroad, is on another calendar day. */
export function finalReminder30mContent(finalStartsAtMs: number, checkinWindowMs: number): WlWaveContent {
  const { start, opens, startFr, opensFr } = geFinalWindow(finalStartsAtMs, checkinWindowMs);
  return {
    titleEn: `The final starts at ${start} Georgia time!`,
    titleKa: `ფინალი ${start}-ზე იწყება!`,
    bodyEn: `Check-in opens at ${opens} Georgia time (GMT+4). Open the app now so you don’t miss your seat. Good luck! 🍀`,
    bodyKa: `ჩემპიონი მალე გამოვლინდება. ჩექინი გაიხსნება ${opens}-ზე — შედი აპლიკაციაში ახლავე. წარმატებები! 🍀`,
    titleEs: `¡La final empieza a las ${start}, hora de Georgia!`,
    titleTr: `Final Gürcistan saatiyle ${start} itibarıyla başlıyor!`,
    titlePt: `A final começa às ${start}, horário da Geórgia!`,
    titleDe: `Das Finale beginnt um ${start} Uhr georgischer Zeit!`,
    titleFr: `La finale commence à ${startFr}, heure de Géorgie !`,
    titleId: `Final dimulai pukul ${start} waktu Georgia!`,
    titleAr: `يبدأ النهائي في ${start} بتوقيت جورجيا!`,
    titleIt: `La finale inizia alle ${start}, ora della Georgia!`,
    titleEl: `Ο τελικός αρχίζει στις ${start}, ώρα Γεωργίας!`,
    titleRu: `Финал начнётся в ${start} по времени Грузии!`,
    bodyEs: `Podrás confirmar tu asistencia a partir de las ${opens}, hora de Georgia (GMT+4). Entra ya en la app para no perder tu plaza. ¡Suerte! 🍀`,
    bodyTr: `Giriş Gürcistan saatiyle ${opens} itibarıyla açılıyor (GMT+4). Yerini kaçırmamak için uygulamayı şimdi aç. Bol şans! 🍀`,
    bodyPt: `O check-in abre às ${opens}, no horário da Geórgia (GMT+4). Abra o app agora para não perder sua vaga. Boa sorte! 🍀`,
    bodyDe: `Der Check-in öffnet um ${opens} Uhr georgischer Zeit (GMT+4). Öffne jetzt die App, damit du deinen Platz nicht verpasst. Viel Erfolg! 🍀`,
    bodyFr: `Le check-in ouvre à ${opensFr}, heure de Géorgie (GMT+4). Ouvre l’appli maintenant pour ne pas perdre ta place. Bonne chance ! 🍀`,
    bodyId: `Check-in dibuka pukul ${opens} waktu Georgia (GMT+4). Buka aplikasi sekarang agar kamu tidak kehilangan tempat. Semoga berhasil! 🍀`,
    bodyAr: `يُفتح تأكيد الحضور في ${opens} بتوقيت جورجيا (GMT+4). افتح التطبيق الآن حتى لا يفوتك مقعدك. حظًا موفقًا! 🍀`,
    bodyIt: `Il check-in apre alle ${opens}, ora della Georgia (GMT+4). Apri subito l’app per non perdere il tuo posto. In bocca al lupo! 🍀`,
    bodyEl: `Το check-in ανοίγει στις ${opens}, ώρα Γεωργίας (GMT+4). Άνοιξε τώρα την εφαρμογή για να μη χάσεις τη θέση σου. Καλή επιτυχία! 🍀`,
    bodyRu: `Отметка откроется в ${opens} по времени Грузии (GMT+4). Открой приложение сейчас, чтобы не потерять место. Удачи! 🍀`,
  };
}

export const FINAL_CHECKIN_CONTENT: WlWaveContent = {
  titleEn: 'Final check-in is open!',
  titleKa: 'ფინალის ჩექინი გახსნილია!',
  bodyEn: 'Confirm your seat in the final now.',
  bodyKa: 'დაადასტურე შენი ადგილი ფინალში ახლავე.',
  titleEs: '¡Ya puedes confirmar tu asistencia a la final!',
  titleTr: 'Final girişi açıldı!',
  titlePt: 'O check-in da final está aberto!',
  titleDe: 'Der Check-in fürs Finale ist offen!',
  titleFr: 'Le check-in de la finale est ouvert !',
  titleId: "Check-in final sudah dibuka!",
  titleAr: "تأكيد الحضور للنهائي مفتوح!",
  titleIt: 'Il check-in per la finale è aperto!',
  titleEl: 'Το check-in του τελικού είναι ανοιχτό!',
  titleRu: 'Отметка на финал открыта!',
  bodyEs: 'Confirma ahora tu plaza en la final.',
  bodyTr: 'Finaldeki yerini şimdi onayla.',
  bodyPt: 'Confirme agora sua vaga na final.',
  bodyDe: 'Bestätige jetzt deinen Platz im Finale.',
  bodyFr: 'Confirme ta place en finale maintenant.',
  bodyId: "Konfirmasi tempatmu di final sekarang.",
  bodyAr: "أكد مقعدك في النهائي الآن.",
  bodyIt: 'Conferma subito il tuo posto in finale.',
  bodyEl: 'Επιβεβαίωσε τώρα τη θέση σου στον τελικό.',
  bodyRu: 'Подтверди своё место в финале прямо сейчас.',
};

const STARTED_CONTENT: WlWaveContent = {
  titleEn: 'Weekend League is starting!',
  titleKa: 'უიქენდის ლიგა იწყება!',
  bodyEn: 'Check in now if you are registered — or watch the games live.',
  bodyKa: 'გაიარე ჩექინი თუ დარეგისტრირებული ხარ — ან უყურე თამაშებს ლაივში.',
  titleEs: '¡La Weekend League está empezando!',
  titleTr: 'Weekend League başlıyor!',
  titlePt: 'A Weekend League está começando!',
  titleDe: 'Die Weekend League beginnt!',
  titleFr: 'La Weekend League commence !',
  titleId: "Weekend League segera dimulai!",
  titleAr: "دوري نهاية الأسبوع على وشك الانطلاق!",
  titleIt: 'La Weekend League sta per iniziare!',
  titleEl: 'Η Weekend League αρχίζει!',
  titleRu: 'Weekend League начинается!',
  bodyEs: 'Si estás inscrito, confirma tu asistencia ahora, o mira los partidos en directo.',
  bodyTr: 'Kaydın varsa şimdi giriş yap — ya da maçları canlı izle.',
  bodyPt: 'Faça check-in agora se você está inscrito — ou assista às partidas ao vivo.',
  bodyDe: 'Checke jetzt ein, wenn du angemeldet bist — oder verfolge die Spiele live.',
  bodyFr: 'Fais ton check-in maintenant si tu participes, ou regarde les matchs en direct.',
  bodyId: "Check-in sekarang jika kamu sudah terdaftar — atau tonton pertandingannya secara langsung.",
  bodyAr: "أكد حضورك الآن إذا كنت مسجلًا — أو شاهد المباريات مباشرة.",
  bodyIt: 'Se partecipi, fai subito il check-in. Altrimenti segui le partite in diretta.',
  bodyEl: 'Κάνε τώρα check-in αν έχεις εγγραφεί — ή παρακολούθησε τους αγώνες ζωντανά.',
  bodyRu: 'Если ты зарегистрирован, отметься сейчас или смотри игры в прямом эфире.',
};

function sourceKey(tournamentId: string, kind: WlWaveKind): string {
  return `wl:${tournamentId}:${kind}`;
}

/** Insert the wave for every non-terminal entrant of the tournament. */
export async function wlNotifyEntrants(
  tournamentId: string,
  kind: WlWaveKind,
  content: WlWaveContent,
  stateFilter: string[] = ['entered', 'playing', 'finalist']
): Promise<number> {
  const key = sourceKey(tournamentId, kind);
  let total = 0;
  for (let batch = 0; batch < MAX_BATCHES_PER_PASS; batch += 1) {
    const inserted = await sql<{ id: string }[]>`
      INSERT INTO notifications (user_id, type, title, body, data, source_event_key)
      SELECT e.user_id, 'weekend_league',
             ${sql.json(wlLocalized(content).title as never)},
             ${sql.json(wlLocalized(content).body as never)},
             ${sql.json({ tournament_id: tournamentId, kind } as never)},
             ${key}
      FROM wl_entries e
      JOIN users u ON u.id = e.user_id
        AND u.is_ai = false AND u.is_seed = false AND u.is_deleted = false
        AND u.deleted_at IS NULL AND u.pending_deletion_at IS NULL
        AND u.is_banned = false
      WHERE e.tournament_id = ${tournamentId}
        AND e.state = ANY(${sql.array(stateFilter)})
        AND NOT EXISTS (
          SELECT 1 FROM notifications n
          WHERE n.user_id = e.user_id AND n.source_event_key = ${key}
        )
      LIMIT ${WAVE_BATCH_SIZE}
      ON CONFLICT (user_id, source_event_key) WHERE source_event_key IS NOT NULL
      DO NOTHING
      RETURNING id
    `;
    total += inserted.length;
    // Terminate on candidate exhaustion, not on inserted count: concurrent
    // workers make inserted < batch without meaning "done".
    if (inserted.length === 0) break;
  }
  if (total > 0) logger.info({ tournamentId, kind, total }, 'WL notification wave inserted');
  return total;
}

/**
 * Tournament-start announcement, reconciled by the orchestrator every pass
 * while check-in is open. Audience: entrants PLUS every human who played
 * ranked this accrual week (has a wl_qp row for the tournament's week) —
 * both index-backed reads, so no full users scan; "active player" here
 * means someone the event is actually relevant to. Entrants can check in,
 * the rest can spectate from the same tab.
 */
export async function wlEnsureStartedWave(tournamentId: string): Promise<number> {
  const key = sourceKey(tournamentId, 'started');
  const content = STARTED_CONTENT;
  let total = 0;
  for (let batch = 0; batch < MAX_BATCHES_PER_PASS; batch += 1) {
    const inserted = await sql<{ id: string }[]>`
      INSERT INTO notifications (user_id, type, title, body, data, source_event_key)
      SELECT c.user_id, 'weekend_league',
             ${sql.json(wlLocalized(content).title as never)},
             ${sql.json(wlLocalized(content).body as never)},
             ${sql.json({ tournament_id: tournamentId, kind: 'started' } as never)},
             ${key}
      FROM (
        SELECT e.user_id FROM wl_entries e
        WHERE e.tournament_id = ${tournamentId}
          AND e.state IN ('entered', 'playing', 'finalist')
        UNION
        SELECT q.user_id FROM wl_qp q
        JOIN wl_tournaments t ON t.id = ${tournamentId} AND t.week_key = q.week_key
      ) c
      JOIN users u ON u.id = c.user_id
        AND u.is_ai = false AND u.is_seed = false AND u.is_deleted = false
        AND u.deleted_at IS NULL AND u.pending_deletion_at IS NULL
        AND u.is_banned = false
      WHERE NOT EXISTS (
        SELECT 1 FROM notifications n
        WHERE n.user_id = c.user_id AND n.source_event_key = ${key}
      )
      LIMIT ${WAVE_BATCH_SIZE}
      ON CONFLICT (user_id, source_event_key) WHERE source_event_key IS NOT NULL
      DO NOTHING
      RETURNING id
    `;
    total += inserted.length;
    if (inserted.length === 0) break;
  }
  if (total > 0) logger.info({ tournamentId, total }, 'WL started wave inserted');
  return total;
}


/**
 * Email leg of a reminder wave: same audience contract as wlNotifyEntrants
 * (non-terminal entrants, human-only guards), idempotent per recipient via
 * wl_email_log. Sends are paced per pass (the orchestrator re-runs the wave
 * until candidate exhaustion). Every attempt is recorded: failures keep
 * sent_at NULL and count attempts, retried until a cap of 5 so dead
 * addresses leave the candidate window. When no email provider is
 * configured this is a no-op that records nothing.
 */
/** Owner-approved layout (2026-08-03): Georgian first, English in grey
 *  below, one green CTA into the events tab. */
export function wlEmailHtml(subject: WlWaveContent, unsubUrl?: string | null): string {
  return `
    <div style="font-family: sans-serif; max-width: 560px; margin: 0 auto; padding: 24px 16px;">
      <div style="font-size: 26px; margin-bottom: 8px;">🏆</div>
      <h2 style="margin: 0 0 6px; color: #111;">${subject.titleKa}</h2>
      <p style="margin: 0 0 20px; color: #444; line-height: 1.5;">${subject.bodyKa}</p>
      <h3 style="margin: 0 0 4px; color: #888; font-weight: 600;">${subject.titleEn}</h3>
      <p style="margin: 0 0 20px; color: #888; line-height: 1.5;">${subject.bodyEn}</p>
      <a href="https://quizball.io/events" style="display: inline-block; background: #38B60E; color: #fff; padding: 13px 26px; border-radius: 10px; text-decoration: none; font-weight: 700;">ითამაშე</a>${
        unsubUrl ? `
      <p style="margin: 20px 0 0; color: #bbb; font-size: 12px;"><a href="${unsubUrl}" style="color: #bbb;">გამოწერის გაუქმება · Unsubscribe</a></p>` : ''
      }
    </div>`;
}

/** One language alone for a reader of es, tr, ru, pt, de, fr, el, it or id; everyone else keeps the two-language email above. */
export function wlEmailFor(content: WlWaveContent, preferredLanguage: string | null): { subject: string; html: string } {
  const lang = singleLanguageEmail(preferredLanguage);
  if (!lang) return { subject: content.titleEn, html: wlEmailHtml(content) };
  const { title, body } = wlLocalized(content);
  return {
    subject: title[lang],
    html: `
    <div${lang === 'ar' ? ' lang="ar" dir="rtl"' : ''} style="font-family: sans-serif; max-width: 560px; margin: 0 auto; padding: 24px 16px;">
      <div style="font-size: 26px; margin-bottom: 8px;">🏆</div>
      <h2 style="margin: 0 0 6px; color: #111;">${title[lang]}</h2>
      <p style="margin: 0 0 20px; color: #444; line-height: 1.5;">${body[lang]}</p>
      <a href="https://quizball.io/events" style="display: inline-block; background: #38B60E; color: #fff; padding: 13px 26px; border-radius: 10px; text-decoration: none; font-weight: 700;">${EMAIL_COPY[lang].wlEmailCta}</a>
    </div>`,
  };
}

export async function wlEmailEntrants(
  tournamentId: string,
  kind: WlWaveKind,
  subject: WlWaveContent,
  stateFilter: string[] = ['entered', 'playing', 'finalist']
): Promise<number> {
  const { emailEnabled, sendEmail } = await import('../../core/email.js');
  if (!emailEnabled()) return 0;
  // Hard guard, independent of the caller: a TEST tournament must never send
  // email. Load-test fleets create hundreds of synthetic users with real
  // addresses, and one 500-player run exhausted a day's provider quota.
  const [testRow] = await sql<Array<{ is_test: boolean }>>`
    SELECT is_test FROM wl_tournaments WHERE id = ${tournamentId}
  `;
  if (testRow?.is_test) return 0;
  const key = sourceKey(tournamentId, kind);
  const EMAILS_PER_PASS = 40;
  // The orchestrator holds a TTL lock across this pass: the batch is
  // TIME-boxed (not just count-boxed) so slow provider responses can never
  // starve the lock — leftovers go out on the next pass.
  const passDeadline = Date.now() + 8_000;
  const candidates = await sql<Array<{ user_id: string; email: string | null; nickname: string | null; preferred_language: string | null }>>`
    SELECT e.user_id, u.email, u.nickname, u.preferred_language
    FROM wl_entries e
    JOIN users u ON u.id = e.user_id
      AND u.is_ai = false AND u.is_seed = false AND u.is_deleted = false
      AND u.deleted_at IS NULL AND u.pending_deletion_at IS NULL
      AND u.is_banned = false
    WHERE e.tournament_id = ${tournamentId}
      AND e.state = ANY(${sql.array(stateFilter)})
      AND u.email IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM wl_email_log l
        WHERE l.user_id = e.user_id AND l.source_event_key = ${key}
          AND (l.sent_at IS NOT NULL OR l.attempts >= 5)
      )
    ORDER BY e.user_id
    LIMIT ${EMAILS_PER_PASS}
  `;
  let sent = 0;
  for (const c of candidates) {
    if (Date.now() > passDeadline) break;
    if (!c.email) continue;
    const ok = await sendEmail({
      to: c.email,
      idempotencyKey: `${key}:${c.user_id}`,
      ...wlEmailFor(subject, c.preferred_language),
    });
    // Success and failure BOTH leave durable state: failures count attempts
    // (retried until the cap, then excluded), so dead addresses can never
    // occupy the candidate window and starve later entrants.
    await sql`
      INSERT INTO wl_email_log (user_id, source_event_key, sent_at, attempts)
      VALUES (${c.user_id}, ${key}, ${ok ? new Date() : null}, 1)
      ON CONFLICT (user_id, source_event_key) DO UPDATE SET
        sent_at = COALESCE(wl_email_log.sent_at, EXCLUDED.sent_at),
        attempts = wl_email_log.attempts + 1,
        last_attempt_at = now()
    `;
    if (ok) sent += 1;
  }
  if (sent > 0) logger.info({ tournamentId, kind, sent }, 'WL reminder emails sent');
  return sent;
}


/**
 * Entry-opened announcement to QP-QUALIFIED players only (owner decision
 * 2026-08-03): users whose current accrual balance meets the tournament's
 * entry target and who have not already entered. In-app + email, both
 * recipient-idempotent through the same keys as every other wave.
 */
export async function wlNotifyQualifiedEntryOpen(
  tournamentId: string,
  qpTarget: number
): Promise<void> {
  const key = sourceKey(tournamentId, 'entry_open');
  const content = ENTRY_OPEN_CONTENT;
  for (let batch = 0; batch < MAX_BATCHES_PER_PASS; batch += 1) {
    const inserted = await sql<{ id: string }[]>`
      INSERT INTO notifications (user_id, type, title, body, data, source_event_key)
      SELECT q.user_id, 'weekend_league',
             ${sql.json(wlLocalized(content).title as never)},
             ${sql.json(wlLocalized(content).body as never)},
             ${sql.json({ tournament_id: tournamentId, kind: 'entry_open' } as never)},
             ${key}
      FROM (
        SELECT a.user_id
        FROM wl_qp_awards a
        WHERE NOT EXISTS (
          SELECT 1 FROM wl_qp_resets r
          WHERE r.user_id = a.user_id AND r.reset_at >= a.created_at
        )
        GROUP BY a.user_id
        HAVING SUM(a.points) >= ${qpTarget}
      ) q
      JOIN users u ON u.id = q.user_id
        AND u.is_ai = false AND u.is_seed = false AND u.is_deleted = false
        AND u.deleted_at IS NULL AND u.pending_deletion_at IS NULL
        AND u.is_banned = false
      WHERE NOT EXISTS (
        SELECT 1 FROM wl_entries e
        WHERE e.tournament_id = ${tournamentId} AND e.user_id = q.user_id
      )
      AND NOT EXISTS (
        SELECT 1 FROM notifications n
        WHERE n.user_id = q.user_id AND n.source_event_key = ${key}
      )
      LIMIT ${WAVE_BATCH_SIZE}
      ON CONFLICT (user_id, source_event_key) WHERE source_event_key IS NOT NULL
      DO NOTHING
      RETURNING id
    `;
    if (inserted.length === 0) break;
  }

  // Email leg: same qualified audience, wl_email_log attempt semantics.
  // This wave reaches users who have NOT entered — promotional, so it honors
  // marketing opt-outs and carries unsubscribe links, unlike the entrant
  // reminders (transactional: the user registered for the event).
  const { emailEnabled, emailUnsubEnabled, sendEmail, unsubscribeUrl, marketingEmailHeaders } = await import('../../core/email.js');
  if (!emailEnabled()) return;
  if (!emailUnsubEnabled()) {
    logger.warn({ tournamentId }, 'WL entry-open emails skipped: no unsubscribe secret configured');
    return;
  }
  const passDeadline = Date.now() + 8_000;
  const candidates = await sql<Array<{ user_id: string; email: string | null }>>`
    SELECT q.user_id, u.email
    FROM (
      SELECT a.user_id
      FROM wl_qp_awards a
      WHERE NOT EXISTS (
        SELECT 1 FROM wl_qp_resets r
        WHERE r.user_id = a.user_id AND r.reset_at >= a.created_at
      )
      GROUP BY a.user_id
      HAVING SUM(a.points) >= ${qpTarget}
    ) q
    JOIN users u ON u.id = q.user_id
      AND u.is_ai = false AND u.is_seed = false AND u.is_deleted = false
      AND u.deleted_at IS NULL AND u.pending_deletion_at IS NULL
      AND u.is_banned = false
    WHERE u.email IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM email_unsubscribes x WHERE x.user_id = q.user_id
      )
      AND NOT EXISTS (
        SELECT 1 FROM wl_entries e
        WHERE e.tournament_id = ${tournamentId} AND e.user_id = q.user_id
      )
      AND NOT EXISTS (
        SELECT 1 FROM wl_email_log l
        WHERE l.user_id = q.user_id AND l.source_event_key = ${key}
          AND (l.sent_at IS NOT NULL OR l.attempts >= 5)
      )
      AND NOT EXISTS (
        SELECT 1 FROM retention_email_assignments r
        WHERE r.user_id = q.user_id
          AND r.assigned_at >= NOW() - make_interval(days => ${config.RETENTION_EMAIL_FREQUENCY_DAYS})
      )
    ORDER BY q.user_id
    LIMIT 40
  `;
  let sent = 0;
  for (const c of candidates) {
    if (Date.now() > passDeadline) break;
    if (!c.email) continue;
    const ok = await sendEmail({
      to: c.email,
      idempotencyKey: `${key}:${c.user_id}`,
      subject: content.titleEn,
      html: wlEmailHtml(content, unsubscribeUrl(c.user_id)),
      headers: marketingEmailHeaders(c.user_id),
    });
    await sql`
      INSERT INTO wl_email_log (user_id, source_event_key, sent_at, attempts)
      VALUES (${c.user_id}, ${key}, ${ok ? new Date() : null}, 1)
      ON CONFLICT (user_id, source_event_key) DO UPDATE SET
        sent_at = COALESCE(wl_email_log.sent_at, EXCLUDED.sent_at),
        attempts = wl_email_log.attempts + 1,
        last_attempt_at = now()
    `;
    if (ok) sent += 1;
  }
  if (sent > 0) logger.info({ tournamentId, sent }, 'WL entry-open qualified emails sent');
}
