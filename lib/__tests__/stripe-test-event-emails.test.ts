import { beforeEach, describe, expect, it, vi } from "vitest"
import type Stripe from "stripe"

const h = vi.hoisted(() => ({
  expired: [] as Array<{ sendEmail?: boolean }>,
  invoice: [] as Array<{ sendEmail?: boolean }>,
  kycEmails: 0,
  legalAccept: 0,
}))

vi.mock("@/lib/prisma", () => ({
  prisma: {
    processedWebhook: { findUnique: vi.fn(async () => null), upsert: vi.fn() },
    $transaction: async (fn: (tx: unknown) => Promise<void>) =>
      fn({ processedWebhook: { findUnique: vi.fn(async () => null), upsert: vi.fn(async () => ({})), updateMany: vi.fn(async () => ({ count: 1 })) } }),
  },
}))
vi.mock("@/lib/stripe-checkout-session-expired", () => ({
  handleStripeCheckoutSessionExpired: vi.fn(async (_s: unknown, o: { sendEmail?: boolean } = {}) => void h.expired.push(o)),
}))
vi.mock("@/lib/stripe-invoice-payment-failed", () => ({
  handleStripeInvoicePaymentFailed: vi.fn(async (_i: unknown, o: { sendEmail?: boolean } = {}) => void h.invoice.push(o)),
}))
vi.mock("@/lib/emails/supplier-kyc-webhook", () => ({ handleSupplierKycTransfersActive: vi.fn(async () => void h.kycEmails++) }))
vi.mock("@/lib/legal/stripe-kyc-legal-acceptance", () => ({ autoAcceptBaseLegalOnStripeKyc: vi.fn(async () => void h.legalAccept++) }))
vi.mock("@/lib/marketplace-checkout-fulfill", () => ({ ensureMarketplaceCheckoutFulfilled: vi.fn(), marketplaceCheckoutNeedsFulfillment: vi.fn() }))
vi.mock("@/lib/transfers/schedule-from-checkout", () => ({ scheduleMarketplaceTransferAttempts: vi.fn() }))
vi.mock("@/inngest/client", () => ({ inngest: { send: vi.fn() } }))

import { STRIPE_SYNC_EVENTS_WITH_EMAILS, suppressStripeEventEmails } from "@/lib/stripe-test-event-emails"

const ev = (type: string, livemode: boolean | undefined, object: Record<string, unknown> = { id: "obj_1" }) =>
  ({ id: `evt_${type}_${String(livemode)}`, type, livemode, data: { object } }) as unknown as Stripe.Event

describe("S1 — e-mails of Stripe TEST synchronisation events are suppressed (database effects unchanged)", () => {
  beforeEach(() => {
    h.expired = []
    h.invoice = []
    h.kycEmails = 0
    h.legalAccept = 0
    delete process.env.STRIPE_TEST_EVENT_EMAILS
    vi.spyOn(console, "log").mockImplementation(() => {})
  })

  it("pure rule: only the 5 synchronisation types, only when not explicitly live, unless STRIPE_TEST_EVENT_EMAILS=on", () => {
    for (const t of STRIPE_SYNC_EVENTS_WITH_EMAILS) {
      expect(suppressStripeEventEmails({ type: t, livemode: false }, {})).toBe(true)
      expect(suppressStripeEventEmails({ type: t, livemode: undefined }, {})).toBe(true)
      expect(suppressStripeEventEmails({ type: t, livemode: true }, {})).toBe(false)
      expect(suppressStripeEventEmails({ type: t, livemode: false }, { STRIPE_TEST_EVENT_EMAILS: "on" })).toBe(false)
      expect(suppressStripeEventEmails({ type: t, livemode: false }, { STRIPE_TEST_EVENT_EMAILS: "yes" })).toBe(true)
    }
    for (const t of ["checkout.session.completed", "charge.refunded", "charge.dispute.created", "payment_intent.succeeded"]) {
      expect(suppressStripeEventEmails({ type: t, livemode: false }, {})).toBe(false)
    }
  })

  it("checkout.session.expired: test → handler told not to e-mail; live → e-mails as before", async () => {
    const { processStripeWebhookEvent } = await import("@/lib/stripe-webhook-processor")
    await processStripeWebhookEvent(ev("checkout.session.expired", false))
    await processStripeWebhookEvent(ev("checkout.session.expired", true))
    expect(h.expired).toEqual([{ sendEmail: false }, { sendEmail: true }])
  }, 60_000)

  it("invoice.payment_failed: test → no payment-failed / cancellation e-mail", async () => {
    const { processStripeWebhookEvent } = await import("@/lib/stripe-webhook-processor")
    await processStripeWebhookEvent(ev("invoice.payment_failed", false, { id: "in_1", billing_reason: "manual" }))
    await processStripeWebhookEvent(ev("invoice.payment_failed", true, { id: "in_2", billing_reason: "manual" }))
    expect(h.invoice).toEqual([{ sendEmail: false }, { sendEmail: true }])
  })

  it("account.updated: test → legal acceptance still recorded, day-0 e-mail not sent", async () => {
    const { processStripeWebhookEvent } = await import("@/lib/stripe-webhook-processor")
    await processStripeWebhookEvent(ev("account.updated", false, { id: "acct_1" }))
    expect(h.legalAccept).toBe(1)
    expect(h.kycEmails).toBe(0)
    await processStripeWebhookEvent(ev("account.updated", true, { id: "acct_2" }))
    expect(h.kycEmails).toBe(1)
  })

  it("subscription / grace notices: test → the notifier is a no-op; live → the real notifier", async () => {
    const { quietNotifyDeps } = await import("@/lib/stripe-webhook-processor")
    const quiet = quietNotifyDeps(ev("customer.subscription.deleted", false), "subscription_notice")
    expect(typeof quiet.notify).toBe("function")
    await expect(quiet.notify!()).resolves.toBeUndefined()
    expect(quietNotifyDeps(ev("customer.subscription.deleted", true), "subscription_notice")).toEqual({})
    expect(quietNotifyDeps(ev("invoice.payment_failed", false), "grace_started_notice").notify).toBeTypeOf("function")
  })

  it("STRIPE_TEST_EVENT_EMAILS=on restores the e-mails for test events (staging)", async () => {
    process.env.STRIPE_TEST_EVENT_EMAILS = "on"
    const { processStripeWebhookEvent } = await import("@/lib/stripe-webhook-processor")
    await processStripeWebhookEvent(ev("checkout.session.expired", false, { id: "cs_on" }))
    expect(h.expired).toEqual([{ sendEmail: true }])
  })
})
