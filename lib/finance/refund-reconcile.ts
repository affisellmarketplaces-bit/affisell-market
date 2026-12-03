/**
 * Refund reconciliation — the safety net for a lost `charge.refunded` webhook (twin of dispute-reconcile.ts).
 *
 * Affisell records a refund ONLY when Stripe delivers `charge.refunded` (`handleStripeChargeRefunded`: creates the
 * `OrderStripeRefund`, reverses what was already transferred, supersedes the pending payout legs as ORDER_REFUNDED and
 * moves the order to `refunded`). If that event never arrives — endpoint not subscribed (incident of 03/12/2026: 37
 * of 37 refunds missed), Stripe gave up retrying, a deploy outage — the order stays "paid" and its payable amount is
 * overstated. The payout job still HOLDS such legs (it lists the charge's refunds at Stripe before each transfer), but
 * nothing ever records them.
 *
 * This compares Stripe's refunds with `OrderStripeRefund` and decides which CHARGES to replay through the very same
 * idempotent handler (a refund already recorded is skipped by the handler itself). Pure.
 */

export type StripeRefundLite = { id: string; charge: string | null; status: string | null; amount: number }

export type RefundReconcileDecision =
  | { action: "replay"; chargeId: string; orderId: string; refundIds: string[]; amount: number }
  | { action: "skip"; refundId: string; reason: "not_our_charge" | "not_live" | "already_recorded" }

/** Only refunds that moved (or are moving) money count: failed / canceled refunds are not recorded by design. */
export function isLiveRefund(status: string | null): boolean {
  return !status || status === "succeeded" || status === "pending"
}

/**
 * `orderByCharge`: our orders by Stripe charge id. `recorded`: refund ids present in `OrderStripeRefund`.
 * One "replay" decision per charge (the handler processes every refund of a charge at once), in a stable order.
 */
export function planRefundReconciliation(
  refunds: StripeRefundLite[],
  orderByCharge: Map<string, string>,
  recorded: Set<string>,
): RefundReconcileDecision[] {
  const skips: RefundReconcileDecision[] = []
  const byCharge = new Map<string, { orderId: string; refundIds: string[]; amount: number }>()
  for (const r of refunds) {
    if (!isLiveRefund(r.status)) {
      skips.push({ action: "skip", refundId: r.id, reason: "not_live" })
      continue
    }
    const orderId = r.charge ? orderByCharge.get(r.charge) : undefined
    if (!r.charge || !orderId) {
      skips.push({ action: "skip", refundId: r.id, reason: "not_our_charge" })
      continue
    }
    if (recorded.has(r.id)) {
      skips.push({ action: "skip", refundId: r.id, reason: "already_recorded" })
      continue
    }
    const entry = byCharge.get(r.charge) ?? { orderId, refundIds: [], amount: 0 }
    entry.refundIds.push(r.id)
    entry.amount += r.amount
    byCharge.set(r.charge, entry)
  }
  const replays: RefundReconcileDecision[] = [...byCharge.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([chargeId, e]) => ({ action: "replay", chargeId, orderId: e.orderId, refundIds: e.refundIds.sort(), amount: e.amount }))
  return [...replays, ...skips]
}

export type RefundReconcileMode = "off" | "report" | "apply"

/** `REFUND_RECONCILE_MODE` = off | report (DEFAULT, no write) | apply — exactly those words, anything else = report. */
export function refundReconcileMode(raw: string | undefined): RefundReconcileMode {
  if (raw === "off" || raw === "apply") return raw
  return "report"
}
