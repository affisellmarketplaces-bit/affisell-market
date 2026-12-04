import { beforeEach, describe, expect, it, vi } from "vitest"

import { fakeOrderDb, type Row } from "./helpers/order-where-eval"

/** AutoDS tracking (`lib/autods/apply-tracking-update.ts`) — state machine step 2, real `where` evaluation. */

vi.mock("server-only", () => ({}))

const h = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[],
  db: null as null | { order: { updateMany: (a: unknown) => Promise<{ count: number }> } },
  notified: 0,
  medusa: 0,
  carrier: 0,
  events: [] as string[],
  alerts: [] as string[],
  logs: [] as string[],
}))

vi.mock("@/lib/prisma", () => ({
  prisma: {
    order: {
      findUnique: vi.fn(async () => (h.rows[0] ? { ...h.rows[0] } : null)),
      updateMany: vi.fn(async (a: unknown) => h.db!.order.updateMany(a)),
      update: vi.fn(async () => {
        throw new Error("unguarded order.update must not be called")
      }),
    },
  },
}))
vi.mock("@/lib/emails/notify-order-shipped", () => ({
  notifyMarketplaceOrderShipped: vi.fn(async () => {
    h.notified += 1
  }),
}))
vi.mock("@/lib/medusa/sync-order-fulfillment", () => ({
  syncAffisellShipmentToMedusaIfNeeded: vi.fn(async () => {
    h.medusa += 1
  }),
}))
vi.mock("@/lib/autods/fulfillment-log", () => ({
  logAutoDsFulfillmentEvent: vi.fn(async (e: { event: string }) => {
    h.logs.push(e.event)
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

import { applyAutoDsTrackingUpdate } from "@/lib/autods/apply-tracking-update"

function setOrder(over: Partial<Row> = {}, race?: (i: number, rows: Row[]) => void) {
  h.rows = [
    {
      id: "o1",
      autodsStatus: "PROCESSING",
      autodsTracking: null,
      autodsTrackingUrl: null,
      autodsCarrier: null,
      autodsShippedEmailSentAt: null,
      status: "paid",
      paymentSettlementStatus: "PAID",
      trackingNumber: null,
      shippedAt: null,
      trackingLockedAt: null,
      fulfillmentStatus: "ORDERED",
      medusaOrderId: "m1",
      ...over,
    },
  ]
  h.db = fakeOrderDb(h.rows, race)
}

const shipped = (status = "SHIPPED") =>
  applyAutoDsTrackingUpdate({
    payload: { autodsOrderId: "A1", status, trackingNumber: "TRK1", carrier: "UPS" },
    source: "webhook" as never,
    event: "order.updated",
  })

beforeEach(() => {
  h.notified = 0
  h.medusa = 0
  h.carrier = 0
  h.events = []
  h.alerts = []
  h.logs = []
})

describe("AutoDS tracking — guarded shipment write", () => {
  it("open paid order: shipped, one e-mail, e-mail flag set, Medusa synced", async () => {
    setOrder()
    const r = await shipped()
    expect(r).toMatchObject({ ok: true, updated: true, emailSent: true })
    expect(h.rows[0]).toMatchObject({ status: "shipped", fulfillmentStatus: "SHIPPED", trackingNumber: "TRK1", autodsStatus: "SHIPPED" })
    expect(h.rows[0]!.autodsShippedEmailSentAt).toBeInstanceOf(Date)
    expect([h.notified, h.medusa, h.events]).toEqual([1, 1, ["TRACKING_REGISTERED"]])
  })

  it("AutoDS retries the same webhook concurrently: one e-mail only", async () => {
    setOrder()
    await Promise.all([shipped(), shipped(), shipped()])
    expect(h.notified).toBe(1)
    expect(h.events.filter((e) => e === "TRACKING_REGISTERED")).toHaveLength(1)
  })

  it.each([
    ["refunded", "PAID"],
    ["cancelled", "CANCELLED"],
    ["paid", "REFUNDED"],
    ["shipped", "REFUND_PENDING_CLAWBACK"],
  ])("closed order %s/%s: money signals untouched, AutoDS facts kept, ops alerted, no e-mail", async (status, settlement) => {
    setOrder({ status, paymentSettlementStatus: settlement })
    const r = await shipped()
    expect(r).toMatchObject({ ok: true, updated: false, skipped: "order_closed", emailSent: false })
    expect(h.rows[0]).toMatchObject({ status, paymentSettlementStatus: settlement, shippedAt: null, fulfillmentStatus: "ORDERED", autodsStatus: "SHIPPED", autodsTracking: "TRK1", trackingNumber: "TRK1" })
    expect(h.rows[0]!.autodsShippedEmailSentAt).toBeNull()
    expect([h.notified, h.medusa, h.carrier, h.events.length]).toEqual([0, 0, 0, 0])
    expect(h.alerts).toHaveLength(1)
    expect(h.logs).toEqual(["order.updated:refused"])
  })

  it("never-paid order: refused", async () => {
    setOrder({ status: "pending", paymentSettlementStatus: "PENDING" })
    expect((await shipped()).skipped).toBe("order_unpaid")
    expect(h.rows[0]!.status).toBe("pending")
  })

  it("RACE: the refund lands between the read and the write — the refund wins", async () => {
    setOrder({}, (i, rows) => {
      if (i === 0) Object.assign(rows[0]!, { paymentSettlementStatus: "REFUNDED", status: "refunded" })
    })
    const r = await shipped()
    expect(r.skipped).toBe("closed_meanwhile")
    expect(h.rows[0]).toMatchObject({ status: "refunded", shippedAt: null })
    expect(h.notified).toBe(0)
  })

  it("dispute open: facts recorded, status kept", async () => {
    setOrder({ status: "disputed" })
    await shipped()
    expect(h.rows[0]).toMatchObject({ status: "disputed", trackingNumber: "TRK1" })
  })

  it("FAILED on a closed order does not flip its fulfilment status to MANUAL_REQUIRED", async () => {
    setOrder({ status: "refunded" })
    await applyAutoDsTrackingUpdate({ payload: { autodsOrderId: "A1", status: "FAILED" }, source: "webhook" as never, event: "order.failed" })
    expect(h.rows[0]).toMatchObject({ fulfillmentStatus: "ORDERED", autodsStatus: "FAILED" })
    expect(h.alerts).toHaveLength(0)
  })
})
