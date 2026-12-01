import type { OrderMoneySnapshot } from "@/lib/finance/money-invariants"
import { diagnoseOrderMoney, type OrderMoneyDiagnosis } from "@/lib/finance/order-money-diagnosis"
import { orderChargedTotalCents } from "@/lib/money/split-guard"
import { planMarketplaceRefund } from "@/lib/stripe-refund-marketplace-order"
import { computeIncrementalReversalCents } from "@/lib/transfer-reversal-amounts"

/**
 * "What will happen if I refund this order?" — answered BEFORE anything is sent. Pure, read-only.
 *
 * Given the order's books (the same snapshot the radar reads) and the refund an operator is about to make, it runs the
 * real rules — the refund cap and idempotency key (#61), the reversal amounts per transfer (#45, real amount as the
 * ceiling, scheduled share as the base), the cumulative "full" detection (#51) — and returns:
 *   - the refund that would really be sent (capped), and whether it is a full refund;
 *   - for each beneficiary transfer, how much would be reversed and what would stay with them;
 *   - what Affisell would keep afterwards, and the radar's diagnosis of the books AFTER the operation —
 *     so a person sees "this refund will leave the Légion sponsor's 2 € with them and put the order 2 € below the
 *     floor" before clicking, not after.
 * Assumes every reversal succeeds (the best case); a reversal that would exceed what a transfer still carries is
 * reported, never planned.
 */

export type RefundPreview = {
  orderId: string
  refund: { requestedCents: number; idempotencyKey: string; isFullRefund: boolean } | null
  reason?: "already_refunded"
  reversals: Array<{ role: string; transferId: string; reverseCents: number; staysWithBeneficiaryCents: number }>
  /** Money that would still sit with a beneficiary nobody can reach today (Légion sponsor). */
  unreachableCents: number
  before: { platformKeptCents: number }
  after: { platformKeptCents: number; diagnosis: OrderMoneyDiagnosis }
}

export function previewMarketplaceRefund(args: {
  snapshot: OrderMoneySnapshot
  wantedCents?: number | null
  now: Date
}): RefundPreview {
  const s = args.snapshot
  const charged = orderChargedTotalCents(s)
  const refundedBefore = s.refunds.reduce((sum, r) => sum + Math.max(0, r.amountCents), 0)
  const plan = planMarketplaceRefund({
    orderId: s.orderId,
    orderTotalCents: charged,
    alreadyRefundedCents: refundedBefore,
    wantedCents: args.wantedCents,
  })
  const beforeDiag = diagnoseOrderMoney({ ...s, now: args.now })
  if (!plan) {
    return {
      orderId: s.orderId,
      refund: null,
      reason: "already_refunded",
      reversals: [],
      unreachableCents: 0,
      before: { platformKeptCents: beforeDiag.flows.platformKeptCents },
      after: { platformKeptCents: beforeDiag.flows.platformKeptCents, diagnosis: beforeDiag },
    }
  }
  const isFullRefund = refundedBefore + plan.requestedCents >= charged - 1

  // Per transfer: what it really carried (PAYOUT row), what was already taken back, and the role's scheduled share.
  const reversals: RefundPreview["reversals"] = []
  const newLedger = [...s.ledger]
  let unreachable = 0
  const clawedByRole = new Map<string, number>()
  for (const row of s.ledger) {
    if (row.entryType === "CLAWBACK") clawedByRole.set(row.beneficiaryRole, (clawedByRole.get(row.beneficiaryRole) ?? 0) + row.amountCents)
  }
  for (const row of s.ledger) {
    if (row.payoutRail === "phantom_legacy" || !row.stripeTransferId) continue
    if (row.entryType === "LEGION_OVERRIDE") {
      unreachable += Math.max(0, row.amountCents - (clawedByRole.get(row.beneficiaryRole) ?? 0))
      continue
    }
    if (row.entryType !== "PAYOUT") continue
    const scheduled = s.attempts.find((a) => a.role === row.beneficiaryRole)?.amountCents ?? row.amountCents
    const already = Math.min(row.amountCents, clawedByRole.get(row.beneficiaryRole) ?? 0)
    const p = computeIncrementalReversalCents({
      originalCents: row.amountCents,
      shareBaseCents: scheduled,
      reversedSoFar: already,
      refundAmountCents: plan.requestedCents,
      orderTotalCents: charged,
      isFullRefund,
    })
    reversals.push({
      role: row.beneficiaryRole,
      transferId: row.stripeTransferId,
      reverseCents: p.reverseCents,
      staysWithBeneficiaryCents: row.amountCents - already - p.reverseCents,
    })
    if (p.reverseCents > 0) {
      newLedger.push({
        beneficiaryRole: row.beneficiaryRole,
        entryType: "CLAWBACK",
        amountCents: p.reverseCents,
        stripeTransferId: `preview_${row.stripeTransferId}`,
        payoutRail: row.payoutRail,
        createdAt: args.now,
      })
    }
  }
  const after: OrderMoneySnapshot = {
    ...s,
    refunds: [...s.refunds, { amountCents: plan.requestedCents }],
    paymentSettlementStatus: isFullRefund ? "REFUNDED" : "PARTIALLY_REFUNDED",
    status: isFullRefund ? "refunded" : s.status,
    ledger: newLedger,
  }
  const afterDiag = diagnoseOrderMoney({ ...after, now: args.now })
  return {
    orderId: s.orderId,
    refund: { ...plan, isFullRefund },
    reversals,
    unreachableCents: isFullRefund ? unreachable : Math.floor((unreachable * plan.requestedCents) / Math.max(1, charged)),
    before: { platformKeptCents: beforeDiag.flows.platformKeptCents },
    after: { platformKeptCents: afterDiag.flows.platformKeptCents, diagnosis: afterDiag },
  }
}
