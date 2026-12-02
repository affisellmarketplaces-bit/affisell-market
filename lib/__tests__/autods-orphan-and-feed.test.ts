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
      $queryRawUnsafe: vi.fn(async (_sql: string, key: string) => {
        const c = st.claims.get(key)
        return c ? [{ status: c.status }] : []
      }),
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
const { autodsOrderFeedDecision } = await import("@/lib/woocommerce-compat/autods-order-feed")
const { wooCommerceListOrders, wooCommerceGetOrder } = await import("@/lib/woocommerce-compat/rest-handlers")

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
    expect(await attachOrphanAutoDsEvent({ orderId: "o1", autodsOrderId: "ADS-7" })).toEqual({ attached: true })
    expect(st.claims.get("order:o1")).toMatchObject({ status: "placed", supplierOrderId: "ADS-7" })
    expect(st.order).toMatchObject({ autodsOrderId: "ADS-7", autodsStatus: "PROCESSING" })
  })

  it("idempotent: a second delivery attaches nothing", async () => {
    await attachOrphanAutoDsEvent({ orderId: "o1", autodsOrderId: "ADS-7" })
    expect(await attachOrphanAutoDsEvent({ orderId: "o1", autodsOrderId: "ADS-7" })).toMatchObject({ attached: false, claimStatus: "placed" })
  })

  it("a REFUSED (rejected) purchase or another channel's claim is never re-attached", async () => {
    st.claims.set("order:o1", { status: "rejected", channel: "autods", supplierOrderId: null })
    expect(await attachOrphanAutoDsEvent({ orderId: "o1", autodsOrderId: "ADS-7" })).toEqual({
      attached: false,
      reason: "claim_not_attachable",
      claimStatus: "rejected", // R3: the caller alerts ops with this
    })
    st.claims.set("order:o1", { status: "uncertain", channel: "cj", supplierOrderId: null })
    expect((await attachOrphanAutoDsEvent({ orderId: "o1", autodsOrderId: "ADS-7" })).attached).toBe(false)
    expect(st.order!.autodsOrderId).toBeNull()
  })

  it("order not attachable (already has an AutoDS id / FAILED) → the claim change is rolled back", async () => {
    st.order = { id: "o1", autodsOrderId: "OTHER", autodsStatus: "PROCESSING" }
    expect(await attachOrphanAutoDsEvent({ orderId: "o1", autodsOrderId: "ADS-7" })).toMatchObject({
      attached: false,
      reason: "order_not_attachable",
    })
    expect(st.claims.get("order:o1")!.status).toBe("uncertain")
  })

  it("the route only allows the attachment for a VERIFIED signature", async () => {
    const { readFileSync } = await import("node:fs")
    const src = readFileSync("app/api/webhooks/autods/route.ts", "utf8")
    expect(src).toMatch(/allowAttachBySellSiteOrderId: sigCheck === "valid"/)
  })
})

describe("N1 + N2 — the WooCommerce order feed is disabled by design (direct API = the only AutoDS purchase path)", () => {
  const saved = { ...process.env }
  afterEach(() => {
    process.env = { ...saved }
  })
  const EVERYTHING_OPEN = {
    AUTODS_WOOCOMMERCE_EXPOSE_ORDERS: "1",
    AUTODS_API_KEY: "k",
    SUPPLIER_PURCHASES_ENABLED: "true",
    SUPPLIER_PURCHASE_CHANNELS: "autods",
    SUPPLIER_PURCHASE_DAILY_LIMITS: "autods=unlimited",
  }

  it("no environment opens it — not the legacy flag, not an open autods channel (no accidental activation)", () => {
    for (const env of [{}, { AUTODS_WOOCOMMERCE_EXPOSE_ORDERS: "1" }, EVERYTHING_OPEN])
      expect(autodsOrderFeedDecision(env)).toMatchObject({ exposed: false, reason: "disabled_by_design" })
    expect(autodsOrderFeedDecision(EVERYTHING_OPEN).legacyFlagSet).toBe(true)
  })

  it("routes: every list / status / id answers empty or 404 and NEVER reads orders (no PENDING / UNCERTAIN / refunded order can leak)", async () => {
    Object.assign(process.env, EVERYTHING_OPEN)
    for (const q of ["", "status=processing", "status=any", "status=refunded", "status=pending&per_page=100"]) {
      const r = await wooCommerceListOrders(new URLSearchParams(q))
      expect(await r.json(), q).toEqual([])
      expect(r.headers.get("X-WP-Total")).toBe("0")
    }
    expect((await wooCommerceGetOrder("123456")).status).toBe(404)
    expect(st.findManyWhere).toHaveLength(0)
  })

  it("checkout no longer counts the feed as a purchase dependency (only the direct API does)", async () => {
    const { readFileSync } = await import("node:fs")
    const src = readFileSync("lib/checkout/deliverability.server.ts", "utf8")
    expect(src).not.toMatch(/AUTODS_WOOCOMMERCE_EXPOSE_ORDERS/)
  })
})
