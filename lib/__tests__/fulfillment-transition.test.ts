import { describe, expect, it } from "vitest"

import { decideBlindTrackingWrite, decideMarketplaceShipmentWrite } from "@/lib/orders/fulfillment-transition"

describe("decideMarketplaceShipmentWrite", () => {
  it.each([
    [{ status: "paid", paymentSettlementStatus: "PAID" }, "apply"],
    [{ status: "preparing", paymentSettlementStatus: "PAID" }, "apply"],
    [{ status: "shipped", paymentSettlementStatus: "PARTIALLY_REFUNDED" }, "apply"],
    [{ status: "disputed", paymentSettlementStatus: "PAID" }, "keep_status"],
    [{ status: "refunded", paymentSettlementStatus: "PAID" }, "refuse"],
    [{ status: "CANCELLED", paymentSettlementStatus: "PAID" }, "refuse"],
    [{ status: "shipped", paymentSettlementStatus: "REFUNDED" }, "refuse"],
    [{ status: "shipped", paymentSettlementStatus: "REFUND_PENDING_CLAWBACK" }, "refuse"],
    [{ status: "pending", paymentSettlementStatus: "PENDING" }, "refuse"],
    [{ status: "pending_payment", paymentSettlementStatus: "PENDING" }, "refuse"],
    // Legacy rows: PENDING settlement with a post-payment status are left alone (not judged unpaid).
    [{ status: "shipped", paymentSettlementStatus: "PENDING" }, "apply"],
  ])("%o → %s", (order, kind) => {
    expect(decideMarketplaceShipmentWrite(order).kind).toBe(kind)
  })
})

describe("decideBlindTrackingWrite — contract offered to #66 (allow-list, fail closed)", () => {
  it.each([
    ["paid", "apply"],
    ["fulfilling", "apply"],
    ["shipped", "apply"],
    ["pending_payment", "refuse"],
    ["refunded", "refuse"],
    ["cancelled", "refuse"],
    ["failed", "refuse"],
    ["awaiting_manual_payment", "refuse"],
    ["something_new", "refuse"],
    ["", "refuse"],
  ])("%s → %s", (status, kind) => {
    expect(decideBlindTrackingWrite(status).kind).toBe(kind)
  })
})
