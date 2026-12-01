import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * AutoDS tracking on top of session A's guarded shipment writer (#72) — session B's cross-review, kept as a test.
 * Runs the REAL writer (`writeOrderShipment` + `whereOrderAccepts`) against an in-memory row whose `updateMany`
 * evaluates Prisma `where` semantics (AND / OR / NOT / in / notIn / equality / null) and applies the write in one step
 * (row lock). Reads are slowed down so concurrent deliveries all read before anyone writes.
 *  - #72 guarantees: money state (closed / unpaid / disputed), refund race, ONE e-mail for concurrent duplicates.
 *  - this branch adds: no step backwards (late SHIPPED after DELIVERED, late FAILED after SHIPPED), side effects
 *    through after() instead of floating promises.
 */
type Row = Record<string, unknown>
const st = vi.hoisted(() => ({ row: {} as Row, notified: 0, alerts: 0 }))
const tick = () => new Promise((r) => setTimeout(r, 5))

function match(row: Row, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([k, c]) => {
    if (k === "AND") return (c as Record<string, unknown>[]).every((w) => match(row, w))
    if (k === "OR") return (c as Record<string, unknown>[]).some((w) => match(row, w))
    if (k === "NOT") return !(Array.isArray(c) ? (c as Record<string, unknown>[]).some((w) => match(row, w)) : match(row, c as Record<string, unknown>))
    const v = row[k]
    if (c === null) return v === null || v === undefined
    if (typeof c !== "object" || c instanceof Date) return v === c
    const f = c as { in?: unknown[]; notIn?: unknown[]; not?: unknown }
    if (f.in) return f.in.includes(v)
    if (f.notIn) return v !== null && v !== undefined && !f.notIn.includes(v)
    if ("not" in f) return f.not === null ? v !== null && v !== undefined : v !== null && v !== f.not
    throw new Error(`filter ${k}`)
  })
}

vi.mock("@/lib/prisma", () => ({
  prisma: {
    order: {
      findUnique: vi.fn(async () => {
        const snap = { ...st.row }
        await tick()
        return snap
      }),
      updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Row }) => {
        if (!match(st.row, where)) return { count: 0 }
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
