import { beforeEach, describe, expect, it, vi } from "vitest"

import { baseOrderRow, createFakeOrderDb } from "./helpers/fake-order-db"

/**
 * State machine step 4 — the supplier "ship" / "preparing" route and the manual mark-shipped route, on an in-memory
 * table that EVALUATES the real where clauses. Each race test lands a refund / cancellation between the route's read
 * and its write (inside the tracking validation, which is a network call in production). Before step 4 both routes
 * wrote with an unconditional `order.update`: the counter-test (old routes) fails every race case here.
 */

const fake = vi.hoisted(() => ({ db: null as null | ReturnType<typeof import("./helpers/fake-order-db").createFakeOrderDb> }))
const hooks = vi.hoisted(() => ({ verifiedBy: "format" as string, validateArgs: [] as Array<Record<string, unknown>>, registered: [] as string[], onValidate: null as null | (() => void), alerts: [] as string[], payouts: [] as string[], releases: [] as string[], shippedMails: [] as string[], trackingEvents: [] as string[] }))

vi.mock("@/lib/prisma", () => ({
  get prisma() {
    const c = fake.db!.client as Record<string, unknown>
    return { ...c, supplierProfile: { findUnique: async () => ({ lightningEnabled: true }) } }
  },
}))
vi.mock("@/auth", () => ({ auth: async () => ({ user: { id: "sup_1", role: "SUPPLIER" } }) }))
vi.mock("@/lib/supplier-orders-payload", () => ({
  isSupplierBlindDropshipOrder: async () => false,
  mapMarketplaceOrder: (o: unknown) => o,
  supplierOrderInclude: {},
}))
vi.mock("@/lib/supplier-orders-public-api", () => ({ toSupplierFulfillmentOrderPublic: (o: unknown) => o }))
vi.mock("@/lib/emails/notify-order-shipped", () => ({ notifyMarketplaceOrderShipped: async (id: string) => void hooks.shippedMails.push(id) }))
vi.mock("@/lib/medusa/sync-order-fulfillment", () => ({ syncAffisellShipmentToMedusaIfNeeded: async () => {} }))
vi.mock("@/lib/trigger-order-transfer-release", () => ({ triggerOrderTransferRelease: (id: string) => void hooks.releases.push(id) }))
vi.mock("@/lib/stripe-lightning", () => ({
  triggerLightningPayout: async (id: string) => {
    hooks.payouts.push(id)
    return { success: false }
  },
}))
vi.mock("@/lib/trusted-carriers-shared", () => ({
  extractShippingCountryIso2FromAddress: () => "FR",
  isTrustedCarrierLabelForCountry: () => true,
}))
vi.mock("@/lib/ship-tracking-validate", () => ({
  validateShipTrackingForShip: async (a: Record<string, unknown>) => {
    hooks.validateArgs.push(a)
    hooks.onValidate?.()
    return { ok: true, normalized: "TRK123", verifiedBy: hooks.verifiedBy }
  },
}))
vi.mock("@/lib/aftership-tracking", () => ({
  registerAfterShipTracking: async (a: { orderId: string }) => {
    hooks.registered.push(a.orderId)
    return true
  },
}))
vi.mock("@/lib/order-tracking-event", () => ({ recordOrderTrackingEvent: async (e: { orderId: string }) => void hooks.trackingEvents.push(e.orderId) }))
vi.mock("@/lib/order-tracking-lock.shared", () => ({
  assertSupplierMayRegisterTracking: () => ({ ok: true }),
  trackingLockWriteFields: () => ({}),
}))
vi.mock("@/lib/ops-webhook", () => ({
  opsWebhookAlert: async (t: string) => {
    hooks.alerts.push(t)
    return { slack: false, discord: false }
  },
}))

import { PATCH } from "@/app/api/supplier/orders/[orderId]/route"
import { POST as MARK_SHIPPED } from "@/app/api/orders/[id]/mark-shipped/route"

const ship = () =>
  PATCH(
    new Request("http://t/api/supplier/orders/o1", {
      method: "PATCH",
      body: JSON.stringify({ action: "mark_shipped", trackingCarrier: "Colissimo", trackingNumber: "TRK123" }),
    }),
    { params: Promise.resolve({ orderId: "o1" }) },
  )
