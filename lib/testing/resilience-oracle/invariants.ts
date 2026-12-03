import type { FakeTransfer } from "@/lib/testing/resilience-oracle/fake-stripe"

/** One payout leg as the ledger records it, plus what the PRODUCTION rules say about it (never re-derived here). */
export type LegView = {
  orderId: string
  role: string
  status: string
  amountCents: number
  destination: string
  stripeTransferId: string | null
  /** From evaluateTransferReleaseForRole at the end of the scenario (production rule). Undefined = not judged. */
  eligible?: boolean
  /** Instant the order closed (refund / cancel) in the scenario, if it did. */
  closedAt?: number | null
}
export type InvariantResult = { id: string; count: number; examples: string[] }

export function payoutInvariants(
  legs: LegView[],
  transfers: FakeTransfer[],
  reversals: Array<{ transferId: string; amount: number }> = [],
): InvariantResult[] {
  const reversed = (id: string) => reversals.filter((r) => r.transferId === id).reduce((n, r) => n + r.amount, 0)
  const of = (l: LegView) => transfers.filter((t) => t.orderId === l.orderId && t.role === l.role)
  const r = (id: string, bad: LegView[], why: (l: LegView) => string): InvariantResult => ({
    id,
    count: bad.length,
    examples: bad.slice(0, 5).map((l) => `${l.orderId}/${l.role}: ${why(l)}`),
  })
  return [
    r("double_transfer", legs.filter((l) => of(l).length > 1), (l) => `${of(l).length} transfers`),
    r("overpaid_leg", legs.filter((l) => of(l).reduce((s, t) => s + t.amount, 0) > l.amountCents), (l) => `paid ${of(l).reduce((s, t) => s + t.amount, 0)} > due ${l.amountCents}`),
    r("wrong_destination", legs.filter((l) => of(l).some((t) => t.destination !== l.destination)), () => "destination differs"),
    r("success_without_transfer", legs.filter((l) => l.status === "SUCCESS" && !of(l).some((t) => t.id === l.stripeTransferId)), (l) => `recorded ${l.stripeTransferId}`),
    r("paid_not_recorded", legs.filter((l) => of(l).length > 0 && l.status !== "SUCCESS"), (l) => `status ${l.status}`),
    r("paid_on_ineligible_leg", legs.filter((l) => l.eligible === false && of(l).length > 0), () => "rule said not eligible"),
    r("paid_after_close", legs.filter((l) => l.closedAt != null && of(l).some((t) => t.createdAt >= l.closedAt!)), () => "transfer created after the order closed"),
    r(
      "closed_paid_not_recovered",
      legs.filter((l) => l.closedAt != null && of(l).some((t) => reversed(t.id) < t.amount)),
      (l) => `kept ${of(l).reduce((n, t) => n + t.amount - reversed(t.id), 0)} on a closed order`,
    ),
    r("eligible_left_unpaid", legs.filter((l) => l.eligible === true && of(l).length === 0 && l.closedAt == null), (l) => `status ${l.status}`),
  ]
}
