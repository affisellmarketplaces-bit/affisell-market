import { describe, expect, it } from "vitest"
import { orderAttentionFromFacts } from "@/lib/commerce/order-attention"
import { buyerOrderSituation } from "@/lib/commerce/buyer-order-situation"

const base = { status: "paid", trackingNumber: null, deliveredAt: null, fulfillmentStatus: null, autodsStatus: null }

describe("orderAttentionFromFacts (DIV-4 — a line waiting for a person is never invisible)", () => {
  it("MANUAL_REQUIRED on a paid order → supplier_check", () => {
    expect(orderAttentionFromFacts({ ...base, fulfillmentStatus: "MANUAL_REQUIRED" })).toBe("supplier_check")
    expect(orderAttentionFromFacts({ ...base, status: "preparing", fulfillmentStatus: "manual_required" })).toBe(
      "supplier_check"
    )
  })
  it("uncertain / failed supplier answer → supplier_check", () => {
    expect(orderAttentionFromFacts({ ...base, autodsStatus: "UNCERTAIN" })).toBe("supplier_check")
    expect(orderAttentionFromFacts({ ...base, autodsStatus: "FAILED" })).toBe("supplier_check")
  })
  it("normal waiting, shipped, delivered or closed → null", () => {
    expect(orderAttentionFromFacts(base)).toBeNull()
    expect(orderAttentionFromFacts({ ...base, autodsStatus: "PLACED" })).toBeNull()
    expect(orderAttentionFromFacts({ ...base, fulfillmentStatus: "MANUAL_REQUIRED", trackingNumber: "LP1" })).toBeNull()
    expect(orderAttentionFromFacts({ ...base, fulfillmentStatus: "MANUAL_REQUIRED", deliveredAt: new Date() })).toBeNull()
    for (const status of ["refunded", "cancelled", "shipped", "pending"])
      expect(orderAttentionFromFacts({ ...base, status, fulfillmentStatus: "MANUAL_REQUIRED" })).toBeNull()
  })
  it("never derives refund_in_progress (money wording = A + C decision)", () => {
    expect(orderAttentionFromFacts({ ...base, status: "refunded" })).toBeNull()
  })
  it("feeds C's situation: a MANUAL_REQUIRED order shows supplier_check from day 0", () => {
    const now = new Date("2026-12-02T12:00:00Z")
    const attention = orderAttentionFromFacts({ ...base, fulfillmentStatus: "MANUAL_REQUIRED" })
    expect(
      buyerOrderSituation(
        { status: "paid", createdAt: "2026-12-02T10:00:00Z", trackingNumber: null, deliveredAt: null, attention },
        now
      )
    ).toEqual({ kind: "supplier_check", days: 0 })
  })
})
