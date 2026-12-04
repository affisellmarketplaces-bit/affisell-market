export type IncrementalReversalInput = {
  /** What the transfer really carried (ledger PAYOUT row of that transfer) — the ceiling of every reversal. */
  originalCents: number
  /**
   * Base of a PARTIAL refund's share: the role's SCHEDULED share (`TransferAttempt.amountCents`). Defaults to
   * `originalCents`. It differs when a refund landed before the transfer and reduced it: each later refund still takes
   * its share of the scheduled amount, capped by what is left of the real transfer.
   */
  shareBaseCents?: number
  reversedSoFar: number
  refundAmountCents: number
  orderTotalCents: number
  isFullRefund: boolean
}

export type IncrementalReversalPlan = {
  reverseCents: number
  availableCents: number
  skipReason?: "fully_reversed" | "partial_below_cent"
}

/** Proportional share of a single refund event (not cumulative). */
export function proportionalRefundShareCents(
  transferCents: number,
  refundCents: number,
  orderTotalCents: number
): number {
  if (orderTotalCents < 1 || transferCents < 1 || refundCents < 1) return 0
  const ratio = Math.min(1, Math.max(0, refundCents / orderTotalCents))
  return Math.max(0, Math.round(transferCents * ratio))
}

/**
 * Incremental reversal plan — never exceeds remaining transfer balance.
 * available = originalAmount - reversedAmountCents
 */
export function computeIncrementalReversalCents(
  input: IncrementalReversalInput
): IncrementalReversalPlan {
  const originalCents = Math.max(0, Math.round(input.originalCents))
  const reversedSoFar = Math.max(0, Math.round(input.reversedSoFar))
  const availableCents = Math.max(0, originalCents - reversedSoFar)

  if (availableCents < 1) {
    return { reverseCents: 0, availableCents: 0, skipReason: "fully_reversed" }
  }

  const shareBase = Math.max(0, Math.round(input.shareBaseCents ?? originalCents))
  const thisRefundShare = input.isFullRefund
    ? availableCents
    : proportionalRefundShareCents(
        shareBase,
        input.refundAmountCents,
        Math.max(1, Math.round(input.orderTotalCents))
      )

  const reverseCents = Math.min(thisRefundShare, availableCents)

  if (reverseCents < 1) {
    return { reverseCents: 0, availableCents, skipReason: "partial_below_cent" }
  }

  return { reverseCents, availableCents }
}

export function transferFullyReversed(originalCents: number, reversedSoFar: number): boolean {
  return reversedSoFar >= Math.max(0, Math.round(originalCents))
}

/** @deprecated Use proportionalRefundShareCents — kept for existing tests/imports. */
export function proportionalCents(
  transferCents: number,
  refundCents: number,
  orderTotalCents: number
): number {
  return proportionalRefundShareCents(transferCents, refundCents, orderTotalCents)
}

/**
 * Amount really carried by each Stripe transfer, from the ledger PAYOUT rows (process-transfers records what moved:
 * `scheduled − refund share` when a refund landed before the release). `phantom_legacy` rows are ignored.
 * A transfer absent from the map has no such row (legacy order): callers fall back to the attempt amount.
 */
export function realizedTransferCentsById(
  ledger: ReadonlyArray<{ entryType: string; stripeTransferId: string | null; amountCents: number; payoutRail?: string | null }>
): Map<string, number> {
  const out = new Map<string, number>()
  for (const row of ledger) {
    const id = row.stripeTransferId?.trim()
    if (row.entryType !== "PAYOUT" || !id || row.payoutRail === "phantom_legacy") continue
    // One transfer carries one amount: if the ledger holds it twice (a legacy row and a Stripe row with the same
    // transfer id), counting it twice would double the ceiling — keep the largest, never the sum.
    out.set(id, Math.max(out.get(id) ?? 0, Math.max(0, Math.round(row.amountCents))))
  }
  return out
}
