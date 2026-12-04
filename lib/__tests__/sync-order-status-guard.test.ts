import { beforeEach, describe, expect, it, vi } from "vitest"

import { fakeOrderDb, type Row } from "./helpers/order-where-eval"

/**
 * Partner status cron (`lib/suppliers/sync-order-status.ts`) — state machine step 2. The order write runs against an
 * in-memory table that EVALUATES the real `where` clauses, so the races below are the real conditional statements.
 */

vi.mock("server-only", () => ({}))

const h = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[],
  db: null as null | { order: { updateMany: (a: unknown) => Promise<{ count: number }> } },
  remote: { status: "SHIPPED", trackingNumber: "TRK1", trackingUrl: null, carrier: "UPS", raw: {} } as Record<string, unknown>,
  lineUpdates: [] as Record<string, unknown>[],
  notified: 0,
  carrier: 0,
  events: [] as string[],
  alerts: [] as string[],
}))

vi.mock("@/lib/prisma", () => ({
  prisma: {
    supplierFulfillmentOrder: {
      findUnique: vi.fn(async () => ({
        id: "sfo_1",
        supplierOrderId: "SUP-1",
        status: "PROCESSING",
        fulfillmentProviderId: "p1",
        lines: [
          {
            id: "l_1",
            orderId: "o1",
            trackingNumber: null,
            trackingUrl: null,
            fulfilledAt: null,
            order: { ...h.rows[0], product: { name: "X" } },
          },
        ],
      })),
      update: vi.fn(async () => ({})),
    },
    supplierFulfillmentOrderLine: {
      update: vi.fn(async (a: { data: Record<string, unknown> }) => {
        h.lineUpdates.push(a.data)
        return {}
      }),
    },
    order: {
      updateMany: vi.fn(async (a: unknown) => h.db!.order.updateMany(a)),
      update: vi.fn(async () => {
        throw new Error("unguarded order.update must not be called")
      }),
    },
  },
}))
vi.mock("@/lib/suppliers/place-order-bridge", () => ({
  resolveSupplierAdapterForGroup: vi.fn(async () => ({ getOrderStatus: vi.fn(async () => h.remote) })),
}))
vi.mock("@/lib/emails/notify-order-shipped", () => ({
  notifyMarketplaceOrderShipped: vi.fn(async () => {
    h.notified += 1
  }),
}))
vi.mock("@/lib/order-carrier-delivery", () => ({
  registerPartnerTrackingForCarrierDelivery: vi.fn(async () => {
    h.carrier += 1
  }),
}))
vi.mock("@/lib/order-tracking-event", () => ({
  recordOrderTrackingEvent: vi.fn(async (e: { eventType: string }) => {
    h.events.push(e.eventType)
  }),
}))
vi.mock("@/lib/ops-webhook", () => ({
  opsWebhookAlert: vi.fn(async (m: string) => {
    h.alerts.push(m)
    return { slack: false, discord: false }
  }),
}))

import { syncSupplierFulfillmentOrderStatus } from "@/lib/suppliers/sync-order-status"

function setOrder(over: Partial<Row> = {}, race?: (i: number, rows: Row[]) => void) {
  h.rows = [
    {
      id: "o1",
      customerEmail: "b@t.test",
      status: "paid",
      paymentSettlementStatus: "PAID",
      shippedAt: null,
      trackingNumber: null,
      trackingLockedAt: null,
      deliveredAt: null,
      fulfillmentStatus: "ORDERED",
      ...over,
    },
  ]
  h.db = fakeOrderDb(h.rows, race)
}

beforeEach(() => {
  h.remote = { status: "SHIPPED", trackingNumber: "TRK1", trackingUrl: null, carrier: "UPS", raw: {} }
  h.lineUpdates = []
  h.notified = 0
  h.carrier = 0
  h.events = []
  h.alerts = []
})

