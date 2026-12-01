/**
 * State machine step 3 — the guarded shipment writes on a REAL PostgreSQL, through the REAL Prisma engine, with TWO
 * connections that really overlap (CI job `lightning-db-tests`; opt-in RUN_DB_TESTS=1 + DATABASE_URL_TEST).
 *
 * What the in-memory proofs can not show: that PostgreSQL re-evaluates the conditional `UPDATE … WHERE` after waiting
 * on a row lock (READ COMMITTED), so a refund / cancellation / dispute committed by ANOTHER connection while the
 * shipment write waits really wins; that the first-shipment claim cannot be won twice; that a killed session or an
 * error inside a transaction leaves nothing half-written. Interleavings are forced, not hoped for: connection B takes
 * the row lock inside a transaction, the test WAITS until PostgreSQL reports connection A blocked on that lock
 * (`pg_stat_activity.wait_event_type = 'Lock'`), and only then lets B commit (or kills it).
 *
 * Asserted on what is PERSISTED (re-read from the database) and on the effects really triggered (buyer e-mails and
 * carrier registrations counted at their module boundary; TRACKING_REGISTERED rows counted in the database).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { createHmac } from "node:crypto"

import { dbTestsRequested, pointAtTestDatabase } from "@/lib/testing/db-test-guard"

const RUN_DB = dbTestsRequested()
if (RUN_DB) pointAtTestDatabase()

vi.mock("server-only", () => ({}))
vi.mock("@sentry/nextjs", () => ({ captureMessage: vi.fn(), captureException: vi.fn() }))
const fx = vi.hoisted(() => ({ emails: [] as string[], carrier: [] as string[], alerts: [] as string[] }))
vi.mock("@/lib/ops-webhook", () => ({
  opsWebhookAlert: vi.fn(async (t: string) => {
    fx.alerts.push(t)
    return { slack: false, discord: false }
  }),
}))
vi.mock("@/lib/emails/notify-order-shipped", () => ({
  notifyMarketplaceOrderShipped: vi.fn(async (orderId: string) => {
    fx.emails.push(orderId)
  }),
}))
vi.mock("@/lib/order-carrier-delivery", () => ({
  registerPartnerTrackingForCarrierDelivery: vi.fn(async (a: { orderId: string }) => {
    fx.carrier.push(a.orderId)
  }),
}))

const stamp = `osr${Date.now().toString(36)}`
const SECRET = `whsec_${stamp}`

describe.skipIf(!RUN_DB)("guarded shipment writes — real PostgreSQL, two connections", { timeout: 180_000 }, () => {
  type Client = (typeof import("@/lib/prisma"))["prisma"]
  let prisma: Client
  let other: import("@prisma/client").PrismaClient
  let writeOrderShipment: (typeof import("@/lib/orders/guarded-shipment-write.server"))["writeOrderShipment"]
  let whereOrderAccepts: (typeof import("@/lib/orders/order-write-guard"))["whereOrderAccepts"]
  let isOrderClosedForPayout: (typeof import("@/lib/orders/payment-state"))["isOrderClosedForPayout"]
  let auditJournal: (typeof import("@/lib/orders/transition-journal"))["auditJournal"]
  let POST: (typeof import("@/app/api/webhooks/supplier-order/route"))["POST"]
  const ids = { supplier: "", affiliate: "", product: "", listing: "", provider: "", batch: "" }
  let n = 0

  beforeAll(async () => {
    ;({ prisma } = await import("@/lib/prisma"))
    const { PrismaClient } = await import("@prisma/client")
    other = new PrismaClient({ log: [] }) // a SECOND client = a second connection pool
    ;({ writeOrderShipment } = await import("@/lib/orders/guarded-shipment-write.server"))
    ;({ whereOrderAccepts } = await import("@/lib/orders/order-write-guard"))
    ;({ isOrderClosedForPayout } = await import("@/lib/orders/payment-state"))
    ;({ auditJournal } = await import("@/lib/orders/transition-journal"))
    ;({ POST } = await import("@/app/api/webhooks/supplier-order/route"))
    const supplier = await prisma.user.create({ data: { email: `${stamp}-sup@affisell.test`, role: "SUPPLIER", name: "OSR supplier" } })
    const affiliate = await prisma.user.create({ data: { email: `${stamp}-aff@affisell.test`, role: "AFFILIATE", name: "OSR reseller" } })
    const product = await prisma.product.create({
      data: { supplierId: supplier.id, name: "OSR product", description: "osr db", basePriceCents: 10_000, commissionRate: 10 },
    })
    const listing = await prisma.affiliateProduct.create({ data: { affiliateId: affiliate.id, productId: product.id, sellingPriceCents: 13_000 } })
    const provider = await prisma.fulfillmentProvider.create({ data: { slug: `${stamp}-prov`, name: "OSR provider", channelType: "AFFISELL_NATIVE" } as never })
    const batch = await prisma.autoFulfillmentBatch.create({ data: { stripeSessionId: `cs_${stamp}_batch`, idempotencyKey: `${stamp}-batch` } })
    Object.assign(ids, { supplier: supplier.id, affiliate: affiliate.id, product: product.id, listing: listing.id, provider: provider.id, batch: batch.id })
  }, 60_000)

  afterAll(async () => {
    if (!prisma) return
    const users = [ids.supplier, ids.affiliate].filter(Boolean)
    const orders = (await prisma.order.findMany({ where: { supplierId: { in: users } }, select: { id: true } })).map((o) => o.id)
    await prisma.supplierFulfillmentOrder.deleteMany({ where: { batchId: ids.batch } })
    await prisma.autoFulfillmentBatch.deleteMany({ where: { id: ids.batch } })
    await prisma.fulfillmentProvider.deleteMany({ where: { id: ids.provider } })
    await prisma.transferAttempt.deleteMany({ where: { orderId: { in: orders } } })
    await prisma.order.deleteMany({ where: { id: { in: orders } } }) // OrderTrackingEvent: cascade
    await prisma.affiliateProduct.deleteMany({ where: { affiliateId: { in: users } } })
    await prisma.product.deleteMany({ where: { supplierId: { in: users } } })
    await prisma.user.deleteMany({ where: { id: { in: users } } })
    await other?.$disconnect()
    await prisma.$disconnect()
  }, 60_000)

  beforeEach(() => {
    fx.emails = []
    fx.carrier = []
    fx.alerts = []
  })

  async function newOrder(status = "paid", paymentSettlementStatus = "PAID") {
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
        status,
        paymentSettlementStatus,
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
      } as never,
    })
    await prisma.transferAttempt.create({
      data: { orderId: order.id, role: "SUPPLIER", destination: "acct_osr_sup", amountCents: 7500, status: "PENDING" } as never,
    })
    return order.id
  }

  const read = (id: string) =>
    prisma.order.findUniqueOrThrow({
      where: { id },
      select: { status: true, paymentSettlementStatus: true, shippedAt: true, trackingNumber: true, fulfillmentStatus: true },
    })

  /** Resolves once PostgreSQL reports at least `count` sessions waiting on a lock (the conflicting write is queued). */
  async function untilBlocked(count = 1) {
    for (let i = 0; i < 200; i++) {
      const rows = await prisma.$queryRaw<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND state = 'active'`
      if ((rows[0]?.n ?? 0) >= count) return
      await new Promise((r) => setTimeout(r, 50))
    }
    throw new Error("the concurrent write never blocked on the row lock")
  }

  /**
   * Connection B: in a transaction, LOCK the order row first (FOR UPDATE), signal it, run `work`, wait until PostgreSQL
   * shows connection A blocked on that lock, then commit. A starts only after `locked`: the order is forced, not timed.
   */
  function holdThenCommit(id: string, work: (tx: import("@prisma/client").Prisma.TransactionClient) => Promise<unknown>) {
    let signal!: () => void
    const locked = new Promise<void>((r) => (signal = r))
    const done = other.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${id} FOR UPDATE`
        signal()
        const out = await work(tx)
        await untilBlocked()
        return out
      },
      { timeout: 30_000 },
    )
    return { locked, done }
  }

  /** B holds the row (doing `work`), A runs `then` once B has the lock; both results. */
  async function race<A>(id: string, work: (tx: import("@prisma/client").Prisma.TransactionClient) => Promise<unknown>, then: () => Promise<A>) {
    const b = holdThenCommit(id, work)
    const a = b.locked.then(then)
    return Promise.all([b.done, a])
  }

  const snap = async (id: string) => {
    const o = await read(id)
    return { status: o.status, paymentSettlementStatus: o.paymentSettlementStatus, shippedAt: o.shippedAt, trackingNumber: o.trackingNumber }
  }
  const shipInput = (orderId: string, snapshot: Awaited<ReturnType<typeof snap>>, now = new Date()) => ({
    orderId,
    snapshot,
    isShipEvent: true,
    facts: { fulfillmentStatus: "SHIPPED" as const, trackingNumber: "TRK-OSR", trackingCarrier: "UPS" },
    tracking: { trackingNumber: "TRK-OSR", trackingCarrier: "UPS" },
    now,
  })

  it("1. refund vs shipment: the refund (connection B) commits while the shipment (A) waits → refused, nothing reopened, payout still closed", async () => {
    const id = await newOrder()
    const stale = await snap(id) // A read "paid" BEFORE the refund
    const [, outcome] = await race(id, (tx) => tx.order.update({ where: { id }, data: { status: "refunded" } }), () => writeOrderShipment(prisma, shipInput(id, stale)))
    expect(outcome).toEqual({ kind: "refused", reason: "closed_meanwhile", trackingKept: true })
    const row = await read(id)
    expect(row).toMatchObject({ status: "refunded", shippedAt: null, fulfillmentStatus: "PENDING", trackingNumber: "TRK-OSR" })
    expect(isOrderClosedForPayout(row)).toBe(true) // the shipment made no payout eligible
    expect((await prisma.transferAttempt.findMany({ where: { orderId: id } })).map((t) => t.status)).toEqual(["PENDING"])
  })

  it("2. dispute vs shipment: 'disputed' committed while the shipment waits → facts recorded, status NOT overwritten", async () => {
    const id = await newOrder()
    const stale = await snap(id)
    const [, outcome] = await race(id, (tx) => tx.order.update({ where: { id }, data: { status: "disputed" } }), () => writeOrderShipment(prisma, shipInput(id, stale)))
    expect(outcome).toMatchObject({ kind: "facts_recorded", first: true })
    const row = await read(id)
    expect(row.status).toBe("disputed")
    expect(row.shippedAt).not.toBeNull()
  })

  it("3. two first-shipment claims: B claims inside its transaction, A waits on the row → exactly one first", async () => {
    const id = await newOrder()
    const stale = await snap(id)
    const tB = new Date("2026-12-01T10:00:00Z")
    const tA = new Date("2026-12-01T10:05:00Z")
    const [b, a] = await race(id, (tx) => writeOrderShipment(tx, shipInput(id, stale, tB)), () => writeOrderShipment(prisma, shipInput(id, stale, tA)))
    expect([b, a]).toEqual([{ kind: "shipped", first: true }, { kind: "shipped", first: false }])
    expect((await read(id)).shippedAt?.toISOString()).toBe(tB.toISOString()) // the winner's date, never overwritten
  })

  it("4. the same partner webhook delivered 5 times at once (real route, real pool): one e-mail, one carrier, one TRACKING_REGISTERED row", async () => {
    process.env.SUPPLIER_ORDER_WEBHOOK_SECRET = SECRET
    const id = await newOrder()
    const supplierOrderId = `SUP-${stamp}-4`
    await prisma.supplierFulfillmentOrder.create({
      data: {
        batchId: ids.batch,
        fulfillmentProviderId: ids.provider,
        supplierOrderId,
        paymentMethod: "NONE",
        status: "PROCESSING",
        lines: { create: [{ orderId: id, productId: ids.product, quantity: 1, unitCostCents: 5000 }] },
      } as never,
    })
    const body = JSON.stringify({ supplierOrderId, status: "SHIPPED", tracking_number: "TRK-OSR-4", carrier: "UPS" })
    const sig = createHmac("sha256", SECRET).update(body).digest("hex")
    const req = () =>
      POST(new Request("http://localhost/api/webhooks/supplier-order", { method: "POST", body, headers: { "content-type": "application/json", "x-affisell-signature": `sha256=${sig}` } }) as never)
    const res = await Promise.all([req(), req(), req(), req(), req()])
    expect(res.map((r) => r.status)).toEqual([200, 200, 200, 200, 200])
    expect(fx.emails).toEqual([id])
    expect(fx.carrier).toEqual([id])
    expect(await prisma.orderTrackingEvent.count({ where: { orderId: id, eventType: "TRACKING_REGISTERED" } })).toBe(1)
    expect(await read(id)).toMatchObject({ status: "shipped", trackingNumber: "TRK-OSR-4" })
  })

  it("5. cancel vs fulfilment: the cancellation commits while the 'preparing' write waits → 0 rows, order stays cancelled", async () => {
    const id = await newOrder()
    const [, written] = await race(id, (tx) => tx.order.update({ where: { id }, data: { status: "refunded" } }), () => prisma.order.updateMany({ where: whereOrderAccepts("preparing_status", [id]), data: { status: "preparing" } }))
    expect(written.count).toBe(0)
    expect((await read(id)).status).toBe("refunded")
  })

  it("6. any shipment after a refund (settlement REFUNDED), retried 3 times: refused every time, nothing changes", async () => {
    const id = await newOrder("refunded", "REFUNDED")
    for (let i = 0; i < 3; i++) {
      const out = await writeOrderShipment(prisma, shipInput(id, await snap(id)))
      expect(out.kind).toBe("refused")
    }
    expect(await read(id)).toMatchObject({ status: "refunded", paymentSettlementStatus: "REFUNDED", shippedAt: null })
    expect(fx.emails).toEqual([])
  })

  it("7a. crash between read and write: the refund's session is KILLED while holding the lock → its write rolls back, the shipment proceeds", async () => {
    const id = await newOrder()
    const stale = await snap(id)
    let signal!: () => void
    const locked = new Promise<void>((r) => (signal = r))
    let terminated = false
    const killed = other
      .$transaction(
        async (tx) => {
          await tx.order.update({ where: { id }, data: { status: "refunded" } }) // takes the row lock
          const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`
          signal()
          await untilBlocked()
          const [{ ok }] = await prisma.$queryRaw<Array<{ ok: boolean }>>`SELECT pg_terminate_backend(${pid}::int) AS ok` // the crash, while A waits
          terminated = ok
          await new Promise((r) => setTimeout(r, 2_000))
        },
        { timeout: 30_000 },
      )
      .then(
        () => "committed",
        () => "crashed",
      )
    const [state, outcome] = await Promise.all([killed, locked.then(() => writeOrderShipment(prisma, shipInput(id, stale)))])
    expect(terminated).toBe(true) // the session really was killed while A was blocked (untilBlocked passed first)
    expect(state).toBe("crashed")
    expect(outcome).toEqual({ kind: "shipped", first: true }) // the refund never committed
    expect((await read(id)).status).toBe("shipped")
  })

  it("7b. error inside a transaction after a guarded write: everything rolls back; the retry ships once", async () => {
    const id1 = await newOrder()
    const id2 = await newOrder()
    await expect(
      prisma.$transaction(async (tx) => {
        await writeOrderShipment(tx, shipInput(id1, await snap(id1)))
        throw new Error("crash in the middle of the parcel")
      }),
    ).rejects.toThrow("crash")
    expect(await read(id1)).toMatchObject({ status: "paid", shippedAt: null })
    const outs = await prisma.$transaction(async (tx) => [
      await writeOrderShipment(tx, shipInput(id1, await snap(id1))),
      await writeOrderShipment(tx, shipInput(id2, await snap(id2))),
    ])
    expect(outs).toEqual([
      { kind: "shipped", first: true },
      { kind: "shipped", first: true },
    ])
  })

  it("8. replay after concurrent transitions: the journal of scenario 1 audits clean; without the refund entry the gap is reported", async () => {
    const id = await newOrder()
    const stale = await snap(id)
    await race(id, (tx) => tx.order.update({ where: { id }, data: { status: "refunded" } }), () => writeOrderShipment(prisma, shipInput(id, stale)))
    const fin = await read(id)
    const P = (status: string, s: string) => ({ status, paymentSettlementStatus: s })
    const journal = [
      { seq: 1, orderId: id, writer: "order-cancel", eventKey: "cancel:1", event: { type: "cancelled" as const }, before: P("paid", "PAID"), after: P("refunded", "PAID"), outcome: "write" as const },
      { seq: 2, orderId: id, writer: "writeOrderShipment", eventKey: "wh:1", event: { type: "shipped" as const }, before: P("refunded", "PAID"), after: P(fin.status, fin.paymentSettlementStatus), outcome: "refuse" as const },
    ]
    const opts = { initial: new Map([[id, P("paid", "PAID")]]), final: new Map([[id, P(fin.status, fin.paymentSettlementStatus)]]) }
    const clean = auditJournal(journal, opts)
    expect(clean.map((f) => `${f.severity}:${f.kind}`)).toEqual(["warning:refused"])
    expect(auditJournal(journal, opts)).toEqual(clean) // deterministic
    const gap = auditJournal([journal[1]!], opts)
    expect(gap.map((f) => f.kind)).toContain("incomplete_history")
  })
})
