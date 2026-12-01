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

const NOT_OUTSTANDING = new Set(["failed", "canceled"])

/** Sum of this order's refunds on the charge that did not fail / get cancelled (pending ones count: money is leaving). */
export async function refundedForOrderOnCharge(
  stripe: { refunds: { list: (p: Stripe.RefundListParams) => AsyncIterable<Stripe.Refund> } },
  chargeId: string,
  orderId: string,
): Promise<number> {
  let sum = 0
  for await (const r of stripe.refunds.list({ charge: chargeId, limit: 100 })) {
    if (NOT_OUTSTANDING.has(String(r.status))) continue
    if (r.metadata?.orderId !== orderId) continue
    sum += Math.max(0, r.amount)
  }
  return sum
}

/**
 * Creates a Stripe refund for a marketplace order line (full by default, capped at what is not refunded yet), once
 * even under concurrent calls. Webhook records commission split.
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

  // What Stripe already refunded FOR THIS ORDER on this charge (a cart's orders share one charge). The settlement
  // status above is only updated by the charge.refunded webhook, so two callers a few seconds apart (supplier approves a
  // return twice, SLA cron + supplier, auto-buy failure + cancel) both used to pass it and both refund the order —
  // on a shared charge the second refund succeeded and was taken from the OTHER orders' money.
  let alreadyRefundedCents: number
  try {
    alreadyRefundedCents = await refundedForOrderOnCharge(stripe, chargeId, orderId)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    console.log("[stripe-refund]", { orderId, result: "error", reason: `refund_list_failed: ${msg}` })
    return { ok: false, error: "refund_list_failed" }
  }
  const remainingCents = Math.max(0, orderTotalCents - alreadyRefundedCents)
  if (remainingCents === 0) return { ok: false, skipped: "already_refunded" }

  const wantedCents =
    options?.amountCents != null && options.amountCents > 0
      ? Math.min(Math.round(options.amountCents), orderTotalCents)
      : orderTotalCents
  const requestedCents = Math.min(wantedCents, remainingCents)
  // Keyed on the CUMULATIVE refunded amount this call would reach: two concurrent calls that saw the same state send
  // the same key and Stripe creates ONE refund (a second call with other parameters is refused by Stripe, never paid);
  // a later, legitimate second refund reaches a higher total and gets a new key.
  const idempotencyKey = `mkt_refund:${orderId}:${alreadyRefundedCents + requestedCents}`

  try {
    const refund = await stripe.refunds.create(
      {
        charge: chargeId,
        amount: requestedCents,
        reason: options?.reason ?? "requested_by_customer",
        metadata: {
          orderId,
          source: options?.metadata?.source ?? "marketplace_refund",
          ...options?.metadata,
        },
      },
      { idempotencyKey },
    )
    console.log("[stripe-refund]", {
      orderId,
      stripeRefundId: refund.id,
      amountCents: requestedCents,
      source: options?.metadata?.source ?? "marketplace_refund",
      result: "created",
    })
    return { ok: true, stripeRefundId: refund.id }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    console.log("[stripe-refund]", { orderId, result: "error", reason: msg })
    return { ok: false, error: msg }
  }
}
