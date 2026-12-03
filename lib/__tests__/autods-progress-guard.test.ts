import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

import { matchesWhere } from "@/lib/orders/where-eval"

/**
 * AutoDS tracking on top of session A's guarded shipment writer (#72) — session B's cross-review, kept as a test.
 * Runs the REAL writer (`writeOrderShipment` + `whereOrderAccepts`) against an in-memory row whose `updateMany`
 * evaluates the statements with session A's own evaluator (`lib/orders/where-eval.ts`) and applies each write in one
 * step. Reads are slowed down so concurrent deliveries all read before anyone writes.
 * IN-MEMORY MODEL: it shows the decision logic and the interleavings, it is NOT a proof of PostgreSQL behaviour — the
 * real two-session proof is scripts/sql/test-autods-progress-race.ts.
 *  - #72 guarantees: money state (closed / unpaid / disputed), refund race, ONE e-mail for concurrent duplicates.
 *  - this branch adds: no step backwards (late SHIPPED after DELIVERED, late FAILED after SHIPPED), side effects
 *    through after() instead of floating promises.
 */
type Row = Record<string, unknown>
const st = vi.hoisted(() => ({ row: {} as Row, notified: 0, alerts: 0 }))
const tick = () => new Promise((r) => setTimeout(r, 5))

vi.mock("@/lib/prisma", () => ({
  prisma: {
    order: {
      findUnique: vi.fn(async () => {
        const snap = { ...st.row }
        await tick()
        return snap
      }),
      count: vi.fn(async ({ where }: { where: Record<string, unknown> }) => (matchesWhere(st.row, where) ? 1 : 0)),
      updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Row }) => {
        if (!matchesWhere(st.row, where)) return { count: 0 }
        Object.assign(st.row, data)
        return { count: 1 }
      }),
    },
  },
}))
vi.mock("@/lib/emails/notify-order-shipped", () => ({ notifyMarketplaceOrderShipped: vi.fn(async () => void st.notified++) }))
vi.mock("@/lib/medusa/sync-order-fulfillment", () => ({ syncAffisellShipmentToMedusaIfNeeded: vi.fn(async () => undefined) }))
vi.mock("@/lib/autods/fulfillment-log", () => ({ logAutoDsFulfillmentEvent: vi.fn(async () => undefined) }))
vi.mock("@/lib/order-tracking-event", () => ({ recordOrderTrackingEvent: vi.fn(async () => undefined) }))
vi.mock("@/lib/order-carrier-delivery", () => ({ registerPartnerTrackingForCarrierDelivery: vi.fn(async () => undefined) }))
vi.mock("@/lib/after-response", () => ({ runAfterResponse: vi.fn(async (_l: string, task: () => Promise<unknown>) => void (await task())) }))
vi.mock("@/lib/ops-webhook", () => ({ opsWebhookAlert: vi.fn(async () => (st.alerts++, { slack: true, discord: false })) }))

beforeAll(async () => {
  await import("@/lib/autods/apply-tracking-update")
}, 60_000)

beforeEach(() => {
  st.row = {
    id: "o1",
    status: "paid",
    paymentSettlementStatus: "PAID",
    autodsStatus: "PROCESSING",
    autodsTracking: null,
    autodsTrackingUrl: null,
    autodsCarrier: null,
    autodsShippedEmailSentAt: null,
    trackingNumber: null,
    shippedAt: null,
    trackingLockedAt: null,
    fulfillmentStatus: "ORDERED",
    medusaOrderId: null,
  }
  st.notified = 0
  st.alerts = 0
})

async function autods(status: string, tracking: string | null = "TRK1") {
  const { applyAutoDsTrackingUpdate } = await import("@/lib/autods/apply-tracking-update")
  return applyAutoDsTrackingUpdate({
    payload: { autodsOrderId: "A1", status, trackingNumber: tracking, carrier: "UPS" },
    source: "webhook",
    event: `order.${status.toLowerCase()}`,
  })
}

describe("#72 — what it guarantees", () => {
  it("5 identical SHIPPED deliveries at the same time → ONE e-mail (claim on shippedAt IS NULL)", async () => {
    await Promise.all(Array.from({ length: 5 }, () => autods("SHIPPED")))
    expect(st.notified).toBe(1)
    expect(st.row.status).toBe("shipped")
  })

  it.each([
    ["refunded", "PAID"],
    ["cancelled", "PAID"],
    ["paid", "REFUNDED"],
    ["paid", "REFUND_PENDING_CLAWBACK"],
    ["pending_payment", "PENDING"],
  ])("closed / unpaid order (status %s, settlement %s) is never moved to shipped, nobody notified", async (status, settlement) => {
    Object.assign(st.row, { status, paymentSettlementStatus: settlement })
    await autods("SHIPPED")
    expect(st.row.status).toBe(status)
    expect(st.row.shippedAt).toBeNull()
    expect(st.notified).toBe(0)
  })

  it("dispute open: status 'disputed' is kept", async () => {
    st.row.status = "disputed"
    await autods("SHIPPED")
    expect(st.row.status).toBe("disputed")
  })

  it("a refund landing between the read and the write wins (conditional write)", async () => {
    const { prisma } = await import("@/lib/prisma")
    const orig = prisma.order.findUnique
    ;(prisma.order as { findUnique: unknown }).findUnique = vi.fn(async () => {
      const snap = { ...st.row }
      Object.assign(st.row, { status: "refunded" }) // refund commits right after our read
      return snap
    })
    await autods("SHIPPED")
    ;(prisma.order as { findUnique: unknown }).findUnique = orig
    expect(st.row.status).toBe("refunded")
    expect(st.notified).toBe(0)
  })
})

