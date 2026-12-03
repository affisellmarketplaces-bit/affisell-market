import { describe, expect, it } from "vitest"

import { buildPendingPayoutsReport, formatPendingPayoutsReport, maskDestination, orderStateClass, type PendingPayoutRow } from "@/lib/finance/pending-payouts-report"

const NOW = new Date("2026-12-03T18:00:00Z")
const DAY = 24 * 3600 * 1000
const row = (over: Partial<PendingPayoutRow>): PendingPayoutRow => ({
  role: "SUPPLIER",
  amountCents: 1000,
  reversedAmountCents: 0,
  destination: "acct_A",
  attempts: 0,
  errorCode: null,
  createdAt: new Date(NOW.getTime() - 2 * DAY),
  orderStatus: "shipped",
  settlement: "PAID",
  payoutStatus: "PENDING",
  currency: "EUR",
  ...over,
})

describe("pending payouts report (read-only exposure before F2)", () => {
  it("totals net of reversals, split by picked / exhausted, role, order state, error code and age", () => {
    const r = buildPendingPayoutsReport(
      [
        row({}),
        row({ role: "AFFILIATE", amountCents: 500, destination: "acct_B" }),
        row({ amountCents: 2000, reversedAmountCents: 500, attempts: 3, errorCode: "OUTCOME_UNKNOWN:timeout", createdAt: new Date(NOW.getTime() - 40 * DAY) }),
        row({ orderStatus: "refunded", settlement: "REFUNDED", destination: "acct_B", createdAt: new Date(NOW.getTime() - 100 * DAY) }),
        row({ orderStatus: "disputed" }),
      ],
      NOW,
    )
    expect(r.pending).toEqual({ count: 5, amountCents: 1000 + 500 + 1500 + 1000 + 1000 })
    expect(r.exhausted).toEqual({ count: 1, amountCents: 1500 })
    expect(r.byRole.AFFILIATE).toEqual({ count: 1, amountCents: 500 })
    expect(r.byOrderState.closed_refunded_or_cancelled.count).toBe(1)
    expect(r.byOrderState.disputed.count).toBe(1)
    expect(r.byErrorCode.OUTCOME_UNKNOWN).toEqual({ count: 1, amountCents: 1500 })
    expect(r.byAge[">90d"].count).toBe(1)
    expect(r.byAge["30-90d"].count).toBe(1)
    expect(r.beneficiaries.count).toBe(2)
    expect(r.beneficiaries.top[0]).toEqual({ destination: "acct_A", legs: 3, amountCents: 3500 })
  })

  it("prints Stripe account ids only — any other destination value is reduced to its kind", () => {
    expect(maskDestination("acct_1AbC")).toBe("acct_1AbC")
    expect(maskDestination("jean@example.com")).toBe("(non-Stripe destination)")
    expect(maskDestination("")).toBe("(empty)")
    const text = formatPendingPayoutsReport(buildPendingPayoutsReport([row({ destination: "FR76 3000 1234" })], NOW))
    expect(text).not.toContain("FR76")
  })

  it("order states: refunded / cancelled / refund settlement are closed; paid or preparing awaits delivery", () => {
    expect(orderStateClass({ orderStatus: "cancelled", settlement: "PAID" })).toBe("closed_refunded_or_cancelled")
    expect(orderStateClass({ orderStatus: "shipped", settlement: "REFUND_PENDING_CLAWBACK" })).toBe("closed_refunded_or_cancelled")
    expect(orderStateClass({ orderStatus: "preparing", settlement: "PAID" })).toBe("awaiting_delivery")
  })

  it("an empty queue is reported as such", () => {
    expect(formatPendingPayoutsReport(buildPendingPayoutsReport([], NOW))).toContain("pending: 0 leg(s), 0.00")
  })
})
