/**
 * S1 (03/12/2026): five Stripe events that only SYNCHRONISE state also send e-mails to real addresses — abandoned
 * checkout (`checkout.session.expired`), supplier KYC day-0 (`account.updated`), subscription suspended / reactivated
 * / grace notices (`customer.subscription.*`, `invoice.payment_failed`), order cancelled after failed payments.
 * Affisell production runs on Stripe TEST: those events describe test objects, and a person behind the test address
 * would receive a real e-mail about something that never happened with real money.
 *
 * Rule: for these event types, an event that is not explicitly live (`livemode !== true`) processes its database
 * effects as before but sends NO e-mail — unless `STRIPE_TEST_EVENT_EMAILS=on` (exactly) is set, e.g. on staging to
 * test the e-mails themselves. Live events are never affected. Every suppression is logged.
 */
export const STRIPE_SYNC_EVENTS_WITH_EMAILS = [
  "checkout.session.expired",
  "account.updated",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "invoice.payment_failed",
] as const

export function stripeTestEventEmailsEnabled(raw: string | undefined = process.env.STRIPE_TEST_EVENT_EMAILS): boolean {
  return raw?.trim() === "on"
}

/** Pure: must the e-mails of this event be suppressed? */
export function suppressStripeEventEmails(
  event: { type: string; livemode?: boolean | null },
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (!(STRIPE_SYNC_EVENTS_WITH_EMAILS as readonly string[]).includes(event.type)) return false
  if (event.livemode === true) return false
  return !stripeTestEventEmailsEnabled(env.STRIPE_TEST_EVENT_EMAILS)
}

export function logSuppressedStripeEventEmail(event: { id: string; type: string }, what: string) {
  console.log("[stripe-test-event-emails]", { result: "email_suppressed", eventId: event.id, type: event.type, what })
}