describe("sync-order-status cron — guarded shipment write", () => {
  it("open paid order: shipped once, one e-mail, one TRACKING_REGISTERED", async () => {
    setOrder()
    const r = await syncSupplierFulfillmentOrderStatus("sfo_1")
    expect(r.updated).toBe(true)
    expect(h.rows[0]).toMatchObject({ status: "shipped", trackingNumber: "TRK1", fulfillmentStatus: "SHIPPED" })
    expect(h.rows[0]!.shippedAt).toBeInstanceOf(Date)
    expect([h.notified, h.events]).toEqual([1, ["TRACKING_REGISTERED"]])
  })

  it("the next poll (same SHIPPED) sends nothing again", async () => {
    setOrder()
    await syncSupplierFulfillmentOrderStatus("sfo_1")
    const shippedAt = h.rows[0]!.shippedAt
    await syncSupplierFulfillmentOrderStatus("sfo_1") // the mock re-reads the row: fresh snapshot
    expect(h.notified).toBe(1)
    expect(h.rows[0]!.shippedAt).toBe(shippedAt)
  })

  it("two overlapping cron runs read the same stale row: one e-mail only", async () => {
    setOrder()
    await Promise.all([syncSupplierFulfillmentOrderStatus("sfo_1"), syncSupplierFulfillmentOrderStatus("sfo_1")])
    expect(h.notified).toBe(1)
    expect(h.events.filter((e) => e === "TRACKING_REGISTERED")).toHaveLength(1)
  })

  it.each([
    ["refunded", "PAID"],
    ["cancelled", "CANCELLED"],
    ["paid", "REFUNDED"],
    ["preparing", "REFUND_PENDING_CLAWBACK"],
  ])("closed order %s/%s: stays closed, no e-mail, no carrier, ops alerted, tracking kept", async (status, settlement) => {
    setOrder({ status, paymentSettlementStatus: settlement })
    await syncSupplierFulfillmentOrderStatus("sfo_1")
    expect(h.rows[0]).toMatchObject({ status, paymentSettlementStatus: settlement, shippedAt: null, fulfillmentStatus: "ORDERED", trackingNumber: "TRK1" })
    expect([h.notified, h.carrier, h.events.length]).toEqual([0, 0, 0])
    expect(h.alerts).toHaveLength(1)
    expect(h.lineUpdates[0]).not.toHaveProperty("fulfilledAt")
  })

  it("unpaid order: never shipped", async () => {
    setOrder({ status: "pending_payment", paymentSettlementStatus: "PENDING" })
    await syncSupplierFulfillmentOrderStatus("sfo_1")
    expect(h.rows[0]).toMatchObject({ status: "pending_payment", shippedAt: null })
    expect(h.notified).toBe(0)
  })

  it("RACE: a cancellation lands between the read and the write — the cancellation wins, no e-mail", async () => {
    setOrder({}, (i, rows) => {
      if (i === 0) Object.assign(rows[0]!, { status: "refunded" })
    })
    await syncSupplierFulfillmentOrderStatus("sfo_1")
    expect(h.rows[0]).toMatchObject({ status: "refunded", shippedAt: null })
    expect(h.notified).toBe(0)
    expect(h.alerts).toHaveLength(1)
  })

  it("dispute open: shipment facts recorded, \"disputed\" kept", async () => {
    setOrder({ status: "disputed" })
    await syncSupplierFulfillmentOrderStatus("sfo_1")
    expect(h.rows[0]).toMatchObject({ status: "disputed", trackingNumber: "TRK1" })
    expect(h.rows[0]!.shippedAt).toBeInstanceOf(Date)
  })

  it("intermediate partner status (PROCESSING) on a closed order: nothing written but the tracking number", async () => {
    h.remote = { status: "PROCESSING", trackingNumber: null, trackingUrl: null, carrier: null, raw: {} }
    setOrder({ status: "refunded" })
    await syncSupplierFulfillmentOrderStatus("sfo_1")
    expect(h.rows[0]).toMatchObject({ status: "refunded", fulfillmentStatus: "ORDERED" })
    expect(h.alerts).toHaveLength(0) // no goods left: no alert
  })

  it("tracking number before shipment, two overlapping runs: carrier registered once", async () => {
    h.remote = { status: "PROCESSING", trackingNumber: "TRK1", trackingUrl: null, carrier: "UPS", raw: {} }
    setOrder()
    await Promise.all([syncSupplierFulfillmentOrderStatus("sfo_1"), syncSupplierFulfillmentOrderStatus("sfo_1")])
    expect(h.carrier).toBe(1)
    expect(h.rows[0]).toMatchObject({ status: "paid", trackingNumber: "TRK1", shippedAt: null })
  })
})
