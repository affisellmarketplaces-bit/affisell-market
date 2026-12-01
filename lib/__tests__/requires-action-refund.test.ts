import { describe, expect, it } from "vitest"

import { payableAfterRefunds } from "@/lib/transfers/payable-after-refunds"
import { decideReleaseWithStripe, isOutstandingRefundStatus } from "@/lib/transfers/stripe-release-check"

/**
 * Financial alert n°2 (Vercel Agent on #16, analysed by session A and session B): a Stripe refund in
 * `requires_action` that has no `OrderStripeRefund` row.
 *
 * Both analyses point at lib/finance/payout-preflight.server.ts (the DIAGNOSTIC run before a payout cycle). The question
 * session B left open — "could a payout already have paid the full share?" — is about a DIFFERENT path: the payout
 * engine's own release check (lib/transfers/stripe-release-check.ts, called by process-transfers right before
 * stripe.transfers.create). These tests show that engine path holds the money, and that the preflight now uses the
 * very same status rule.
 */
const charge = { id: "ch_1", status: "succeeded", captured: true, disputed: false, currency: "eur" }
const base = { orderId: "ord_1", orderCurrency: "EUR", chargeOrderCount: 1, charge }
const ra = { id: "re_ra", amount: 400, status: "requires_action", metadataOrderId: "ord_1" }

describe("requires_action refund — payout engine (process-transfers release check)", () => {
  it("unrecorded locally → the transfer is HELD (refund_not_recorded): nothing is paid", () => {
    expect(decideReleaseWithStripe({ ...base, stripeRefunds: [ra], localRefunds: [] })).toMatchObject({
      ok: false,
      reason: "refund_not_recorded",
    })
  })

  it("recorded → released, and the refund REDUCES what is paid", () => {
    const r = decideReleaseWithStripe({ ...base, stripeRefunds: [ra], localRefunds: [{ stripeRefundId: "re_ra", amountCents: 400 }] })
    expect(r).toMatchObject({ ok: true, stripeRefundCents: 400 })
    const { payableCents } = payableAfterRefunds({ scheduledCents: 5_000, refundCents: [400], orderChargedTotalCents: 10_000 })
    expect(payableCents).toBe(4_800)
  })

  it("the engine and the preflight count exactly the same statuses (one rule, `isOutstandingRefundStatus`)", () => {
    for (const status of ["succeeded", "pending", "requires_action", "failed", "canceled", null, "", "some_future_status", " Requires_Action "]) {
      const held = !decideReleaseWithStripe({
        ...base,
        stripeRefunds: [{ id: "re_x", amount: 100, status, metadataOrderId: "ord_1" }],
        localRefunds: [],
      }).ok
      expect(held, `status ${JSON.stringify(status)}`).toBe(isOutstandingRefundStatus(status))
    }
  })

  it("failed / canceled at Stripe: not a refund (released) — but a ROW we recorded for one holds the payout", () => {
    const failed = { id: "re_f", amount: 400, status: "failed", metadataOrderId: "ord_1" }
    expect(decideReleaseWithStripe({ ...base, stripeRefunds: [failed], localRefunds: [] })).toMatchObject({ ok: true })
    expect(
      decideReleaseWithStripe({ ...base, stripeRefunds: [failed], localRefunds: [{ stripeRefundId: "re_f", amountCents: 400 }] }),
    ).toMatchObject({ ok: false, reason: "recorded_refund_not_at_stripe" })
  })
})