const prepare = () =>
  PATCH(new Request("http://t/api/supplier/orders/o1", { method: "PATCH", body: JSON.stringify({ action: "mark_preparing" }) }), {
    params: Promise.resolve({ orderId: "o1" }),
  })
const manualShip = () =>
  MARK_SHIPPED(
    new Request("http://t/api/orders/o1/mark-shipped", {
      method: "POST",
      body: JSON.stringify({ trackingNumber: "TRK123", trackingCarrier: "Colissimo" }),
    }),
    { params: Promise.resolve({ id: "o1" }) },
  )

const refund = () => Object.assign(fake.db!.row(), { status: "refunded", paymentSettlementStatus: "REFUNDED" })
const cancelOnlyStatus = () => Object.assign(fake.db!.row(), { status: "refunded" }) // cancellation: status first, settlement later
const dispute = () => Object.assign(fake.db!.row(), { status: "disputed" })

beforeEach(() => {
  fake.db = createFakeOrderDb()
  fake.db.seed(baseOrderRow())
  hooks.onValidate = null
  hooks.verifiedBy = "format"
  hooks.validateArgs = []
  hooks.registered = []
  hooks.alerts = []
  hooks.payouts = []
  hooks.releases = []
  hooks.shippedMails = []
  hooks.trackingEvents = []
})

describe("supplier route — mark_shipped (step 4)", () => {
  it("normal path: shipped, buyer notified once, payout path triggered", async () => {
    const res = await ship()
    expect(res.status).toBe(200)
    expect(fake.db!.row()).toMatchObject({ status: "shipped", trackingNumber: "TRK123", fulfillmentStatus: "SHIPPED" })
    expect(fake.db!.row().shippedAt).toBeInstanceOf(Date)
    expect(fake.db!.state.notifications.map((n) => n.type)).toEqual(["ORDER_SHIPPED"])
    expect(hooks.payouts).toEqual(["o1"])
    expect(hooks.shippedMails).toEqual(["o1"])
  })

  it.each([
    ["full refund", refund],
    ["cancellation (status written before the settlement)", cancelOnlyStatus],
  ])("%s landing during tracking validation: order NOT re-opened, no notification, no payout, ops alerted, tracking kept", async (_l, land) => {
    hooks.onValidate = land
    const res = await ship()
    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ code: "order_not_shippable" })
    expect(fake.db!.row().status).toBe("refunded")
    expect(fake.db!.row().shippedAt).toBeNull()
    expect(fake.db!.row().trackingNumber).toBe("TRK123") // kept for a recall
    expect(fake.db!.state.notifications).toEqual([])
    expect(hooks.payouts).toEqual([])
    expect(hooks.releases).toEqual([])
    expect(hooks.shippedMails).toEqual([])
    expect(hooks.trackingEvents).toEqual([])
    expect(hooks.alerts.some((a) => a.includes("goods may have left"))).toBe(true)
  })

  it("a dispute opened during validation keeps 'disputed' and triggers nothing", async () => {
    hooks.onValidate = dispute
    const res = await ship()
    expect(res.status).toBe(409)
    expect(fake.db!.row().status).toBe("disputed")
    expect(hooks.payouts).toEqual([])
    expect(fake.db!.state.notifications).toEqual([])
  })

  it("snapshot status 'paid' but settlement already REFUNDED (webhook first): refused — the old route shipped it", async () => {
    Object.assign(fake.db!.row(), { paymentSettlementStatus: "REFUNDED" })
    const res = await ship()
    expect(res.status).toBe(409)
    expect(fake.db!.row().status).toBe("paid")
    expect(hooks.payouts).toEqual([])
  })

  it("another writer shipped it during validation: stale, nothing written, no second notification", async () => {
    hooks.onValidate = () => Object.assign(fake.db!.row(), { status: "shipped", shippedAt: new Date(0), trackingNumber: "OTHER" })
    const res = await ship()
    expect(res.status).toBe(409)
    expect(fake.db!.row().trackingNumber).toBe("OTHER")
    expect(fake.db!.state.notifications).toEqual([])
    expect(hooks.payouts).toEqual([])
  })
})

