/** The languages the web is in; the buyer's one localises Stripe's Checkout page and the waiver line on it. */
export const CHECKOUT_LOCALES = ['en', 'de', 'el', 'es', 'fr', 'ar', 'id', 'it', 'ka', 'pt', 'ru', 'tr'] as const;
export type CheckoutLocale = (typeof CHECKOUT_LOCALES)[number];
