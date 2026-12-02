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
    findUnique: vi.fn(async () => (st.order ? { autodsOrderId: st.order.autodsOrderId } : null)),
    updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      const o = st.order
      const inList = (where.autodsStatus as { in: string[] } | undefined)?.in
      if (!o || o.id !== where.id || o.autodsOrderId !== null || (inList && !inList.includes(o.autodsStatus as string))) return { count: 0 }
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
    $queryRawUnsafe: vi.fn(async (sql: string, ...args: unknown[]) => {
      if (sql.includes("FOR SHARE")) {
        const o = st.order
        return o ? [{ id: o.id, status: o.status ?? "paid", paymentSettlementStatus: o.paymentSettlementStatus ?? "PAID" }] : []
      }
      // C7 block: no row → created with the decided status; `rejected` → uncertain; anything else untouched
      const [key, channel, supplierOrderId, status] = args as [string, string, string, string]
      const c = st.claims.get(key)
      if (c && c.status !== "rejected") return []
      const next = c ? "uncertain" : status
      st.claims.set(key, { status: next, channel, supplierOrderId })
      return [{ status: next }]
    }),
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

  it("C7: a REJECTED claim (resolved 'absent' by hand) + signed AutoDS event → key BLOCKED as UNCERTAIN (never promoted to placed), order attached, flagged", async () => {
    st.claims.set("order:o1", { status: "rejected", channel: "autods", supplierOrderId: null })
    expect(await attachOrphanAutoDsEvent({ orderId: "o1", autodsOrderId: "ADS-7" })).toEqual({ attached: true, blockedWithoutReservation: true })
    expect(st.claims.get("order:o1")).toMatchObject({ status: "uncertain", supplierOrderId: "ADS-7" })
  })

  it("C7 (A's test 1): NO claim, paid order → a `placed` claim is created; the order gets the AutoDS id", async () => {
    st.claims.delete("order:o1")
    expect(await attachOrphanAutoDsEvent({ orderId: "o1", autodsOrderId: "ADS-9" })).toEqual({ attached: true, blockedWithoutReservation: true })
    expect(st.claims.get("order:o1")).toMatchObject({ status: "placed", supplierOrderId: "ADS-9", channel: "autods" })
    expect(st.order).toMatchObject({ autodsOrderId: "ADS-9" })
  })

  it("C7 (A's test 2): NO claim, REFUNDED / disputed order → `uncertain` (never placed), still blocking", async () => {
    for (const [status, settlement] of [["refunded", "REFUNDED"], ["disputed", "PAID"], ["cancelled", "CANCELLED"]]) {
      st.claims.delete("order:o1")
      st.order = { id: "o1", autodsOrderId: null, autodsStatus: null, status, paymentSettlementStatus: settlement }
      await attachOrphanAutoDsEvent({ orderId: "o1", autodsOrderId: "ADS-5" })
      expect(st.claims.get("order:o1"), status).toMatchObject({ status: "uncertain", supplierOrderId: "ADS-5" })
    }
  })

  it("C7: NO claim + order already carrying ANOTHER AutoDS id → `uncertain`, order untouched, flagged", async () => {
    st.claims.delete("order:o1")
    st.order = { id: "o1", autodsOrderId: "OTHER", autodsStatus: "PROCESSING" }
    expect(await attachOrphanAutoDsEvent({ orderId: "o1", autodsOrderId: "ADS-7" })).toMatchObject({
      attached: false, reason: "order_not_attachable", blockedWithoutReservation: true, claimStatus: "uncertain",
    })
    expect(st.order.autodsOrderId).toBe("OTHER")
  })

  it("another channel's IN-FLIGHT claim is never touched (neither attached nor blocked)", async () => {
    st.claims.set("order:o1", { status: "uncertain", channel: "cj", supplierOrderId: null })
    expect(await attachOrphanAutoDsEvent({ orderId: "o1", autodsOrderId: "ADS-7" })).toMatchObject({ attached: false, reason: "claim_not_attachable" })
    expect(st.claims.get("order:o1")).toMatchObject({ status: "uncertain", channel: "cj" })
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
