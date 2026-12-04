import { beforeEach, describe, expect, it, vi } from "vitest"

import { fakeOrderDb, matchesWhere, type Row } from "./helpers/order-where-eval"

/**
 * Fulfilment orchestrator (`lib/fulfillment/orchestrator.ts`) — state machine step 2.
 * Auto-buy must never order goods for a closed / unpaid / disputed order, "preparing" only where the machine allows it,
 * tracking updates go through the guarded shipment writer. Order writes run on an in-memory table that evaluates the
 * real `where` clauses.
 */

vi.mock("server-only", () => ({}))

const h = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[],
  db: null as null | { order: { updateMany: (a: unknown) => Promise<{ count: number }> } },
  group: {} as Record<string, unknown>,
  groupUpdates: [] as Record<string, unknown>[],
  shopifyCalls: 0,
  duringPurchase: null as null | (() => void),
  notified: [] as string[],
  events: [] as string[],
  alerts: [] as string[],
}))

vi.mock("@/lib/prisma", () => {
  const client = {
    fulfillmentGroup: {
      findUnique: vi.fn(async () => ({
        ...h.group,
        items: (h.group.items as Array<{ orderId: string }>).map((i) => ({
          ...i,
          order: { ...h.rows.find((r) => r.id === i.orderId), product: { id: "p", name: "P", externalId: "x", sourceSkuId: null, sourceIntegrationId: null, externalProvider: null, importSource: null } },
        })),
      })),
      update: vi.fn(async (a: { data: Record<string, unknown> }) => {
        h.groupUpdates.push(a.data)
        Object.assign(h.group, a.data)
        return {}
      }),
      findMany: vi.fn(async () => [{ status: h.group.status }]),
    },
    fulfillmentItem: {
      findMany: vi.fn(async () =>
        (h.group.items as Array<{ orderId: string }>).map((i) => ({ orderId: i.orderId, fulfillmentGroup: { status: h.group.status } })),
      ),
    },
    supplierIntegration: { findFirst: vi.fn(async () => null) },
    order: {
      findMany: vi.fn(async (a: { where: Record<string, unknown> }) => h.rows.filter((r) => matchesWhere(r, a.where)).map((r) => ({ ...r }))),
      updateMany: vi.fn(async (a: unknown) => h.db!.order.updateMany(a)),
      update: vi.fn(async () => {
        throw new Error("unguarded order.update must not be called")
      }),
    },
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(client)),
    $connect: vi.fn(async () => {}),
  }
  return { prisma: client, fulfillmentPrisma: client }
})
vi.mock("@/lib/fulfillment/providers/shopify-fulfill.provider", () => ({
  createShopifyFulfillmentOrder: vi.fn(async () => {
    h.shopifyCalls += 1
    h.duringPurchase?.()
    return { ok: true, externalOrderId: "SHOP-1", raw: {} }
  }),
}))
vi.mock("@/lib/fulfillment/providers/woo-fulfill.provider", () => ({ createWooFulfillmentOrder: vi.fn() }))
vi.mock("@/lib/emails/dispatch-merchant-order-alerts", () => ({ dispatchMerchantOrderAlerts: vi.fn(async () => {}) }))
vi.mock("@/lib/emails/notify-order-shipped", () => ({
  notifyMarketplaceOrderShipped: vi.fn(async (id: string) => {
    h.notified.push(id)
  }),
}))
vi.mock("@/lib/order-tracking-event", () => ({
  recordOrderTrackingEvent: vi.fn(async (e: { eventType: string; orderId: string }) => {
    h.events.push(`${e.orderId}:${e.eventType}`)
  }),
}))
vi.mock("@/lib/ops-webhook", () => ({
  opsWebhookAlert: vi.fn(async (m: string) => {
    h.alerts.push(m)
    return { slack: false, discord: false }
  }),
}))
vi.mock("@/lib/after-response", () => ({ runAfterResponse: vi.fn() }))

import { fulfillmentOrchestrator } from "@/lib/fulfillment/orchestrator"

function orderRow(id: string, over: Partial<Row> = {}): Row {
  return {
    id,
    status: "paid",
    paymentSettlementStatus: "PAID",
    shippedAt: null,
    trackingNumber: null,
    trackingCarrier: null,
    fulfillmentStatus: "PENDING",
    supplierOrderId: null,
    supplierPreparingAt: null,
    fulfilledAt: null,
    quantity: 1,
    customerEmail: "b@t.test",
    shippingAddress: null,
    supplierId: "s1",
    ...over,
  }
}

function setup(rows: Row[], race?: (i: number, rows: Row[]) => void) {
  h.rows = rows
  h.db = fakeOrderDb(h.rows, race)
  h.group = {
    id: "g1",
    status: "PENDING",
    supplierId: "s1",
    stripeSessionId: "cs_1",
    supplierIntegration: { id: "int1", provider: "SHOPIFY", shopDomain: "x.myshopify.com", accessTokenEncrypted: "enc" },
    items: rows.map((r) => ({ orderId: r.id, quantity: 1 })),
  }
}

beforeEach(() => {
  h.groupUpdates = []
  h.shopifyCalls = 0
  h.duringPurchase = null
  h.notified = []
  h.events = []
  h.alerts = []
})

