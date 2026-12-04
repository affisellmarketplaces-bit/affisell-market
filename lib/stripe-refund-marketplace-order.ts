import type Stripe from "stripe"

import { orderChargedTotalCents } from "@/lib/money/split-guard"
import { getStripeClient } from "@/lib/stripe"
import { prisma } from "@/lib/prisma"

async function chargeIdForOrder(order: {
  stripeChargeId: string | null
  stripeSessionId: string
}): Promise<string | null> {
  if (order.stripeChargeId?.trim()) return order.stripeChargeId.trim()

  const stripe = getStripeClient()
  const baseSessionId = order.stripeSessionId.split(":line:")[0] ?? order.stripeSessionId
  try {
    const session = await stripe.checkout.sessions.retrieve(baseSessionId)
    const piRef = session.payment_intent
    const piId = typeof piRef === "string" ? piRef : piRef?.id
    if (!piId) return null
    const pi = await stripe.paymentIntents.retrieve(piId)
    const latest = pi.latest_charge
    return typeof latest === "string" ? latest : latest?.id ?? null
  } catch {
    return null
  }
}

export type InitiateMarketplaceRefundResult = {
  ok: boolean
  stripeRefundId?: string
  error?: string
  skipped?: string
}

/**
 * Creates a full Stripe refund for a marketplace order line, then RECORDS it at once through the webhook's own
 * idempotent handler (commission split, reversals, legs ORDER_REFUNDED, order refunded). Before 03/12/2026 the record
 * waited for `charge.refunded`, which the endpoint never received: 37 of 37 of Affisell's own refunds stayed
 * unrecorded. The webhook and /api/cron/reconcile-refunds remain the safety nets (a refund recorded here is skipped).
 */
export async function initiateMarketplaceOrderRefund(
  orderId: string,
  options?: {
    reason?: Stripe.RefundCreateParams.Reason
    metadata?: Record<string, string>
    amountCents?: number
  }
): Promise<InitiateMarketplaceRefundResult> {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      status: true,
      stripeChargeId: true,
      stripeSessionId: true,
      totalCents: true,
      subtotalCents: true,
      taxCents: true,
      sellingPriceCents: true,
      paymentSettlementStatus: true,
    },
  })
  if (!order) return { ok: false, error: "order_not_found" }
  if (
    order.paymentSettlementStatus === "REFUNDED" ||
    order.paymentSettlementStatus === "REFUND_PENDING_CLAWBACK"
  ) {
    return { ok: false, skipped: "already_refunded" }
  }

  const chargeId = await chargeIdForOrder(order)
  if (!chargeId) return { ok: false, error: "no_stripe_charge" }

  const stripe = getStripeClient()
  const orderTotalCents = orderChargedTotalCents(order)
  const requestedCents =
    options?.amountCents != null && options.amountCents > 0
      ? Math.min(Math.round(options.amountCents), orderTotalCents)
      : orderTotalCents

  const source = options?.metadata?.source ?? "marketplace_refund"

  // Stripe forgets an idempotency key after 24 h: a retry later than that (refund sweep, manual re-run) would create a
  // SECOND refund if the first one's response had been lost. So Stripe itself is asked first: a refund already made
  // for this order on this charge (one charge can carry several order lines → filtered by metadata.orderId) that is
  // THE SAME request (same source, same amount — what the idempotency key encodes), or an order already refunded in
  // full, is recorded, never repeated. A different partial refund (admin refunds 10 € twice) still goes through.
  // If Stripe cannot be read, nothing is created.
  let alreadyRefunded: { id: string } | null
  try {
    alreadyRefunded = await existingRefundForOrder(stripe, chargeId, orderId, source, requestedCents, orderTotalCents)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    console.log("[stripe-refund]", { orderId, result: "precheck_failed", reason: msg })
    return { ok: false, error: `refund_precheck_failed: ${msg}` }
  }
  if (alreadyRefunded) {
    console.log("[stripe-refund]", { orderId, stripeRefundId: alreadyRefunded.id, result: "already_refunded_at_stripe" })
    await recordRefundNow(orderId, chargeId)
    return { ok: true, stripeRefundId: alreadyRefunded.id, skipped: "already_refunded_at_stripe" }
  }

  try {
    const refund = await stripe.refunds.create(
      {
        charge: chargeId,
        amount: requestedCents > 0 ? requestedCents : undefined,
        reason: options?.reason ?? "requested_by_customer",
        metadata: {
          orderId,
          source,
          ...options?.metadata,
        },
      },
      // A retry after a lost response (timeout, crash, cron re-run) must not create a second refund.
      { idempotencyKey: marketplaceRefundIdempotencyKey(orderId, chargeId, requestedCents, source) },
    )
    console.log("[stripe-refund]", {
      orderId,
      stripeRefundId: refund.id,
      amountCents: requestedCents,
      source: options?.metadata?.source ?? "marketplace_refund",
      result: "created",
    })
    await recordRefundNow(orderId, chargeId)
    return { ok: true, stripeRefundId: refund.id }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    console.log("[stripe-refund]", { orderId, result: "error", reason: msg })
    return { ok: false, error: msg }
  }
}

/**
 * A live refund (pending / succeeded / requires_action) already made at Stripe for THIS order on this charge that makes
 * a new one pointless: the same request (same source + same amount), or refunds already covering the whole order.
 * Throws if Stripe cannot be read.
 */
async function existingRefundForOrder(
  stripe: ReturnType<typeof getStripeClient>,
  chargeId: string,
  orderId: string,
  source: string,
  requestedCents: number,
  orderTotalCents: number,
): Promise<{ id: string } | null> {
  let total = 0
  let anyId: string | null = null
  for await (const r of stripe.refunds.list({ charge: chargeId, limit: 100 })) {
    if (r.metadata?.orderId !== orderId) continue
    if (r.status !== "succeeded" && r.status !== "pending" && r.status !== "requires_action") continue
    if (r.metadata?.source === source && r.amount === requestedCents) return { id: r.id }
    total += r.amount
    anyId ??= r.id
  }
  return anyId && orderTotalCents > 0 && total >= orderTotalCents ? { id: anyId } : null
}

/** Stable per order + charge + amount + source: the same refund request always maps to the same Stripe refund. */
export function marketplaceRefundIdempotencyKey(orderId: string, chargeId: string, amountCents: number, source: string) {
  return `mrefund_${orderId}_${chargeId}_${amountCents}_${source}`.slice(0, 255)
}

/** Never throws: a failure here is caught up by the webhook or the refund reconciler (both idempotent). */
async function recordRefundNow(orderId: string, chargeId: string) {
  try {
    const stripe = getStripeClient()
    const charge = await stripe.charges.retrieve(chargeId, { expand: ["refunds.data"] })
    const { handleStripeChargeRefunded } = await import("@/lib/stripe-charge-refunded")
    await handleStripeChargeRefunded(charge)
    console.log("[stripe-refund]", { orderId, result: "recorded_now" })
  } catch (e) {
    console.error("[stripe-refund]", {
      orderId,
      result: "record_deferred",
      reason: e instanceof Error ? e.name : "error",
    })
  }
}
