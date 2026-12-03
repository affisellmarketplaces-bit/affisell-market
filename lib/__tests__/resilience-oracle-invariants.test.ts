import { describe, expect, it } from "vitest"

import { payoutInvariants, type LegView } from "@/lib/testing/resilience-oracle/invariants"

/** Positive controls of the invariants themselves: each one must fire on a ledger that breaks it, and only it. */
const leg = (o: Partial<LegView> = {}): LegView => ({ orderId: "o1", role: "SUPPLIER", status: "SUCCESS", amountCents: 100, destination: "acct_s", stripeTransferId: "t1", ...o })
const tr = (o: Partial<{ id: string; orderId: string; role: string; amount: number; destination: string; createdAt: number }> = {}) => ({
  id: "t1", orderId: "o1", role: "SUPPLIER", amount: 100, destination: "acct_s", transferGroup: "o1", createdAt: 10, ...o,
})
const fired = (legs: LegView[], ts: ReturnType<typeof tr>[]) => payoutInvariants(legs, ts).filter((i) => i.count > 0).map((i) => i.id)

describe("resilience oracle — payout invariants detect what they claim", () => {
  it("a clean ledger fires nothing", () => expect(fired([leg({ eligible: true })], [tr()])).toEqual([]))
  it("double transfer", () => expect(fired([leg()], [tr(), tr({ id: "t2", amount: 0 })])).toEqual(["double_transfer"]))
  it("overpaid", () => expect(fired([leg()], [tr({ amount: 150 })])).toEqual(["overpaid_leg"]))
  it("wrong destination", () => expect(fired([leg()], [tr({ destination: "acct_x" })])).toEqual(["wrong_destination"]))
  it("success without its transfer", () => expect(fired([leg({ stripeTransferId: "t9" })], [tr()])).toEqual(["success_without_transfer"]))
  it("paid but not recorded", () => expect(fired([leg({ status: "PENDING", stripeTransferId: null })], [tr()])).toEqual(["paid_not_recorded"]))
  it("paid on an ineligible leg", () => expect(fired([leg({ eligible: false })], [tr()])).toEqual(["paid_on_ineligible_leg"]))
  it("paid after close", () => expect(fired([leg({ closedAt: 5 })], [tr({ createdAt: 6 })])).toEqual(["paid_after_close"]))
  it("eligible left unpaid", () => expect(fired([leg({ status: "PENDING", stripeTransferId: null, eligible: true })], [])).toEqual(["eligible_left_unpaid"]))
})
