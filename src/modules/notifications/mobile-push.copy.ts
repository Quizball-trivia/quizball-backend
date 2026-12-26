export const PUSH_LOCALES = ['en', 'ka', 'es', 'tr', 'ru', 'pt', 'de', 'fr', 'el', 'it', 'id', 'ar'] as const;
export type PushLocale = (typeof PUSH_LOCALES)[number];
export type PushText = Record<PushLocale, string>;
export interface PushCopy { title: PushText; body: PushText }

const ruDays = (n: number) => `${n} ${{ one: 'день', few: 'дня', many: 'дней', other: 'дня', zero: 'дней', two: 'дня' }[new Intl.PluralRules('ru').select(n)]}`;
const arDays = (n: number) => {
  if (n === 1) return 'يوم واحد';
  if (n === 2) return 'يومين';
  const form = new Intl.PluralRules('ar').select(n);
  return `${n} ${form === 'few' ? 'أيام' : form === 'many' ? 'يومًا' : 'يوم'}`;
};

export const dailyCopy: PushCopy = {
  title: {
    en: 'New daily challenges are up',
    ka: 'ახალი დღიური გამოწვევები უკვე გელოდება',
    es: 'Ya están los nuevos desafíos diarios',
    tr: 'Yeni günlük meydan okumalar hazır',
    ru: 'Новые ежедневные испытания уже здесь',
    pt: 'Os novos desafios diários chegaram',
    de: 'Neue Tages-Challenges sind da',
    fr: 'Les nouveaux défis du jour sont là',
    el: 'Οι νέες καθημερινές προκλήσεις είναι εδώ',
    it: 'Le nuove sfide giornaliere sono arrivate',
    id: 'Tantangan harian baru sudah hadir',
    ar: 'وصلت التحديات اليومية الجديدة',
  },
  body: {
    en: 'You haven’t played today’s games yet. How many can you solve?',
    ka: 'დღევანდელი თამაშები ჯერ არ გითამაშია. რამდენს ამოხსნი?',
    es: 'Aún no has jugado los de hoy. ¿Cuántos puedes resolver?',
    tr: 'Bugünün oyunlarını henüz oynamadın. Kaçını çözebilirsin?',
    ru: 'Сегодняшние игры ждут тебя. Сколько сможешь решить?',
    pt: 'Você ainda não jogou os de hoje. Quantos consegue resolver?',
    de: 'Du hast die heutigen Spiele noch nicht gespielt. Wie viele schaffst du?',
    fr: 'Tu n’as pas encore relevé ceux d’aujourd’hui. Combien peux-tu en réussir ?',
    el: 'Δεν έχεις παίξει ακόμα τα σημερινά παιχνίδια. Πόσα μπορείς να λύσεις;',
    it: 'Non hai ancora giocato a quelle di oggi. Quante ne risolvi?',
    id: 'Kamu belum memainkan game hari ini. Berapa yang bisa kamu selesaikan?',
    ar: 'لم تلعب تحديات اليوم بعد. كم تحديًا يمكنك إكماله؟',
  },
};

/** `days`: the streak's length before today's Longshot. Says "keep", never "lose": a freeze may still cover today. */
export const streakCopy = (days: number): PushCopy => ({
  title: {
    en: `Keep your ${days}-day streak`,
    ka: `შეინარჩუნე ${days}-დღიანი სერია`,
    es: `Mantén tu racha de ${days} días`,
    tr: `${days} günlük serini koru`,
    ru: `Твоя серия: ${ruDays(days)}`,
    pt: `Mantenha sua sequência de ${days} dias`,
    de: `Halte deine ${days}-Tage-Serie`,
    fr: `Garde ta série de ${days} jours`,
    el: `Κράτα το σερί σου ${days} ημερών`,
    it: `Mantieni la tua serie di ${days} giorni`,
    id: `Jaga rentetan ${days} harimu`,
    ar: `حافظ على سلسلتك من ${arDays(days)}`,
  },
  body: {
    en: 'Finish today’s Longshot to keep it going.',
    ka: 'დაასრულე დღევანდელი Longshot და სერია გაგრძელდება.',
    es: 'Completa el Longshot de hoy para que siga.',
    tr: 'Devam etmesi için bugünkü Longshot’ı tamamla.',
    ru: 'Заверши сегодняшний Longshot, чтобы продолжить её.',
    pt: 'Conclua o Longshot de hoje para continuar.',
    de: 'Schließe das heutige Longshot ab, damit sie weiterläuft.',
    fr: 'Termine le Longshot du jour pour la prolonger.',
    el: 'Ολοκλήρωσε το σημερινό Longshot για να συνεχιστεί.',
    it: 'Completa il Longshot di oggi per continuarla.',
    id: 'Selesaikan Longshot hari ini agar tetap berlanjut.',
    ar: 'أكمل Longshot اليوم لتستمر سلسلتك.',
  },
});

