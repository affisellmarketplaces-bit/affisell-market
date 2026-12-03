import type Stripe from "stripe"

import {
  planRefundReconciliation,
  refundReconcileMode,
  type RefundReconcileDecision,
  type RefundReconcileMode,
  type StripeRefundLite,
} from "@/lib/finance/refund-reconcile"
import { prisma } from "@/lib/prisma"
import { getStripeClient } from "@/lib/stripe"

export type RefundReconcileResult = {
  mode: RefundReconcileMode
  sinceDays: number
  refundsSeen: number
  toReplay: number
  decisions: RefundReconcileDecision[]
  replayed: Array<{ chargeId: string; orderIds: string[]; status: "applied" | "failed"; error: string | null }>
  /** After `apply`: refunds of ours still unrecorded (0 = reconciled). Null when not re-checked. */
  remainingUnrecorded: number | null
}

const chargeIdOf = (c: string | Stripe.Charge | null | undefined) => (typeof c === "string" ? c : (c?.id ?? null))

type Deps = {
  stripe?: Pick<Stripe, "refunds" | "charges">
  replay?: (charge: Stripe.Charge) => Promise<{ processedOrderIds: string[] }>
}

async function planFromStripe(stripe: Pick<Stripe, "refunds">, sinceDays: number) {
  const gte = Math.floor(Date.now() / 1000) - sinceDays * 86_400
  const refunds: StripeRefundLite[] = []
  // Every page or nothing (an error mid-pagination throws: a partial list is never judged).
  for await (const r of stripe.refunds.list({ created: { gte }, limit: 100 })) {
    refunds.push({ id: r.id, charge: chargeIdOf(r.charge), status: r.status ?? null, amount: r.amount ?? 0 })
  }
  const charges = [...new Set(refunds.map((r) => r.charge).filter((c): c is string => Boolean(c)))]
  const orders = charges.length
    ? await prisma.order.findMany({ where: { stripeChargeId: { in: charges } }, select: { id: true, stripeChargeId: true } })
    : []
  const orderByCharge = new Map(orders.filter((o) => o.stripeChargeId).map((o) => [o.stripeChargeId as string, o.id]))
  const ids = refunds.map((r) => r.id)
  const recordedRows = ids.length
    ? await prisma.orderStripeRefund.findMany({ where: { stripeRefundId: { in: ids } }, select: { stripeRefundId: true } })
    : []
  const recorded = new Set(recordedRows.map((r) => r.stripeRefundId))
  return { refunds, decisions: planRefundReconciliation(refunds, orderByCharge, recorded) }
}

/**
 * Lists Stripe's refunds created in the last `sinceDays` (all pages), plans against `OrderStripeRefund` and — only in
 * `apply` mode — replays each planned charge through `handleStripeChargeRefunded`, exactly as the webhook does (same
 * handler, idempotent per refund id). `report` (default) and `off` write nothing. Never throws for one charge: each
 * failure is reported and the next charge is tried. Never returns personal data (ids and amounts only).
 */
export async function reconcileStripeRefunds(
  opts: { sinceDays?: number; mode?: RefundReconcileMode } = {},
  deps: Deps = {},
): Promise<RefundReconcileResult> {
  const mode = opts.mode ?? refundReconcileMode(process.env.REFUND_RECONCILE_MODE)
  const sinceDays = Math.min(Math.max(Math.round(opts.sinceDays ?? 120), 1), 180)
  const result: RefundReconcileResult = {
    mode,
    sinceDays,
    refundsSeen: 0,
    toReplay: 0,
    decisions: [],
    replayed: [],
    remainingUnrecorded: null,
  }
  if (mode === "off") return result

  const stripe = deps.stripe ?? getStripeClient()
  const first = await planFromStripe(stripe, sinceDays)
  result.refundsSeen = first.refunds.length
  result.decisions = first.decisions
  const replays = first.decisions.filter((d): d is Extract<RefundReconcileDecision, { action: "replay" }> => d.action === "replay")
  result.toReplay = replays.length
  console.log("[refund-reconcile]", { mode, sinceDays, refundsSeen: result.refundsSeen, chargesToReplay: replays.length })
  if (mode !== "apply" || replays.length === 0) return result

  const replay =
    deps.replay ?? (async (charge: Stripe.Charge) => (await import("@/lib/stripe-charge-refunded")).handleStripeChargeRefunded(charge))
  for (const d of replays) {
    try {
      const charge = await stripe.charges.retrieve(d.chargeId, { expand: ["refunds.data"] })
      const { processedOrderIds } = await replay(charge)
      result.replayed.push({ chargeId: d.chargeId, orderIds: processedOrderIds, status: "applied", error: null })
    } catch (err) {
      result.replayed.push({
        chargeId: d.chargeId,
        orderIds: [d.orderId],
        status: "failed",
        error: err instanceof Error ? err.name : "error",
      })
    }
  }
  const after = await planFromStripe(stripe, sinceDays)
  result.remainingUnrecorded = after.decisions
    .filter((d) => d.action === "replay")
    .reduce((n, d) => n + (d.action === "replay" ? d.refundIds.length : 0), 0)
  console.log("[refund-reconcile]", {
    mode,
    applied: result.replayed.filter((r) => r.status === "applied").length,
    failed: result.replayed.filter((r) => r.status === "failed").length,
    remainingUnrecorded: result.remainingUnrecorded,
  })
  return result
}
