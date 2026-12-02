import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * A's cross-review of #76:
 *   D2 — an AutoDS event for an `uncertain` purchase (no AutoDS id stored) was IGNORED (lookup by autodsOrderId only):
 *        it is now attached by OUR id (`sell_site_order_id`), signed webhooks only, claim + order in one transaction.
 *   D4 — the WooCommerce-compatible order feed AutoDS imports from listed `paid` orders (or ANY status asked) outside
 *        the purchase lock: it now obeys the `autods` policy and `whereOrderPurchasable()` (A).
 */
const st = vi.hoisted(() => ({
  claims: new Map<string, { status: string; channel: string; supplierOrderId: string | null }>(),
  order: null as null | Record<string, unknown>,
  findManyWhere: [] as unknown[],
  txFail: false,
}))

vi.mock("@/lib/prisma", () => {
  const order = {
    updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      const o = st.order
      const inList = (where.autodsStatus as { in: string[] }).in
      if (!o || o.id !== where.id || o.autodsOrderId !== null || !inList.includes(o.autodsStatus as string)) return { count: 0 }
      Object.assign(o, data)
      return { count: 1 }
    }),
    findMany: vi.fn(async ({ where }: { where: unknown }) => {
      st.findManyWhere.push(where)
      return []
    }),
    count: vi.fn(async ({ where }: { where: unknown }) => {
      st.findManyWhere.push(where)
      return 0
    }),
  }
  const tx = {
    order,
    $executeRawUnsafe: vi.fn(async (_sql: string, key: string, channel: string, supplierOrderId: string) => {
      const c = st.claims.get(key)
      if (!c || c.channel !== channel || !["uncertain", "claimed"].includes(c.status)) return 0
      st.claims.set(key, { ...c, status: "placed", supplierOrderId })
      return 1
    }),
  }
  return {
    prisma: {
      order,
      $transaction: vi.fn(async (fn: (t: typeof tx) => Promise<unknown>) => {
        const snapClaims = new Map(st.claims)
        const snapOrder = st.order ? { ...st.order } : null
        try {
          return await fn(tx)
        } catch (e) {
          st.claims = snapClaims // rollback
          st.order = snapOrder
          throw e
        }
      }),
    },
  }
})

const { attachOrphanAutoDsEvent } = await import("@/lib/autods/attach-orphan-event.server")
const { parseAutoDsWebhookBody } = await import("@/lib/autods/parse-webhook-payload")
const { classifyAutoDsCreateStatus } = await import("@/lib/autods/create-order-outcome")
const { autodsOrderFeedWhere } = await import("@/lib/woocommerce-compat/autods-order-feed")
const { wooCommerceListOrders, wooCommerceGetOrder } = await import("@/lib/woocommerce-compat/rest-handlers")
const { whereOrderPurchasable, ordersBlockingSupplierPurchase } = await import("@/lib/orders/order-write-guard")
const { matchesWhere } = await import("@/lib/orders/where-eval")

beforeEach(() => {
  st.claims = new Map([["order:o1", { status: "uncertain", channel: "autods", supplierOrderId: null }]])
  st.order = { id: "o1", autodsOrderId: null, autodsStatus: "UNCERTAIN" }
  st.findManyWhere = []
})

describe("D1 — classification of AutoDS create answers (pure)", () => {
  it("only 400/401/403/404/422/429 are refusals; 2xx placed; everything else uncertain", () => {
    for (const c of [200, 201, 204]) expect(classifyAutoDsCreateStatus(c)).toBe("placed")
    for (const c of [400, 401, 403, 404, 422, 429]) expect(classifyAutoDsCreateStatus(c)).toBe("rejected")
    for (const c of [301, 302, 402, 405, 408, 409, 410, 425, 499, 500, 502, 503, 504, Number.NaN])
      expect(classifyAutoDsCreateStatus(c)).toBe("uncertain")
  })
})

describe("D2 — orphan AutoDS event attached by OUR id", () => {
  it("the webhook parser keeps sell_site_order_id", () => {
    const r = parseAutoDsWebhookBody({
      event: "order.shipped",
      data: { autods_order_id: "ADS-7", sell_site_order_id: " o1 ", tracking_number: "T" },
    })
    expect(r.ok && r.payload.sellSiteOrderId).toBe("o1")
  })

  it("uncertain claim + UNCERTAIN order → claim placed with the AutoDS id, order gets it back (one transaction)", async () => {
    expect(await attachOrphanAutoDsEvent({ orderId: "o1", autodsOrderId: "ADS-7" })).toBe(true)
    expect(st.claims.get("order:o1")).toMatchObject({ status: "placed", supplierOrderId: "ADS-7" })
    expect(st.order).toMatchObject({ autodsOrderId: "ADS-7", autodsStatus: "PROCESSING" })
  })

  it("idempotent: a second delivery attaches nothing", async () => {
    await attachOrphanAutoDsEvent({ orderId: "o1", autodsOrderId: "ADS-7" })
    expect(await attachOrphanAutoDsEvent({ orderId: "o1", autodsOrderId: "ADS-7" })).toBe(false)
  })

  it("a REFUSED (rejected) purchase or another channel's claim is never re-attached", async () => {
    st.claims.set("order:o1", { status: "rejected", channel: "autods", supplierOrderId: null })
    expect(await attachOrphanAutoDsEvent({ orderId: "o1", autodsOrderId: "ADS-7" })).toBe(false)
    st.claims.set("order:o1", { status: "uncertain", channel: "cj", supplierOrderId: null })
    expect(await attachOrphanAutoDsEvent({ orderId: "o1", autodsOrderId: "ADS-7" })).toBe(false)
    expect(st.order!.autodsOrderId).toBeNull()
  })

  it("order not attachable (already has an AutoDS id / FAILED) → the claim change is rolled back", async () => {
    st.order = { id: "o1", autodsOrderId: "OTHER", autodsStatus: "PROCESSING" }
    expect(await attachOrphanAutoDsEvent({ orderId: "o1", autodsOrderId: "ADS-7" })).toBe(false)
    expect(st.claims.get("order:o1")!.status).toBe("uncertain")
  })

  it("the route only allows the attachment for a VERIFIED signature", async () => {
    const { readFileSync } = await import("node:fs")
    const src = readFileSync("app/api/webhooks/autods/route.ts", "utf8")
    expect(src).toMatch(/allowAttachBySellSiteOrderId: sigCheck === "valid"/)
  })
})