export const friendRequestCopy = (name: string): PushCopy => ({
  title: {
    en: 'New friend request',
    ka: 'ახალი მეგობრობის მოთხოვნა',
    es: 'Nueva solicitud de amistad',
    tr: 'Yeni arkadaşlık isteği',
    ru: 'Новая заявка в друзья',
    pt: 'Novo pedido de amizade',
    de: 'Neue Freundschaftsanfrage',
    fr: 'Nouvelle demande d’ami',
    el: 'Νέο αίτημα φιλίας',
    it: 'Nuova richiesta di amicizia',
    id: 'Permintaan pertemanan baru',
    ar: 'طلب صداقة جديد',
  },
  body: {
    en: `${name} wants to be your friend.`,
    ka: `${name} გიგზავნის მეგობრობის მოთხოვნას.`,
    es: `${name} te envió una solicitud de amistad.`,
    tr: `${name} seninle arkadaş olmak istiyor.`,
    ru: `${name} хочет добавить тебя в друзья.`,
    pt: `${name} enviou um pedido de amizade para você.`,
    de: `${name} möchte mit dir befreundet sein.`,
    fr: `${name} veut t’ajouter à ses amis.`,
    el: `Έχεις αίτημα φιλίας από: ${name}.`,
    it: `${name} vuole aggiungerti agli amici.`,
    id: `${name} ingin berteman denganmu.`,
    ar: `وصلك طلب صداقة من ${name}.`,
  },
});

export const friendAcceptedCopy = (name: string): PushCopy => ({
  title: {
    en: 'Friend request accepted',
    ka: 'მეგობრობის მოთხოვნა მიღებულია',
    es: 'Solicitud de amistad aceptada',
    tr: 'Arkadaşlık isteği kabul edildi',
    ru: 'Заявка в друзья принята',
    pt: 'Pedido de amizade aceito',
    de: 'Freundschaftsanfrage angenommen',
    fr: 'Demande d’ami acceptée',
    el: 'Το αίτημα φιλίας έγινε δεκτό',
    it: 'Richiesta di amicizia accettata',
    id: 'Permintaan pertemanan diterima',
    ar: 'تم قبول طلب الصداقة',
  },
  body: {
    en: `You and ${name} are now friends. Invite them to a game.`,
    ka: `შენ და ${name} უკვე მეგობრები ხართ. მოიწვიე თამაშში.`,
    es: `${name} aceptó tu solicitud. Envía una invitación para jugar.`,
    tr: `${name} ile artık arkadaşsınız. Onu bir oyuna davet et.`,
    ru: `Теперь ты и ${name} — друзья. Отправь приглашение в игру.`,
    pt: `${name} aceitou seu pedido. Envie um convite para jogar.`,
    de: `Du und ${name} seid jetzt befreundet. Schick eine Einladung zum Spiel.`,
    fr: `${name} a accepté ta demande. Envoie une invitation à jouer.`,
    el: `Εσύ και ${name} είστε πλέον φίλοι. Στείλε πρόσκληση για παιχνίδι.`,
    it: `${name} ha accettato la tua richiesta. Manda un invito a giocare.`,
    id: `Kamu dan ${name} sekarang berteman. Ajak bermain, yuk.`,
    ar: `أنت و${name} أصدقاء الآن. أرسل دعوة للعب.`,
  },
});

export const gameInviteCopy = (name: string): PushCopy => ({
  title: {
    en: `${name} invites you to play`,
    ka: `${name} თამაშში გიწვევს`,
    es: `${name} te invita a jugar`,
    tr: `${name} seni oyuna davet ediyor`,
    ru: `${name} приглашает тебя в игру`,
    pt: `${name} convidou você para jogar`,
    de: `${name} lädt dich zum Spiel ein`,
    fr: `${name} t’invite à jouer`,
    el: `Πρόσκληση για παιχνίδι: ${name}`,
    it: `${name} ti invita a giocare`,
    id: `${name} mengajakmu bermain`,
    ar: `دعوة للعب من ${name}`,
  },
  body: {
    en: 'The invite lasts 5 minutes. Tap to join.',
    ka: 'მოწვევა 5 წუთი მოქმედებს. შეეხე და შემოუერთდი.',
    es: 'La invitación dura 5 minutos. Toca para unirte.',
    tr: 'Davet 5 dakika geçerli. Katılmak için dokun.',
    ru: 'Приглашение действует 5 минут. Нажми, чтобы присоединиться.',
    pt: 'O convite vale por 5 minutos. Toque para entrar.',
    de: 'Die Einladung gilt 5 Minuten. Tippe, um beizutreten.',
    fr: 'L’invitation est valable 5 minutes. Touche pour rejoindre.',
    el: 'Η πρόσκληση ισχύει για 5 λεπτά. Πάτησε για συμμετοχή.',
    it: 'L’invito vale 5 minuti. Tocca per unirti.',
    id: 'Undangan berlaku 5 menit. Ketuk untuk bergabung.',
    ar: 'الدعوة صالحة لمدة 5 دقائق. اضغط للانضمام.',
  },
});
