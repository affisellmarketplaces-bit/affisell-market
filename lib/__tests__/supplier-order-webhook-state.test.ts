import { createHmac } from "node:crypto"

import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

const h = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[],
  db: null as null | { order: { updateMany: (a: unknown) => Promise<{ count: number }> } },
  lineUpdates: [] as Array<Record<string, unknown>>,
  notified: 0,
  carrierRegistered: 0,
  events: [] as string[],
  alerts: [] as string[],
}))

vi.mock("@/lib/prisma", () => ({
  prisma: {
    supplierFulfillmentOrder: {
      findFirst: vi.fn(async () => ({
        id: "sfo_1",
        lines: [{ id: "l_1", orderId: "ord_1", trackingNumber: null, trackingUrl: null, fulfilledAt: null }],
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
      findUnique: vi.fn(async () => (h.rows[0] ? { ...h.rows[0] } : null)),
      update: vi.fn(async () => {
        throw new Error("unguarded order.update must not be called")
      }),
      updateMany: vi.fn(async (a: unknown) => h.db!.order.updateMany(a)),
    },
  },
}))
vi.mock("@/lib/emails/notify-order-shipped", () => ({
  notifyMarketplaceOrderShipped: vi.fn(async () => {
    h.notified += 1
  }),
}))
vi.mock("@/lib/order-carrier-delivery", () => ({
  registerPartnerTrackingForCarrierDelivery: vi.fn(async () => {
    h.carrierRegistered += 1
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

import { POST } from "@/app/api/webhooks/supplier-order/route"

import { fakeOrderDb, type Row } from "./helpers/order-where-eval"

const SECRET = "test_secret_supplier_order"

function req(body: Record<string, unknown>) {
  const raw = JSON.stringify(body)
  const sig = createHmac("sha256", SECRET).update(raw).digest("hex")
  return new Request("http://localhost/api/webhooks/supplier-order", {
    method: "POST",
    body: raw,
    headers: { "content-type": "application/json", "x-affisell-signature": `sha256=${sig}` },
  }) as never
}

function setOrder(over: Partial<Row> = {}, race?: (i: number, rows: Row[]) => void) {
  h.rows = [
    {
      id: "ord_1",
      shippedAt: null,
      trackingNumber: null,
      trackingCarrier: null,
      trackingLockedAt: null,
      deliveredAt: null,
      fulfilledAt: null,
      fulfillmentStatus: "PROCESSING",
      customerEmail: "b@t.test",
      status: "paid",
      paymentSettlementStatus: "PAID",
      ...over,
    },
  ]
  h.db = fakeOrderDb(h.rows, race)
}
const row = () => h.rows[0]!
const ship = (status = "SHIPPED", tn = "TRK1") => POST(req({ supplierOrderId: "SUP-1", status, tracking_number: tn }))

describe("supplier-order webhook — a shipment never re-opens a closed order", () => {
  beforeEach(() => {
    process.env.SUPPLIER_ORDER_WEBHOOK_SECRET = SECRET
    h.lineUpdates = []
    h.notified = 0
    h.carrierRegistered = 0
    h.events = []
    h.alerts = []
  })

  it("paid order: shipped as before (status, dates, buyer notified once)", async () => {
    setOrder()
    const res = await ship()
    expect(res.status).toBe(200)
    expect(row()).toMatchObject({ status: "shipped", trackingNumber: "TRK1", fulfillmentStatus: "SHIPPED" })
    expect(row().shippedAt).toBeInstanceOf(Date)
    expect([h.notified, h.carrierRegistered, h.events]).toEqual([1, 1, ["TRACKING_REGISTERED"]])
  })

  it("cancelled before the refund webhook (status refunded, settlement still PAID): status NOT overwritten", async () => {
    setOrder({ status: "refunded" })
    await ship()
    expect(row()).toMatchObject({ status: "refunded", shippedAt: null, fulfillmentStatus: "PROCESSING", trackingNumber: "TRK1" })
    expect([h.notified, h.carrierRegistered]).toEqual([0, 0])
    expect(h.alerts.some((a) => a.includes("order_closed"))).toBe(true)
  })

  it.each([
    ["shipped", "REFUNDED"],
    ["cancelled", "CANCELLED"],
    ["delivered", "REFUND_PENDING_CLAWBACK"],
  ])("refused the same way: %s / %s", async (status, settlement) => {
    setOrder({ status, paymentSettlementStatus: settlement })
    await ship("DELIVERED")
    expect(row()).toMatchObject({ status, paymentSettlementStatus: settlement, shippedAt: null })
    expect(h.notified).toBe(0)
  })

  it("unpaid order (pending / PENDING): never marked shipped", async () => {
    setOrder({ status: "pending", paymentSettlementStatus: "PENDING" })
    await ship()
    expect(row()).toMatchObject({ status: "pending", shippedAt: null })
    expect(h.alerts.some((a) => a.includes("order_unpaid"))).toBe(true)
  })

  it("dispute open: shipment facts recorded, the 'disputed' status stays", async () => {
    setOrder({ status: "disputed" })
    await ship()
    expect(row()).toMatchObject({ status: "disputed", trackingNumber: "TRK1" })
    expect(row().shippedAt).toBeInstanceOf(Date)
  })

  it("replay of the same SHIPPED event on a shipped order notifies nobody again", async () => {
    setOrder({ status: "shipped", shippedAt: new Date(), trackingNumber: "TRK1" })
    await ship()
    expect([h.notified, h.carrierRegistered, h.events.length]).toEqual([0, 0, 0])
  })

  it("RACE: a cancellation lands between the read and the write → nothing that matters is written, nobody notified", async () => {
    setOrder({}, (i, rows) => {
      if (i === 0) Object.assign(rows[0]!, { status: "refunded" })
    })
    await ship()
    expect(row()).toMatchObject({ status: "refunded", shippedAt: null, fulfillmentStatus: "PROCESSING" })
    expect([h.notified, h.carrierRegistered]).toEqual([0, 0])
  })

  // ── #68's two residual gaps (closed in step 3) ─────────────────────────────────────────────────────────────────
  it("GAP 1 — RACE: a dispute opens between the read and the write → 'disputed' is NOT overwritten by 'shipped'", async () => {
    setOrder({}, (i, rows) => {
      if (i === 0) Object.assign(rows[0]!, { status: "disputed" })
    })
    await ship()
    expect(row().status).toBe("disputed")
    expect(row().shippedAt).toBeInstanceOf(Date)
  })

  it("GAP 2 — the same webhook delivered 3 times at once: ONE e-mail, ONE carrier registration, ONE TRACKING_REGISTERED", async () => {
    setOrder()
    await Promise.all([ship(), ship(), ship()])
    expect([h.notified, h.carrierRegistered]).toEqual([1, 1])
    expect(h.events.filter((e) => e === "TRACKING_REGISTERED")).toHaveLength(1)
  })

  it("tracking number before shipment delivered twice at once: the carrier is registered once", async () => {
    setOrder()
    await Promise.all([ship("PROCESSING"), ship("PROCESSING")])
    expect(h.carrierRegistered).toBe(1)
    expect(row()).toMatchObject({ status: "paid", trackingNumber: "TRK1", shippedAt: null })
  })
})