describe("D4 — the WooCommerce order feed is a supplier-purchase path", () => {
  const OPEN = {
    AUTODS_WOOCOMMERCE_EXPOSE_ORDERS: "1",
    SUPPLIER_PURCHASES_ENABLED: "true",
    SUPPLIER_PURCHASE_CHANNELS: "autods",
    SUPPLIER_PURCHASE_DAILY_LIMITS: "autods=5",
  }
  const saved = { ...process.env }
  afterEach(() => {
    process.env = { ...saved }
  })

  it("nothing exposed unless the flag AND the autods policy allow it", () => {
    expect(autodsOrderFeedWhere({}, null)).toBeNull()
    expect(autodsOrderFeedWhere({ AUTODS_WOOCOMMERCE_EXPOSE_ORDERS: "1" }, null)).toBeNull() // policy closed
    expect(autodsOrderFeedWhere({ ...OPEN, SUPPLIER_PURCHASE_DAILY_LIMITS: "" }, null)).toBeNull()
    expect(autodsOrderFeedWhere(OPEN, null)).not.toBeNull()
  })

  it("only `processing` (or nothing / any) may be asked — ?status=refunded / cancelled / completed get nothing", () => {
    for (const s of ["refunded", "cancelled", "completed", "on-hold", "failed", "disputed", "paid"])
      expect(autodsOrderFeedWhere(OPEN, s), s).toBeNull()
    for (const s of ["processing", "PROCESSING", "any", ""]) expect(autodsOrderFeedWhere(OPEN, s), s).not.toBeNull()
  })

  it("the filter is A's whereOrderPurchasable + paid + no AutoDS order + AutoDS product + physical", () => {
    const w = autodsOrderFeedWhere(OPEN, "processing") as { AND: Array<Record<string, unknown>> }
    expect(w.AND[0]).toEqual(whereOrderPurchasable())
    expect(w.AND[1]).toEqual({ status: "paid", autodsOrderId: null })
    expect(JSON.stringify(w.AND[3])).toContain('"importSource"')
    // evaluated on order states (product clause aside): refunded / cancelled / disputed / unpaid / shipped never listed
    const core = { AND: [w.AND[0], w.AND[1]] }
    const S = ["paid", "Paid", "refunded", "cancelled", "disputed", "pending_payment", "shipped", "preparing"]
    const P = ["PENDING", "PAID", "SETTLED", "PARTIALLY_REFUNDED", "REFUNDED", "REFUND_PENDING_CLAWBACK", "CANCELLED"]
    for (const status of S)
      for (const paymentSettlementStatus of P) {
        const listed = matchesWhere({ status, paymentSettlementStatus, autodsOrderId: null }, core)
        // oracle = A's machine (not a hand-made list): purchasable AND still "paid" (not yet in fulfilment)
        const okState =
          status === "paid" && ordersBlockingSupplierPurchase([{ id: "x", status, paymentSettlementStatus }]).length === 0
        expect(listed, `${status}/${paymentSettlementStatus}`).toBe(okState)
      }
  })

  it("the routes: closed policy → [] and 404 without touching the database; open → the guarded filter is used", async () => {
    process.env = { ...saved, AUTODS_WOOCOMMERCE_EXPOSE_ORDERS: "1" }
    expect(await (await wooCommerceListOrders(new URLSearchParams())).json()).toEqual([])
    expect(await (await wooCommerceListOrders(new URLSearchParams("status=refunded"))).json()).toEqual([])
    expect((await wooCommerceGetOrder("123456")).status).toBe(404)
    expect(st.findManyWhere).toHaveLength(0)
    Object.assign(process.env, OPEN)
    await wooCommerceListOrders(new URLSearchParams("status=refunded"))
    expect(st.findManyWhere).toHaveLength(0)
    await wooCommerceListOrders(new URLSearchParams("status=processing"))
    await wooCommerceGetOrder("123456")
    expect(st.findManyWhere.length).toBeGreaterThan(0)
    for (const w of st.findManyWhere) expect((w as { AND: unknown[] }).AND[0]).toEqual(whereOrderPurchasable())
  })
})