describe("orchestrator auto-buy — never buys goods for an order nobody pays for", () => {
  it("paid order: bought once, status preparing, supplier order recorded", async () => {
    setup([orderRow("o1")])
    expect(await fulfillmentOrchestrator.autoBuy("g1")).toEqual({ ok: true })
    expect(h.shopifyCalls).toBe(1)
    expect(h.rows[0]).toMatchObject({ status: "preparing", supplierOrderId: "SHOP-1", fulfillmentStatus: "ORDERED" })
  })

  it.each([
    ["refunded", "PAID", "order_closed"],
    ["paid", "REFUNDED", "order_closed"],
    ["cancelled", "CANCELLED", "order_closed"],
    ["paid", "REFUND_PENDING_CLAWBACK", "order_closed"],
    ["pending_payment", "PENDING", "order_unpaid"],
    ["disputed", "PAID", "dispute_open"],
  ])("%s/%s: supplier NOT called, group FAILED, ops alerted, order untouched", async (status, settlement, reason) => {
    setup([orderRow("o1", { status, paymentSettlementStatus: settlement })])
    expect(await fulfillmentOrchestrator.autoBuy("g1")).toEqual({ ok: false, error: "BLOCKED_ORDER_STATE" })
    expect(h.shopifyCalls).toBe(0)
    expect(h.group.status).toBe("FAILED")
    expect(String(h.group.error)).toContain(`o1:${reason}`)
    expect(h.rows[0]).toMatchObject({ status, paymentSettlementStatus: settlement, supplierOrderId: null })
    expect(h.alerts).toHaveLength(1)
  })

  it("one refunded line in a two-line parcel: nothing is bought (no partial purchase decided by a machine)", async () => {
    setup([orderRow("o1"), orderRow("o2", { status: "refunded" })])
    await fulfillmentOrchestrator.autoBuy("g1")
    expect(h.shopifyCalls).toBe(0)
    expect(h.rows[0]!.status).toBe("paid")
  })

  it("retry of a FAILED group days later re-checks the order (it was refunded meanwhile)", async () => {
    setup([orderRow("o1", { status: "refunded" })])
    h.group.status = "FAILED"
    await fulfillmentOrchestrator.retryAutoBuy("g1")
    expect(h.shopifyCalls).toBe(0)
  })

  it("RACE: refund lands during the supplier call — supplier order id kept, order NOT moved to preparing, ops told to cancel at the supplier", async () => {
    setup([orderRow("o1")])
    h.duringPurchase = () => Object.assign(h.rows[0]!, { status: "refunded" })
    await fulfillmentOrchestrator.autoBuy("g1")
    expect(h.rows[0]).toMatchObject({ status: "refunded", supplierOrderId: "SHOP-1", fulfillmentStatus: "PENDING", supplierPreparingAt: null })
    expect(h.alerts.some((a) => a.includes("cancel it at the supplier"))).toBe(true)
  })

  it("backfill line already 'fulfilling': bought, status not moved back to preparing", async () => {
    setup([orderRow("o1", { status: "fulfilling" })])
    await fulfillmentOrchestrator.autoBuy("g1")
    expect(h.shopifyCalls).toBe(1)
    expect(h.rows[0]).toMatchObject({ status: "fulfilling", supplierOrderId: "SHOP-1", fulfillmentStatus: "ORDERED" })
  })
})

describe("orchestrator tracking update — guarded shipment writer", () => {
  it("paid order: shipped, one e-mail; the same tracking again changes nothing and sends nothing", async () => {
    setup([orderRow("o1", { status: "preparing" })])
    await fulfillmentOrchestrator.onTrackingUpdate("g1", "TRK1", "UPS")
    const shippedAt = h.rows[0]!.shippedAt
    expect(h.rows[0]).toMatchObject({ status: "shipped", trackingNumber: "TRK1", fulfillmentStatus: "SHIPPED" })
    await fulfillmentOrchestrator.onTrackingUpdate("g1", "TRK1", "UPS")
    expect(h.rows[0]!.shippedAt).toBe(shippedAt)
    expect(h.notified).toEqual(["o1"])
    expect(h.events).toEqual(["o1:TRACKING_REGISTERED"])
  })

  it("carrier changes the number: TRACKING_UPDATED, no second e-mail", async () => {
    setup([orderRow("o1")])
    await fulfillmentOrchestrator.onTrackingUpdate("g1", "TRK1", "UPS")
    await fulfillmentOrchestrator.onTrackingUpdate("g1", "TRK2", "UPS")
    expect(h.events).toEqual(["o1:TRACKING_REGISTERED", "o1:TRACKING_UPDATED"])
    expect(h.notified).toEqual(["o1"])
  })

  it("refunded order: status / dates / fulfilment status untouched (recalc included), no e-mail, ops alerted, group SHIPPED", async () => {
    setup([orderRow("o1", { status: "refunded", fulfillmentStatus: "ORDERED" })])
    await fulfillmentOrchestrator.onTrackingUpdate("g1", "TRK1", "UPS")
    expect(h.rows[0]).toMatchObject({ status: "refunded", shippedAt: null, fulfillmentStatus: "ORDERED", trackingNumber: "TRK1" })
    expect(h.notified).toEqual([])
    expect(h.alerts).toHaveLength(1)
    expect(h.group.status).toBe("SHIPPED")
  })

  it("mixed parcel (one paid, one cancelled): only the paid buyer is notified", async () => {
    setup([orderRow("o1"), orderRow("o2", { status: "cancelled", paymentSettlementStatus: "CANCELLED" })])
    await fulfillmentOrchestrator.onTrackingUpdate("g1", "TRK1", "UPS")
    expect(h.notified).toEqual(["o1"])
    expect(h.rows[1]!.status).toBe("cancelled")
  })

  it("RACE: dispute opens before the write — facts recorded, \"disputed\" kept", async () => {
    setup([orderRow("o1")], (i, rows) => {
      if (i === 0) Object.assign(rows[0]!, { status: "disputed" })
    })
    await fulfillmentOrchestrator.onTrackingUpdate("g1", "TRK1", "UPS")
    expect(h.rows[0]).toMatchObject({ status: "disputed", trackingNumber: "TRK1" })
  })
})
