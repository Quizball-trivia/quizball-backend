# Quizball Premium sandbox

Use the local Season 3 web development build and a loopback PostgreSQL database with the ranked ticket cap and `20261216160000_premium_test_and_ranked_entries.sql` migrations applied. The API requires `NODE_ENV=local`, `PREMIUM_TEST_ENABLED=true` and a Stripe sandbox secret in `STRIPE_SECRET_KEY`. Set `PREMIUM_TEST_RETURN_ORIGIN` to the local web origin if it differs from `http://127.0.0.1:3015`. Use the same host when signing in.

Enable Season 3 Play with tickets on, and enable Road, Items and Rewards with a current season and its product catalog. The shared Auction and Grid ticket rule follows the Season 3 Play and ticket switches independently of sandbox billing.

## Exercise the flow

1. Sign in and open Store, or start a ranked game with zero tickets. Choose Get Premium. Verify that the button is marked Stripe test mode.
2. Choose $4.99 monthly or $39.99 yearly. Use [Stripe test payment details](https://docs.stripe.com/testing) in the hosted sandbox.
3. After returning to Store, verify the plan and renewal date. The return URL triggers verification. Only the backend can activate benefits after it checks the Stripe subscription and paid invoice. Use Check status if confirmation is delayed.
4. Verify ranked entry at zero tickets, priority within each eligible queue, hidden manual ad slots and unchanged Season Pass ownership. The pass is sold separately for coins (SEASON_PASS_PRICE_COINS defaults to 10,000). It unlocks remaining season cosmetics, which can also be earned by level. Cancel renewal in Store and verify the end date. Resume before that date to keep renewing.
5. End the subscription in the sandbox to exercise immediate loss of access. The local reconciler checks pending sessions roughly every 30 seconds and active subscriptions roughly every three minutes. Signed webhooks and a successful Checkout return can refresh earlier. The wallet rechecks active subscriptions at expiry or within five minutes. A separately purchased pass and its cosmetics stay in the account.

A free player spends one ticket per ranked Kick Off match, Auction match or Tic-Tac-Toe series. Starting a new ranked rematch counts again. Practice, friendly rooms, reconnects and subsequent boards in one series have no additional charge. The balance caps at three and refills on the shared four-hour schedule.

## Regression tests

Point `ZONE_ITEMS_TEST_DATABASE_URL` at a disposable, migrated local schema clone named `quizball_room_test_*`. Run `npx vitest run tests/store/premium-ranked.integration.test.ts` in the API repository. These tests use PostgreSQL and a stub Stripe client. They do not contact a payment provider. The web tests are in `src/features/play/__tests__/PlayHome.tickets.test.tsx` and `src/features/store/__tests__/premiumBilling.test.tsx`.
