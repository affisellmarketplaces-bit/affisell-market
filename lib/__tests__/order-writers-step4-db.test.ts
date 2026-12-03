/**
 * State machine step 4 — the five writers migrated in step 4, on a REAL PostgreSQL through the REAL Prisma engine, with
 * TWO connections that really overlap (CI job `lightning-db-tests`; opt-in RUN_DB_TESTS=1 + DATABASE_URL_TEST).
 *
 * Same method as `order-shipment-race-db.test.ts` (step 3): connection B locks the order row inside a transaction and
 * commits a refund / cancellation; the writer under test (connection A, the app's own client) starts only once B holds
 * the lock; B commits only once PostgreSQL shows A WAITING on that lock — so A's conditional statement is re-evaluated
 * by PostgreSQL after the money event (READ COMMITTED), which is exactly the production race. Every scenario has a
 * POSITIVE CONTROL on a healthy order (the guarded write must still apply), so a clause that is always false fails.
 *
 * The routes run for real (auth, tracking validation, carrier checks and outbound effects are faked at their module
 * boundary); the supplier-order record and the Lightning claim / settlement statements run through the code's own
 * exports. Local equivalent without Prisma: `scripts/sql/test-step4-writers-race.ts` (psql, 10 scenarios).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

import { dbTestsRequested, pointAtTestDatabase } from "@/lib/testing/db-test-guard"

const RUN_DB = dbTestsRequested()
if (RUN_DB) pointAtTestDatabase()

vi.mock("server-only", () => ({}))
vi.mock("@sentry/nextjs", () => ({ captureMessage: vi.fn(), captureException: vi.fn() }))
const fx = vi.hoisted(() => ({ supplierId: "", alerts: [] as string[], payouts: [] as string[], releases: [] as string[], mails: [] as string[] }))
vi.mock("@/auth", () => ({ auth: async () => ({ user: { id: fx.supplierId, role: "SUPPLIER" } }) }))
vi.mock("@/lib/ops-webhook", () => ({
  opsWebhookAlert: vi.fn(async (t: string) => {
    fx.alerts.push(t)
    return { slack: false, discord: false }
  }),
}))
vi.mock("@/lib/ship-tracking-validate", () => ({
  validateShipTrackingForShip: vi.fn(async (a: { trackingNumber: string }) => ({ ok: true, normalized: a.trackingNumber, verifiedBy: "format" })),
}))
vi.mock("@/lib/trusted-carriers-shared", () => ({
  extractShippingCountryIso2FromAddress: () => "FR",
  isTrustedCarrierLabelForCountry: () => true,
}))
vi.mock("@/lib/emails/notify-order-shipped", () => ({ notifyMarketplaceOrderShipped: vi.fn(async (id: string) => void fx.mails.push(id)) }))
vi.mock("@/lib/medusa/sync-order-fulfillment", () => ({ syncAffisellShipmentToMedusaIfNeeded: vi.fn(async () => {}) }))
vi.mock("@/lib/trigger-order-transfer-release", () => ({ triggerOrderTransferRelease: vi.fn((id: string) => void fx.releases.push(id)) }))
vi.mock("@/lib/stripe-lightning", () => ({
  triggerLightningPayout: vi.fn(async (id: string) => {
    fx.payouts.push(id)
    return { success: false, reason: "test" }
  }),
}))

const stamp = `s4w${Date.now().toString(36)}`

describe.skipIf(!RUN_DB)("step 4 writers — real PostgreSQL, two connections", { timeout: 180_000 }, () => {
  type Client = (typeof import("@/lib/prisma"))["prisma"]
  type Tx = import("@prisma/client").Prisma.TransactionClient
  let prisma: Client
  let other: import("@prisma/client").PrismaClient
  let guard: typeof import("@/lib/orders/order-write-guard")
  let recordSupplierOrderPlaced: (typeof import("@/lib/orders/supplier-order-record.server"))["recordSupplierOrderPlaced"]
  let SUPPLIER_PATCH: (typeof import("@/app/api/supplier/orders/[orderId]/route"))["PATCH"]
  let MARK_SHIPPED: (typeof import("@/app/api/orders/[id]/mark-shipped/route"))["POST"]
  const ids = { supplier: "", affiliate: "", product: "", listing: "" }
  let n = 0

  beforeAll(async () => {
    ;({ prisma } = await import("@/lib/prisma"))
    const { PrismaClient } = await import("@prisma/client")
    other = new PrismaClient({ log: [] })
    guard = await import("@/lib/orders/order-write-guard")
    ;({ recordSupplierOrderPlaced } = await import("@/lib/orders/supplier-order-record.server"))
    ;({ PATCH: SUPPLIER_PATCH } = await import("@/app/api/supplier/orders/[orderId]/route"))
    ;({ POST: MARK_SHIPPED } = await import("@/app/api/orders/[id]/mark-shipped/route"))
    const supplier = await prisma.user.create({ data: { email: `${stamp}-sup@affisell.test`, role: "SUPPLIER", name: "S4 supplier" } })
    const affiliate = await prisma.user.create({ data: { email: `${stamp}-aff@affisell.test`, role: "AFFILIATE", name: "S4 reseller" } })
    const product = await prisma.product.create({
      data: { supplierId: supplier.id, name: "S4 product", description: "s4 db", basePriceCents: 10_000, commissionRate: 10 },
    })
    const listing = await prisma.affiliateProduct.create({ data: { affiliateId: affiliate.id, productId: product.id, sellingPriceCents: 13_000 } })
    Object.assign(ids, { supplier: supplier.id, affiliate: affiliate.id, product: product.id, listing: listing.id })
    fx.supplierId = supplier.id
  }, 60_000)

  afterAll(async () => {
    if (!prisma) return
    const users = [ids.supplier, ids.affiliate].filter(Boolean)
    const orders = (await prisma.order.findMany({ where: { supplierId: { in: users } }, select: { id: true } })).map((o) => o.id)
    await prisma.notification.deleteMany({ where: { orderId: { in: orders } } })
    await prisma.order.deleteMany({ where: { id: { in: orders } } })
    await prisma.affiliateProduct.deleteMany({ where: { affiliateId: { in: users } } })
    await prisma.product.deleteMany({ where: { supplierId: { in: users } } })
    await prisma.user.deleteMany({ where: { id: { in: users } } })
    await other?.$disconnect()
    await prisma.$disconnect()
  }, 60_000)

  beforeEach(() => {
    fx.alerts = []
    fx.payouts = []
    fx.releases = []
    fx.mails = []
  })

  async function newOrder(data: Record<string, unknown> = {}) {
    const tag = `${++n}`
    const order = await prisma.order.create({
      data: {
        productId: ids.product,
        affiliateProductId: ids.listing,
        supplierId: ids.supplier,
        affiliateId: ids.affiliate,
        customerEmail: `buyer-${stamp}-${tag}@affisell.test`,
        shippingAddress: { country: "FR" },
        stripeSessionId: `cs_${stamp}_${tag}`,
        stripePaymentIntentId: `pi_${stamp}_${tag}`,
        status: "paid",
        paymentSettlementStatus: "PAID",
        basePriceCents: 10_000,
        supplierPriceCents: 10_000,
        sellingPriceCents: 13_000,
        subtotalCents: 13_000,
        totalCents: 13_000,
        taxCents: 0,
        commissionCents: 1000,
        marginCents: 3000,
        affiliateMarginCents: 3000,
        affiliatePayoutCents: 1000,
        supplierPayoutCents: 7500,
        ...data,
      } as never,
    })
    return order.id
  }

  const read = (id: string) =>
    prisma.order.findUniqueOrThrow({
      where: { id },
      select: { status: true, paymentSettlementStatus: true, payoutStatus: true, shippedAt: true, trackingNumber: true, supplierOrderId: true, fulfillmentStatus: true },
    })

  async function untilBlocked() {
    for (let i = 0; i < 200; i++) {
      const rows = await prisma.$queryRaw<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND state = 'active'`
      if ((rows[0]?.n ?? 0) >= 1) return
      await new Promise((r) => setTimeout(r, 50))
    }
    throw new Error("the writer never blocked on the row lock")
  }

  /** B locks the row, commits `money` once A is seen waiting; A (`writer`) starts after B holds the lock. */
  async function race<A>(id: string, money: (tx: Tx) => Promise<unknown>, writer: () => Promise<A>): Promise<A> {
    let signal!: () => void
    const locked = new Promise<void>((r) => (signal = r))
    const b = other.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${id} FOR UPDATE`
        signal()
        await money(tx)
        await untilBlocked()
      },
      { timeout: 30_000 },
    )
    const a = locked.then(writer)
    const [, out] = await Promise.all([b, a])
    return out
  }

  const refund = (id: string) => (tx: Tx) => tx.order.update({ where: { id }, data: { status: "refunded", paymentSettlementStatus: "REFUNDED" } })
  const cancel = (id: string) => (tx: Tx) => tx.order.update({ where: { id }, data: { status: "cancelled" } })

  const shipReq = (id: string) =>
    SUPPLIER_PATCH(
      new Request(`http://t/api/supplier/orders/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ action: "mark_shipped", trackingCarrier: "Colissimo", trackingNumber: `TRK${id.slice(-6)}` }),
      }),
      { params: Promise.resolve({ orderId: id }) },
    )
  const prepReq = (id: string) =>
    SUPPLIER_PATCH(new Request(`http://t/api/supplier/orders/${id}`, { method: "PATCH", body: JSON.stringify({ action: "mark_preparing" }) }), {
      params: Promise.resolve({ orderId: id }),
    })
  const manualShipReq = (id: string) =>
    MARK_SHIPPED(
      new Request(`http://t/api/orders/${id}/mark-shipped`, {
        method: "POST",
        body: JSON.stringify({ trackingNumber: `MAN${id.slice(-6)}`, trackingCarrier: "Colissimo" }),
      }),
      { params: Promise.resolve({ id }) },
    )

  it("s1. supplier 'ship' vs refund committed while its statement waits → 409, order NOT re-opened, no payout, no notification", async () => {
    const id = await newOrder()
    const res = await race(id, refund(id), () => shipReq(id))
    expect(res.status).toBe(409)
    expect(await read(id)).toMatchObject({ status: "refunded", paymentSettlementStatus: "REFUNDED", shippedAt: null })
    expect(fx.payouts).toEqual([])
    expect(fx.releases).toEqual([])
    expect(await prisma.notification.count({ where: { orderId: id, type: "ORDER_SHIPPED" } })).toBe(0)
    expect(fx.alerts.length).toBe(1)
    // control: the same route ships a healthy order
    const ok = await newOrder()
    expect((await shipReq(ok)).status).toBe(200)
    expect((await read(ok)).status).toBe("shipped")
  })

  it("s2. supplier 'preparing' vs refund committed while it waits → 409, no 'being packed' notification", async () => {
    const id = await newOrder()
    const res = await race(id, refund(id), () => prepReq(id))
    expect(res.status).toBe(409)
    expect((await read(id)).status).toBe("refunded")
    expect(await prisma.notification.count({ where: { orderId: id } })).toBe(0)
    const ok = await newOrder()
    expect((await prepReq(ok)).status).toBe(200)
    expect((await read(ok)).status).toBe("preparing")
  })

  it("s4. supplier order recorded after a cancellation committed during the purchase → status kept, id kept as a fact", async () => {
    const id = await newOrder()
    const out = await race(id, cancel(id), () => recordSupplierOrderPlaced(prisma, { orderId: id, supplierOrderId: "AE-S4", facts: { fulfillmentStatus: "ORDERED" } }))
    expect(out).toMatchObject({ kind: "order_closed", reason: "order_closed", supplierOrderIdKept: true })
    expect(await read(id)).toMatchObject({ status: "cancelled", supplierOrderId: "AE-S4" })
    const ok = await newOrder()
    expect(await recordSupplierOrderPlaced(prisma, { orderId: ok, supplierOrderId: "AE-OK", facts: { fulfillmentStatus: "ORDERED" } })).toEqual({ kind: "fulfilling" })
    expect(await read(ok)).toMatchObject({ status: "fulfilling", fulfillmentStatus: "ORDERED" })
  })

  it("s9. supplier order replayed on an order already shipped → never moved back to 'fulfilling'", async () => {
    const id = await newOrder({ status: "shipped", shippedAt: new Date("2026-11-01T00:00:00Z"), fulfillmentStatus: "SHIPPED" })
    expect(await recordSupplierOrderPlaced(prisma, { orderId: id, supplierOrderId: "AE-S9", facts: { fulfillmentStatus: "ORDERED" } })).toMatchObject({ kind: "status_kept" })
    expect(await read(id)).toMatchObject({ status: "shipped", fulfillmentStatus: "SHIPPED", supplierOrderId: "AE-S9" })
  })

  it("s6. Lightning claim (the exact where of stripe-lightning) vs refund committed while it waits → not claimed", async () => {
    const claim = (id: string) => () =>
      prisma.order.updateMany({ where: { AND: [guard.whereOrderPayable(id), { payoutStatus: "PENDING" }] }, data: { payoutStatus: "PROCESSING" } })
    const id = await newOrder({ status: "shipped" })
    expect((await race(id, refund(id), claim(id))).count).toBe(0)
    expect((await read(id)).payoutStatus).toBe("PENDING")
    const ok = await newOrder({ status: "shipped" })
    expect((await claim(ok)()).count).toBe(1)
  })

  it("s7. SETTLED after transfers (SETTLEMENT_MAY_SETTLE) vs refund committed while it waits → settlement stays REFUNDED (G3)", async () => {
    const settle = (id: string) => () =>
      prisma.order.updateMany({ where: { AND: [{ id }, guard.SETTLEMENT_MAY_SETTLE] }, data: { paymentSettlementStatus: "SETTLED" } })
    const id = await newOrder({ status: "delivered", payoutStatus: "PROCESSING" })
    expect((await race(id, refund(id), settle(id))).count).toBe(0)
    expect((await read(id)).paymentSettlementStatus).toBe("REFUNDED")
    const ok = await newOrder({ status: "delivered" })
    expect((await settle(ok)()).count).toBe(1)
    expect((await read(ok)).paymentSettlementStatus).toBe("SETTLED")
  })

  it("s8. manual mark-shipped vs cancellation committed while it waits → 409, NOT shipped, no Lightning payout", async () => {
    const id = await newOrder({ status: "preparing" })
    const res = await race(id, cancel(id), () => manualShipReq(id))
    expect(res.status).toBe(409)
    expect(await read(id)).toMatchObject({ status: "cancelled", shippedAt: null })
    expect(fx.payouts).toEqual([])
    const ok = await newOrder({ status: "preparing" })
    expect((await manualShipReq(ok)).status).toBe(200)
    expect((await read(ok)).status).toBe("shipped")
  })

  it("s10. manual re-ship vs DELIVERED committed while it waits → stale: nothing written, delivered kept", async () => {
    // The supplier re-sends the SAME tracking number: on a shipped order this is the only re-ship the tracking lock
    // (`assertSupplierMayRegisterTracking`) lets through, so the request really reaches the guarded statement and waits
    // on the row. With a different number the route answers `tracking_locked` BEFORE any write (s10b): the writer never
    // waits and the progress guard is never exercised — which is what this scenario used to do by mistake.
    const shippedAt = new Date("2026-11-01T00:00:00Z")
    const id = await newOrder({ status: "shipped", shippedAt, fulfillmentStatus: "SHIPPED" })
    const tracking = `MAN${id.slice(-6)}`
    await prisma.order.update({ where: { id }, data: { trackingNumber: tracking } })
    const res = await race(id, (tx) => tx.order.update({ where: { id }, data: { status: "delivered", fulfillmentStatus: "DELIVERED" } }), () => manualShipReq(id))
    expect(res.status).toBe(409)
    // the 409 must come from the guarded statement (progress guard), not from an earlier gate
    expect((await res.json()).code).toBe("order_not_shippable")
    expect(await read(id)).toMatchObject({ status: "delivered", fulfillmentStatus: "DELIVERED", trackingNumber: tracking, shippedAt })
    expect(fx.payouts).toEqual([])
    expect(fx.releases).toEqual([])
    expect(fx.mails).toEqual([])
    expect(fx.alerts).toEqual([]) // stale, not refused: no "goods may have left" alert
    // control: the same re-ship on an order that is still shipped goes through the same statement and is written
    const ok = await newOrder({ status: "shipped", shippedAt, fulfillmentStatus: "SHIPPED" })
    await prisma.order.update({ where: { id: ok }, data: { trackingNumber: `MAN${ok.slice(-6)}` } })
    expect((await manualShipReq(ok)).status).toBe(200)
    expect(await read(ok)).toMatchObject({ status: "shipped", fulfillmentStatus: "SHIPPED", trackingNumber: `MAN${ok.slice(-6)}` })
  })

  it("s10b. manual re-ship with a DIFFERENT tracking number on a shipped order → tracking_locked, nothing written", async () => {
    // What the former s10 actually exercised: kept as its own scenario so that protection stays covered.
    const shippedAt = new Date("2026-11-01T00:00:00Z")
    const id = await newOrder({ status: "shipped", shippedAt, fulfillmentStatus: "SHIPPED", trackingNumber: "OLD" })
    const res = await manualShipReq(id)
    expect(res.status).toBe(409)
    expect((await res.json()).code).toBe("tracking_locked")
    expect(await read(id)).toMatchObject({ status: "shipped", fulfillmentStatus: "SHIPPED", trackingNumber: "OLD", shippedAt })
    expect(fx.payouts).toEqual([])
    expect(fx.releases).toEqual([])
  })
})
