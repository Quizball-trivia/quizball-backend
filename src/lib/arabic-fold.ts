/** Equivalent Arabic keyboard inputs, preserving dots and the distinction between ة and ه. */
export function foldArabic(text: string): string {
  if (!/[\u0600-\u06ff\u200E\u200F\u202A-\u202E\u2066-\u2069]/u.test(text)) return text;
  return text
    .replace(/[ـً-ٰٟ\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu, '')
    .replace(/[أإآٱ]/gu, 'ا')
    .replace(/[ىی]/gu, 'ي')
    .replace(/ک/gu, 'ك')
    .replace(/[٠-٩۰-۹]/gu, digit => String(digit.charCodeAt(0) & 15));
}
