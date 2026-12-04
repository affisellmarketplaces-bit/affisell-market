import type Stripe from "stripe"

import { prisma } from "@/lib/prisma"
import { isOutstandingRefundStatus } from "@/lib/transfers/stripe-release-check"

/**
 * A refund that FAILED (or was canceled) after the platform had recorded it.
 *
 * `charge.refunded` records a refund as soon as Stripe creates it; Stripe may later move it to `failed` (the buyer's
 * card or bank could not take it back) or `canceled`. The buyer then got nothing back, yet the platform had already:
 * - counted it in `OrderStripeRefund` (the payout of the order is held by the release check — a recorded refund that is
 *   not outstanding at Stripe is `recorded_refund_not_at_stripe`);
 * - possibly REVERSED the beneficiaries' Stripe transfers for it (`TransferReversal`) and recorded CLAWBACK rows.
 *
 * Restoring money (a new transfer to the beneficiary, removing the refund row, retrying the buyer refund) is a financial
 * decision: NOTHING is restored automatically. This handler only measures what was done for that refund and alerts every
 * admin once, with the amounts a person has to review. Pure decision in `planRefundFailureReview`, IO in
 * `handleStripeRefundStatusChange`.
 */

export const REFUND_FAILED_REVIEW_NOTIF = "REFUND_FAILED_REVIEW" as const

export type RefundFailureFacts = {
  refundId: string
  refundStatus: string | null
  refundAmountCents: number
  /** The OrderStripeRefund row for that refund, if the platform recorded it. */
  recorded: { orderId: string; amountCents: number } | null
  /** Transfer reversals made FOR this refund (SUCCESS / PARTIAL = money taken back from a beneficiary). */
  reversals: ReadonlyArray<{ role: string; stripeTransferId: string; amountCents: number; status: string }>
  /** The order's settlement state now: a FULL refund marked it refunded and superseded its pending payouts. */
  orderSettlementStatus?: string | null
}

const ROLE_LABEL: Record<string, string> = {
  SUPPLIER: "fournisseur",
  AFFILIATE: "revendeur",
  LIGHTNING: "rail Lightning",
}
const CLOSED_BY_REFUND = new Set(["REFUNDED", "REFUND_PENDING_CLAWBACK"])

export type RefundFailurePlan =
  | { action: "ignore"; reason: "still_outstanding" | "not_recorded" }
  | {
      action: "alert"
      orderId: string
      refundId: string
      refundStatus: string
      recordedCents: number
      /** Money already reversed from each beneficiary for a refund the buyer never received. */
      reversedByRole: Record<string, number>
      reversedTotalCents: number
      /** The exact Stripe transfers that were reversed (what a person would restore), per role. */
      reversedTransfers: Array<{ role: string; stripeTransferId: string; amountCents: number }>
      /** The full refund closed the order (pending payouts superseded): reopening it is part of the review. */
      orderClosedByRefund: boolean
      message: string
    }

export function planRefundFailureReview(f: RefundFailureFacts): RefundFailurePlan {
  if (isOutstandingRefundStatus(f.refundStatus)) return { action: "ignore", reason: "still_outstanding" }
  if (!f.recorded) return { action: "ignore", reason: "not_recorded" }
  const reversedByRole: Record<string, number> = {}
  const reversedTransfers: Array<{ role: string; stripeTransferId: string; amountCents: number }> = []
  for (const r of f.reversals) {
    if (r.status !== "SUCCESS" && r.status !== "PARTIAL") continue
    const cents = Math.max(0, r.amountCents)
    reversedByRole[r.role] = (reversedByRole[r.role] ?? 0) + cents
    reversedTransfers.push({ role: r.role, stripeTransferId: r.stripeTransferId, amountCents: cents })
  }
  const reversedTotalCents = Object.values(reversedByRole).reduce((s, c) => s + c, 0)
  const euros = (c: number) => (c / 100).toFixed(2)
  const roles = reversedTransfers
    .map((t) => `${ROLE_LABEL[t.role] ?? t.role} ${euros(t.amountCents)} € (virement ${t.stripeTransferId})`)
    .join(", ")
  const orderClosedByRefund = CLOSED_BY_REFUND.has((f.orderSettlementStatus ?? "").trim())
  const status = (f.refundStatus ?? "unknown").trim() || "unknown"
  const message =
    `Remboursement ${f.refundId} (${euros(f.recorded.amountCents)} €) passé à « ${status} » chez Stripe après son enregistrement — ` +
    `l'acheteur n'a rien reçu. ` +
    (reversedTotalCents > 0
      ? `Déjà repris aux bénéficiaires pour ce remboursement : ${roles}. `
      : "Aucune reprise Stripe n'a été faite pour ce remboursement. ") +
    (orderClosedByRefund
      ? "La commande a été marquée remboursée et ses versements en attente annulés : à rouvrir si le remboursement est abandonné. "
      : "") +
    "Versement de la commande bloqué. Aucune restauration automatique : décision humaine requise " +
    "(relancer le remboursement acheteur, ou retirer la ligne de remboursement et reverser la part aux bénéficiaires)."
  return {
    action: "alert",
    orderId: f.recorded.orderId,
    refundId: f.refundId,
    refundStatus: status,
    recordedCents: f.recorded.amountCents,
    reversedByRole,
    reversedTotalCents,
    reversedTransfers,
    orderClosedByRefund,
    message,
  }
}

/** Webhook `charge.refund.updated` (object = Stripe.Refund). Never throws on a missing row; never moves money. */
export async function handleStripeRefundStatusChange(refund: Stripe.Refund): Promise<RefundFailurePlan> {
  const recordedRow = await prisma.orderStripeRefund.findUnique({
    where: { stripeRefundId: refund.id },
    select: { orderId: true, amountCents: true },
  })
  const reversals = recordedRow
    ? await prisma.transferReversal.findMany({
        where: { stripeRefundId: refund.id },
        select: { role: true, stripeTransferId: true, amountCents: true, status: true },
      })
    : []
  const order = recordedRow
    ? await prisma.order.findUnique({ where: { id: recordedRow.orderId }, select: { paymentSettlementStatus: true } })
    : null
  const plan = planRefundFailureReview({
    refundId: refund.id,
    refundStatus: refund.status ?? null,
    refundAmountCents: refund.amount ?? 0,
    recorded: recordedRow,
    reversals,
    orderSettlementStatus: order?.paymentSettlementStatus ?? null,
  })
  if (plan.action === "ignore") {
    console.log("[refund-status]", { refundId: refund.id, status: refund.status, result: plan.reason })
    return plan
  }

  console.error("[refund-status]", {
    metric: "refund_failed_after_recording",
    orderId: plan.orderId,
    refundId: plan.refundId,
    status: plan.refundStatus,
    recordedCents: plan.recordedCents,
    reversedTotalCents: plan.reversedTotalCents,
  })

  // One alert per admin and refund (a redelivered event finds the earlier one).
  const admins = await prisma.user.findMany({ where: { role: "ADMIN" }, select: { id: true } })
  for (const a of admins) {
    const already = await prisma.notification.findFirst({
      where: { userId: a.id, type: REFUND_FAILED_REVIEW_NOTIF, message: { contains: plan.refundId } },
      select: { id: true },
    })
    if (already) continue
    await prisma.notification.create({
      data: { userId: a.id, type: REFUND_FAILED_REVIEW_NOTIF, message: plan.message, orderId: plan.orderId },
    })
  }
  return plan
}
