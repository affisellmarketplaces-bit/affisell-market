import { createHmac } from "node:crypto"

import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

const h = vi.hoisted(() => ({
  order: {} as Record<string, unknown>,
  orderUpdates: [] as Array<Record<string, unknown>>,
  lineUpdates: [] as Array<Record<string, unknown>>,
  notified: 0,
  carrierRegistered: 0,
  alerts: [] as string[],
  closedMeanwhile: false,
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
      findUnique: vi.fn(async () => h.order),
      update: vi.fn(async (a: { data: Record<string, unknown> }) => {
        h.orderUpdates.push(a.data)
        return {}
      }),
      updateMany: vi.fn(async (a: { data: Record<string, unknown> }) => {
        if (h.closedMeanwhile) return { count: 0 }
        h.orderUpdates.push(a.data)
        return { count: 1 }
      }),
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
vi.mock("@/lib/order-tracking-event", () => ({ recordOrderTrackingEvent: vi.fn(async () => {}) }))
vi.mock("@/lib/ops-webhook", () => ({
  opsWebhookAlert: vi.fn(async (m: string) => {
    h.alerts.push(m)
    return { slack: false, discord: false }
  }),
}))

import { POST } from "@/app/api/webhooks/supplier-order/route"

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

const order = (over: Record<string, unknown>) => ({
  id: "ord_1",
  shippedAt: null,
  trackingNumber: null,
  trackingLockedAt: null,
  deliveredAt: null,
  fulfillmentStatus: "PROCESSING",
  customerEmail: "b@t.test",
  status: "paid",
  paymentSettlementStatus: "PAID",
  ...over,
})

describe("supplier-order webhook — a shipment never re-opens a closed order", () => {
  beforeEach(() => {
    process.env.SUPPLIER_ORDER_WEBHOOK_SECRET = SECRET
    h.orderUpdates = []
    h.lineUpdates = []
    h.notified = 0
    h.carrierRegistered = 0
    h.alerts = []
    h.closedMeanwhile = false
  })

  it("paid order: shipped as before (status, dates, buyer notified)", async () => {
    h.order = order({})
    const res = await POST(req({ supplierOrderId: "SUP-1", status: "SHIPPED", tracking_number: "TRK1" }))
    expect(res.status).toBe(200)
    expect(h.orderUpdates[0]).toMatchObject({ status: "shipped", trackingNumber: "TRK1" })
    expect(h.notified).toBe(1)
  })

  it("cancelled before the refund webhook (status refunded, settlement still PAID): status NOT overwritten", async () => {
    h.order = order({ status: "refunded", paymentSettlementStatus: "PAID" })
    await POST(req({ supplierOrderId: "SUP-1", status: "SHIPPED", tracking_number: "TRK1" }))
    for (const u of h.orderUpdates) {
      expect(u.status).toBeUndefined()
      expect(u.shippedAt).toBeUndefined()
      expect(u.fulfillmentStatus).toBeUndefined()
    }
    expect(h.orderUpdates).toEqual([{ trackingNumber: "TRK1" }])
    expect(h.notified).toBe(0)
    expect(h.carrierRegistered).toBe(0)
    expect(h.alerts.some((a) => a.includes("order_closed"))).toBe(true)
  })

  it("refunded by settlement, cancelled, or REFUND_PENDING_CLAWBACK: refused the same way", async () => {
    for (const o of [
      { status: "shipped", paymentSettlementStatus: "REFUNDED" },
      { status: "cancelled", paymentSettlementStatus: "CANCELLED" },
      { status: "delivered", paymentSettlementStatus: "REFUND_PENDING_CLAWBACK" },
    ]) {
      h.orderUpdates = []
      h.order = order(o)
      await POST(req({ supplierOrderId: "SUP-1", status: "DELIVERED", tracking_number: "TRK1" }))
      expect(h.orderUpdates.every((u) => u.status === undefined)).toBe(true)
    }
    expect(h.notified).toBe(0)
  })

  it("unpaid order (pending / PENDING): never marked shipped", async () => {
    h.order = order({ status: "pending", paymentSettlementStatus: "PENDING" })
    await POST(req({ supplierOrderId: "SUP-1", status: "SHIPPED", tracking_number: "TRK1" }))
    expect(h.orderUpdates.every((u) => u.status === undefined)).toBe(true)
    expect(h.alerts.some((a) => a.includes("order_unpaid"))).toBe(true)
  })

  it("dispute open: shipment facts recorded, the 'disputed' status stays", async () => {
    h.order = order({ status: "disputed" })
    await POST(req({ supplierOrderId: "SUP-1", status: "SHIPPED", tracking_number: "TRK1" }))
    expect(h.orderUpdates[0]!.status).toBeUndefined()
    expect(h.orderUpdates[0]!.shippedAt).toBeInstanceOf(Date)
  })

  it("replay of the same SHIPPED event on a shipped order notifies nobody again", async () => {
    h.order = order({ status: "shipped", shippedAt: new Date(), trackingNumber: "TRK1" })
    await POST(req({ supplierOrderId: "SUP-1", status: "SHIPPED", tracking_number: "TRK1" }))
    expect(h.notified).toBe(0)
  })

  it("RACE: a cancellation lands between the read and the write → the conditional write changes nothing, nobody notified", async () => {
    h.order = order({})
    h.closedMeanwhile = true
    await POST(req({ supplierOrderId: "SUP-1", status: "SHIPPED", tracking_number: "TRK1" }))
    expect(h.orderUpdates).toEqual([])
    expect(h.notified).toBe(0)
    expect(h.carrierRegistered).toBe(0)
  })
})