describe("progress guard (this branch) — late events never move an order backwards", () => {
  it("a late SHIPPED after DELIVERED is ignored (stale_status), nothing re-sent", async () => {
    await autods("SHIPPED")
    await autods("DELIVERED")
    expect((await autods("SHIPPED")).skipped).toBe("stale_status")
    expect([st.row.fulfillmentStatus, st.row.autodsStatus]).toEqual(["DELIVERED", "DELIVERED"])
    expect(st.notified).toBe(1)
  })

  it("a late FAILED after SHIPPED does not put a shipped order back in the ops MANUAL_REQUIRED queue", async () => {
    await autods("SHIPPED")
    expect((await autods("FAILED", null)).skipped).toBe("stale_status")
    expect(st.row.fulfillmentStatus).toBe("SHIPPED")
  })

  it("a tracking correction at the same stage is still applied, without a second e-mail", async () => {
    await autods("SHIPPED", "TRK1")
    expect((await autods("SHIPPED", "TRK2")).updated).toBe(true)
    expect(st.row.autodsTracking).toBe("TRK2")
    expect(st.notified).toBe(1)
  })

  it("refused shipment on a closed order: the ops alert goes through after(), not a floating promise", async () => {
    const { runAfterResponse } = await import("@/lib/after-response")
    st.row.status = "refunded"
    await autods("SHIPPED")
    expect(st.alerts).toBe(1)
    expect(runAfterResponse).toHaveBeenCalledWith("autods:ops-alert-shipment-refused", expect.any(Function))
  })
})

describe("progress guard in the STATEMENT (#73 progressGuard) — what the snapshot check cannot see", () => {
  it("DELIVERED and a late SHIPPED processed at the same time (both read ORDERED) → stays DELIVERED, in both orders", async () => {
    for (const order of [["DELIVERED", "SHIPPED"], ["SHIPPED", "DELIVERED"]]) {
      st.row.fulfillmentStatus = "ORDERED"
      st.row.shippedAt = null
      st.row.autodsStatus = "PROCESSING"
      st.notified = 0
      const out = await Promise.all(order.map((s) => autods(s)))
      expect(st.row.fulfillmentStatus, order.join(">")).toBe("DELIVERED")
      expect(st.row.autodsStatus, `${order.join(">")}: stale writes nothing (#73 6fb84b51d)`).toBe("DELIVERED")
      expect(st.row.status).toBe("shipped")
      expect(st.notified).toBeLessThanOrEqual(1)
      if (order[0] === "DELIVERED") expect(out[1]!.skipped).toBe("stale_status")
    }
  })

  it("SHIPPED and a late FAILED at the same time → stays SHIPPED, never back to MANUAL_REQUIRED", async () => {
    const out = await Promise.all([autods("SHIPPED"), autods("FAILED", null)])
    expect(st.row.fulfillmentStatus).toBe("SHIPPED")
    expect(st.row.autodsStatus).toBe("SHIPPED") // not FAILED: a stale event writes nothing
    expect(out[1]!.skipped).toBe("stale_status")
  })

  it("stale ≠ closed_meanwhile: a refund landing during the write → refused + ops alert; a stale event → no alert", async () => {
    const { prisma } = await import("@/lib/prisma")
    const orig = prisma.order.findUnique
    ;(prisma.order as { findUnique: unknown }).findUnique = vi.fn(async () => {
      const snap = { ...st.row }
      Object.assign(st.row, { status: "refunded" })
      return snap
    })
    const r = await autods("SHIPPED")
    ;(prisma.order as { findUnique: unknown }).findUnique = orig
    expect(r.skipped).toBe("closed_meanwhile")
    expect(st.alerts).toBe(1)
    st.row = { ...st.row, status: "paid", fulfillmentStatus: "DELIVERED", autodsStatus: "DELIVERED" }
    st.alerts = 0
    const late = await autods("SHIPPED")
    expect(late.skipped).toBe("stale_status")
    expect(st.alerts).toBe(0)
  })

  it("guard shape per stage (the mutation itself is checked by removing it from the writer call — see the commit message)", async () => {
    const mod = await import("@/lib/autods/progress-guard")
    expect(mod.autodsProgressGuard("SHIPPED")).toEqual({ fulfillmentStatus: { notIn: ["DELIVERED"] } })
    expect(mod.autodsProgressGuard("FAILED")).toEqual({ fulfillmentStatus: { notIn: ["SHIPPED", "DELIVERED"] } })
    expect(mod.autodsProgressGuard("DELIVERED")).toBeUndefined()
  })
})
