import { beforeEach, describe, expect, it, vi } from "vitest"
import type Stripe from "stripe"

/** S1 — the two handlers honour `sendEmail: false`: database effects happen, no e-mail leaves. */
const h = vi.hoisted(() => ({ resend: 0, cancelledMail: 0, paymentFailedMail: 0, orderUpdates: 0, updateMany: 0 }))

vi.mock("@/lib/prisma", () => ({
  prisma: {
    order: {
      updateMany: vi.fn(async () => (h.updateMany++, { count: 1 })),
      update: vi.fn(async () => (h.orderUpdates++, {})),
      findUnique: vi.fn(async () => ({
        id: "ord_1",
        status: "paid",
        cancelledEmailSentAt: null,
        paymentFailedEmailSentAt: null,
        supplierFulfillmentLinks: [],
        buyer: { email: "buyer@example.com", name: "B", stripeCustomerId: "cus_1" },
        customerEmail: "buyer@example.com",
        product: { name: "P", images: [] },
        variantImageUrl: null,
        shippingAddress: null,
      })),
    },
    user: { updateMany: vi.fn(async () => ({ count: 0 })) },
    affiliateProduct: { findUnique: vi.fn(async () => ({ id: "ap_1", sellingPriceCents: 1000, product: { name: "P", images: [] } })) },
  },
}))
vi.mock("@/lib/booking/slot-hold", () => ({ releaseBookingSlotHoldForOrder: vi.fn(async () => {}) }))
vi.mock("@/lib/emails/resend-delivery", () => ({ sendResendReactEmail: vi.fn(async () => (h.resend++, { ok: true })) }))
vi.mock("@/lib/emails/notify-order-cancelled", () => ({ notifyOrderCancelled: vi.fn(async () => (h.cancelledMail++, { sent: true })) }))
vi.mock("@/lib/admin/orders/cancel-supplier-job", () => ({ cancelSupplierFulfillmentJob: vi.fn(async () => ({ ok: true })) }))
vi.mock("@/lib/emails/send-payment-failed", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  sendPaymentFailedEmail: vi.fn(async () => (h.paymentFailedMail++, { ok: true })),
}))

describe("S1 — handlers with sendEmail: false", () => {
  beforeEach(() => {
    Object.assign(h, { resend: 0, cancelledMail: 0, paymentFailedMail: 0, orderUpdates: 0, updateMany: 0 })
    vi.spyOn(console, "log").mockImplementation(() => {})
  })

  it("checkout.session.expired: the order is still cancelled, no abandoned-checkout e-mail", async () => {
    const { handleStripeCheckoutSessionExpired } = await import("@/lib/stripe-checkout-session-expired")
    const session = { id: "cs_1", customer_email: "buyer@example.com", metadata: { orderId: "ord_1", affiliateProductId: "ap_1" } } as unknown as Stripe.Checkout.Session
    const r = await handleStripeCheckoutSessionExpired(session, { sendEmail: false })
    expect(h.updateMany).toBe(1)
    expect(h.resend).toBe(0)
    expect(r).toMatchObject({ sent: false, skipped: "test_event_email_suppressed" })
  })

  it("invoice.payment_failed after 3 attempts: the order is still cancelled, nobody is e-mailed", async () => {
    const { handleStripeInvoicePaymentFailed } = await import("@/lib/stripe-invoice-payment-failed")
    const invoice = { id: "in_1", attempt_count: 3, customer: "cus_1", metadata: { orderId: "ord_1" }, lines: { data: [] } } as unknown as Stripe.Invoice
    const r = await handleStripeInvoicePaymentFailed(invoice, { sendEmail: false })
    expect(r.orderCancelled).toBe(true)
    expect(h.orderUpdates).toBeGreaterThan(0)
    expect(h.cancelledMail).toBe(0)
  })

  it("invoice.payment_failed first attempt: no payment-failed e-mail", async () => {
    const { handleStripeInvoicePaymentFailed } = await import("@/lib/stripe-invoice-payment-failed")
    const invoice = { id: "in_2", attempt_count: 1, customer: "cus_1", metadata: { orderId: "ord_1" }, lines: { data: [] } } as unknown as Stripe.Invoice
    const r = await handleStripeInvoicePaymentFailed(invoice, { sendEmail: false })
    expect(r.skipped).toBe("test_event_email_suppressed")
    expect(h.paymentFailedMail).toBe(0)
  })
})