describe("carrier registration happens only after the guarded write (step 4)", () => {
  it.each([["supplier route", () => ship()], ["manual mark-shipped", () => manualShip()]])("%s: validation never registers; a shipped order is registered once", async (_l, run) => {
    hooks.verifiedBy = "aftership"
    expect((await run()).status).toBe(200)
    expect(hooks.validateArgs.every((a) => a.register === false)).toBe(true)
    expect(hooks.registered).toEqual(["o1"])
  })

  it.each([["supplier route", () => ship()], ["manual mark-shipped", () => manualShip()]])("%s: refund landing during validation → NO carrier registration", async (_l, run) => {
    hooks.verifiedBy = "aftership"
    hooks.onValidate = refund
    expect((await run()).status).toBe(409)
    expect(hooks.registered).toEqual([])
  })

  it("format-only verification (no AfterShip) registers nothing, as before", async () => {
    expect((await ship()).status).toBe(200)
    expect(hooks.registered).toEqual([])
  })
})

describe("supplier route — mark_preparing (step 4)", () => {
  it("normal path: preparing + buyer and reseller notified", async () => {
    const res = await prepare()
    expect(res.status).toBe(200)
    expect(fake.db!.row().status).toBe("preparing")
    expect(fake.db!.state.notifications.map((n) => n.type)).toEqual(["ORDER_PREPARING", "ORDER_PREP_UPDATE"])
  })

  it("settlement REFUNDED while status still 'paid': refused, nobody told 'being packed'", async () => {
    Object.assign(fake.db!.row(), { paymentSettlementStatus: "REFUNDED" })
    const res = await prepare()
    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ code: "order_not_preparable" })
    expect(fake.db!.row().status).toBe("paid")
    expect(fake.db!.state.notifications).toEqual([])
  })

  it("never-paid order (status paid typo-free but settlement PENDING + pre-payment status) stays untouched", async () => {
    Object.assign(fake.db!.row(), { status: "pending", paymentSettlementStatus: "PENDING" })
    const res = await prepare()
    expect(res.status).toBe(409)
    expect(fake.db!.row().status).toBe("pending")
  })

  it("an order of ANOTHER supplier is never written (the claim carries supplierId)", async () => {
    Object.assign(fake.db!.row(), { supplierId: "sup_2" })
    const res = await prepare()
    expect(res.status).toBe(404)
    expect(fake.db!.row().status).toBe("paid")
  })
})

describe("manual mark-shipped route (step 4)", () => {
  it("normal path: shipped, Lightning path offered", async () => {
    const res = await manualShip()
    expect(res.status).toBe(200)
    expect(fake.db!.row()).toMatchObject({ status: "shipped", trackingNumber: "TRK123" })
    expect(hooks.payouts).toEqual(["o1"])
    expect(hooks.trackingEvents).toEqual(["o1"])
  })

  it.each([
    ["full refund", refund],
    ["cancellation", () => Object.assign(fake.db!.row(), { status: "cancelled", paymentSettlementStatus: "CANCELLED" })],
  ])("%s landing during validation: 409, NOT shipped, no Lightning payout, ops alerted", async (_l, land) => {
    hooks.onValidate = land
    const res = await manualShip()
    expect(res.status).toBe(409)
    expect(["refunded", "cancelled"]).toContain(fake.db!.row().status)
    expect(fake.db!.row().shippedAt).toBeNull()
    expect(hooks.payouts).toEqual([])
    expect(hooks.trackingEvents).toEqual([])
    expect(hooks.alerts.length).toBe(1)
  })

  it("tracking correction on an already shipped order keeps the ORIGINAL shipment date", async () => {
    const first = new Date("2026-11-01T10:00:00Z")
    Object.assign(fake.db!.row(), { status: "shipped", shippedAt: first, trackingNumber: "OLD" })
    const res = await manualShip()
    expect(res.status).toBe(200)
    expect(fake.db!.row().trackingNumber).toBe("TRK123")
    expect(fake.db!.row().shippedAt).toBe(first)
  })

  it("delivered meanwhile (another writer): stale, nothing written, no payout", async () => {
    hooks.onValidate = () => Object.assign(fake.db!.row(), { status: "delivered", shippedAt: new Date(0), trackingNumber: "X" })
    const res = await manualShip()
    expect(res.status).toBe(409)
    expect(fake.db!.row().trackingNumber).toBe("X")
    expect(hooks.payouts).toEqual([])
  })

  it("no statement of either route is an unconditional order.update (the fake throws on it)", async () => {
    await ship()
    fake.db = createFakeOrderDb()
    fake.db.seed(baseOrderRow())
    await manualShip()
    expect(fake.db.state.statements.length).toBeGreaterThan(0)
  })
})
