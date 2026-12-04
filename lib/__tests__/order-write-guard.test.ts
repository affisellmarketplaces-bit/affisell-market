import { describe, expect, it } from "vitest"

import { isClosed, transitionOrder, type OrderState } from "@/lib/orders/order-state-machine"
import { ordersBlockingSupplierPurchase, whereOrderAccepts, whereOrderPurchasable } from "@/lib/orders/order-write-guard"

import { matchesWhere } from "./helpers/order-where-eval"

/**
 * Proof that the DATABASE form of the machine (`whereOrderAccepts`) accepts exactly the states the machine accepts.
 * The conditional writes of the migrated writers rely on it: if a clause and the machine disagreed, a race could land
 * a write the machine refuses (or block one it allows).
 */

const STATUSES = [
  "", "pending", "pending_payment", "awaiting_payment", "payment_failed",
  "paid", "Paid", "PAID", "preparing", "Preparing", "fulfilling", "shipped", "Shipped", "SHIPPED", "delivered",
  "completed", "Completed", "COMPLETED", "returned", "disputed", "Disputed", "DISPUTED",
  "refunded", "Refunded", "REFUNDED", "cancelled", "Cancelled", "CANCELLED", "canceled", "Canceled", "CANCELED",
]
// Non-null enum column: every value, never empty.
const SETTLEMENTS = ["PENDING", "PAID", "SETTLED", "PARTIALLY_REFUNDED", "REFUNDED", "REFUND_PENDING_CLAWBACK", "FAILED", "CANCELLED"]

const GRID: OrderState[] = STATUSES.flatMap((status) => SETTLEMENTS.map((paymentSettlementStatus) => ({ status, paymentSettlementStatus })))
const row = (s: OrderState) => ({ id: "o1", ...s })

describe("whereOrderAccepts ≡ order state machine (every status × settlement)", () => {
  it(`grid covers ${STATUSES.length * SETTLEMENTS.length} states`, () => {
    expect(GRID.length).toBe(STATUSES.length * SETTLEMENTS.length)
  })

  it("shipment_facts: written exactly when the order is not closed", () => {
    const bad = GRID.filter((s) => matchesWhere(row(s), whereOrderAccepts("shipment_facts", "o1")) !== !isClosed(s))
    expect(bad).toEqual([])
  })

  it('shipped_status: written exactly when the machine moves the order to "shipped"', () => {
    const bad = GRID.filter((s) => {
      const t = transitionOrder(s, { type: "shipped" })
      const machine = t.outcome !== "refuse" && t.next.status.toLowerCase() === "shipped"
      return matchesWhere(row(s), whereOrderAccepts("shipped_status", "o1")) !== machine
    })
    expect(bad).toEqual([])
  })

  it('preparing_status: written exactly when the machine accepts "fulfilment_started"', () => {
    const bad = GRID.filter((s) => {
      const machine = transitionOrder(s, { type: "fulfilment_started" }).outcome !== "refuse"
      return matchesWhere(row(s), whereOrderAccepts("preparing_status", "o1")) !== machine
    })
    expect(bad).toEqual([])
  })

  it("whereOrderPurchasable: matches exactly the orders ordersBlockingSupplierPurchase lets through", () => {
    const bad = GRID.filter((s) => {
      const blocked = ordersBlockingSupplierPurchase([{ id: "o1", ...s }]).length > 0
      return matchesWhere(row(s), whereOrderPurchasable()) === blocked
    })
    expect(bad).toEqual([])
  })

  it("a list of ids is one clause for all of them; another id never matches", () => {
    const w = whereOrderAccepts("preparing_status", ["a", "b"])
    expect(matchesWhere({ id: "a", status: "paid", paymentSettlementStatus: "PAID" }, w)).toBe(true)
    expect(matchesWhere({ id: "c", status: "paid", paymentSettlementStatus: "PAID" }, w)).toBe(false)
    expect(matchesWhere({ id: "o2", status: "paid", paymentSettlementStatus: "PAID" }, whereOrderAccepts("shipment_facts", "o1"))).toBe(false)
  })

  it("documented limit: a spelling outside lower/Title/UPPER is closed for the machine, not for the clause (none exists in the data)", () => {
    const odd = { status: "rEfUnDeD", paymentSettlementStatus: "PAID" }
    expect(isClosed(odd)).toBe(true)
    expect(matchesWhere(row(odd), whereOrderAccepts("shipment_facts", "o1"))).toBe(true)
  })
})
