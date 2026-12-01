import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * Anti-replay / out-of-order / failure-atomicity hardening of the AutoDS and Shopify webhooks (2026-12-01).
 *
 * AutoDS (`applyAutoDsTrackingUpdate`, shared by the webhook, the open-orders sync and the WooCommerce bridge):
 *  - the "shipped" e-mail was decided by a READ: two identical deliveries at the same time both sent it;
 *  - a late SHIPPED after DELIVERED (or FAILED after SHIPPED) moved the order backwards;
 *  - the claim "e-mail sent" was written in the same update as the order, but the e-mail was a floating promise.
 * Shopify (`ShopifyProvider.handleWebhook`):
 *  - the event was recorded as received BEFORE its work ran: when the work failed, the route answered 500, Shopify
 *    retried with the same X-Shopify-Webhook-Id, the retry was answered "duplicate" — the update was LOST;
 *  - an older products/update delivered late overwrote a newer one.
 *
 * The in-memory database below applies conditional writes in one step (like a row-locked UPDATE), keeps transactions
 * all-or-nothing, and slows reads so concurrent deliveries all read before anyone writes.
 */
type OrderRow = {
  id: string
  autodsStatus: string | null
  autodsTracking: string | null
  autodsTrackingUrl: string | null
  autodsCarrier: string | null
  autodsShippedEmailSentAt: Date | null
  trackingNumber: string | null
  shippedAt: Date | null
  trackingLockedAt: Date | null
  fulfillmentStatus: string | null
  medusaOrderId: string | null
  status: string
}
const st = vi.hoisted(() => ({
  order: null as unknown as OrderRow,
  notified: 0,
  failNextOrderUpdate: false,
  events: new Map<string, unknown>(),
  products: new Map<string, { externalRaw: Record<string, unknown> }>(),
  upserts: [] as string[],
  shopifyFetchOk: true,
  throwInWork: false,
}))
const tick = () => new Promise((r) => setTimeout(r, 5))

function freshOrder(): OrderRow {
  return {
    id: "o1",
    autodsStatus: "PROCESSING",
    autodsTracking: null,
    autodsTrackingUrl: null,
    autodsCarrier: null,
    autodsShippedEmailSentAt: null,
    trackingNumber: null,
    shippedAt: null,
    trackingLockedAt: null,
    fulfillmentStatus: "ORDERED",
    medusaOrderId: null,
    status: "paid",
  }
}

vi.mock("@/lib/prisma", () => {
  const orderModel = (target: () => OrderRow) => ({
    updateMany: vi.fn(async ({ where, data }: { where: Partial<OrderRow>; data: Partial<OrderRow> }) => {
      const row = target()
      const ok = Object.entries(where).every(([k, v]) => k === "id" || row[k as keyof OrderRow] === v)
      if (!ok) return { count: 0 }
      Object.assign(row, data)
      return { count: 1 }
    }),
    update: vi.fn(async ({ data }: { data: Partial<OrderRow> }) => {
      if (st.failNextOrderUpdate) {
        st.failNextOrderUpdate = false
        throw new Error("db write failed")
      }
      return Object.assign(target(), data)
    }),
  })
  const prisma = {
    order: {
      findUnique: vi.fn(async () => {
        const snap = { ...st.order }
        await tick()
        return snap
      }),
      ...orderModel(() => st.order),
    },
    // all-or-nothing: the callback works on a copy, committed only if it resolves
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
      const copy = { ...st.order }
      const tx = { order: orderModel(() => copy) }
      const out = await fn(tx)
      // commit: re-apply only fields the tx changed, on the CURRENT row (other transactions may have committed)
      for (const [k, v] of Object.entries(copy)) if (v !== (st.order as Record<string, unknown>)[k]) Object.assign(st.order, { [k]: v })
      return out
    }),
    supplierWebhookEvent: {
      create: vi.fn(async ({ data }: { data: { shopifyWebhookId: string } }) => {
        if (st.events.has(data.shopifyWebhookId)) throw new Error("Unique constraint failed on the fields: (`shopifyWebhookId`)")
        st.events.set(data.shopifyWebhookId, data)
        return data
      }),
      deleteMany: vi.fn(async ({ where }: { where: { shopifyWebhookId: string } }) => ({ count: st.events.delete(where.shopifyWebhookId) ? 1 : 0 })),
    },
    product: {
      findFirst: vi.fn(async ({ where }: { where: { externalId: string } }) => st.products.get(where.externalId) ?? null),
      findMany: vi.fn(async () => [{ id: "p1", externalId: "42", externalRaw: { variants: [{ inventory_item_id: 7 }] } }]),
    },
  }
  return { prisma }
})

// The serialized transaction model above is not atomic across concurrent callers; make the claim's atomicity real by
// running the whole callback without interleaving (row lock held for the duration of the transaction).
let txChain: Promise<unknown> = Promise.resolve()
beforeAll(async () => {
  const { prisma } = await import("@/lib/prisma")
  const inner = (prisma as unknown as { $transaction: (fn: unknown) => Promise<unknown> }).$transaction
  ;(prisma as unknown as { $transaction: (fn: unknown) => Promise<unknown> }).$transaction = (fn: unknown) => {
    const run = txChain.then(() => inner(fn))
    txChain = run.catch(() => undefined)
    return run
  }
  await import("@/lib/autods/apply-tracking-update")
  await import("@/lib/supplier-sync/shopify/provider")
}, 60_000)

vi.mock("@/lib/emails/notify-order-shipped", () => ({ notifyMarketplaceOrderShipped: vi.fn(async () => void st.notified++) }))
vi.mock("@/lib/medusa/sync-order-fulfillment", () => ({ syncAffisellShipmentToMedusaIfNeeded: vi.fn(async () => undefined) }))
vi.mock("@/lib/autods/fulfillment-log", () => ({ logAutoDsFulfillmentEvent: vi.fn(async () => undefined) }))
vi.mock("@/lib/order-tracking-event", () => ({ recordOrderTrackingEvent: vi.fn(async () => undefined) }))
vi.mock("@/lib/order-carrier-delivery", () => ({ registerPartnerTrackingForCarrierDelivery: vi.fn(async () => undefined) }))
vi.mock("@/lib/after-response", () => ({ runAfterResponse: vi.fn(async (_l: string, task: () => Promise<unknown>) => void (await task())) }))
vi.mock("@/lib/integrations/orchestrator", () => ({ syncOrchestrator: { decouple: vi.fn(async () => undefined) } }))
vi.mock("@/lib/supplier-sync/shopify/credentials", () => ({ resolveShopifyCredentials: () => ({ shopHost: "s.myshopify.com", accessToken: "t" }) }))
vi.mock("@/lib/supplier-sync/queue", () => ({ enqueueShopifyRequest: (fn: () => unknown) => fn() }))
vi.mock("@/lib/shopify-admin-fetch", () => ({
  shopifyAdminFetchJson: vi.fn(async () => {
    if (st.throwInWork) throw new Error("socket hang up")
    return st.shopifyFetchOk
      ? { ok: true, json: { product: { id: 42, title: "T", updated_at: "2026-12-01T10:00:00Z", variants: [{ price: "10.00" }] } } }
      : { ok: false, message: "shopify_502" }
  }),
}))
vi.mock("@/lib/supplier-sync/sync-engine", () => ({
  upsertSyncedProduct: vi.fn(async ({ mapped }: { mapped: { externalId: string; raw: Record<string, unknown> } }) => {
    st.upserts.push(String(mapped.raw.updated_at))
    st.products.set(mapped.externalId, { externalRaw: mapped.raw })
    return { externalId: mapped.externalId, action: "updated" }
  }),
  markIntegrationSyncResult: vi.fn(),
  setSupplierLiveSyncFlag: vi.fn(),
}))

beforeEach(() => {
  st.order = freshOrder()
  st.notified = 0
  st.failNextOrderUpdate = false
  st.events.clear()
  st.products.clear()
  st.upserts = []
  st.shopifyFetchOk = true
  st.throwInWork = false
})

// ------------------------------------------------------------------------------------------------------- AutoDS
async function autods(status: string, tracking: string | null = "TRK1") {
  const { applyAutoDsTrackingUpdate } = await import("@/lib/autods/apply-tracking-update")
  return applyAutoDsTrackingUpdate({
    payload: { autodsOrderId: "A1", status, trackingNumber: tracking, carrier: "UPS" },
    source: "webhook",
    event: `order.${status.toLowerCase()}`,
  })
}

describe("AutoDS — concurrency, order, atomicity", () => {
  it("5 identical SHIPPED deliveries at the same time → ONE e-mail", async () => {
    const out = await Promise.all(Array.from({ length: 5 }, () => autods("SHIPPED")))
    expect(st.notified).toBe(1)
    expect(out.filter((r) => r.emailSent)).toHaveLength(1)
    expect(st.order.fulfillmentStatus).toBe("SHIPPED")
  })

  it("a late SHIPPED after DELIVERED is ignored (no regression, no e-mail)", async () => {
    await autods("SHIPPED")
    await autods("DELIVERED")
    const late = await autods("SHIPPED", "TRK1")
    expect(late.skipped).toBe("stale_status")
    expect([st.order.fulfillmentStatus, st.order.autodsStatus]).toEqual(["DELIVERED", "DELIVERED"])
    expect(st.notified).toBe(1)
  })

  it("a late FAILED after SHIPPED does not send the order back to MANUAL_REQUIRED", async () => {
    await autods("SHIPPED")
    expect((await autods("FAILED", null)).skipped).toBe("stale_status")
    expect(st.order.fulfillmentStatus).toBe("SHIPPED")
  })

  it("order write fails → the e-mail claim rolls back with it; AutoDS's retry then notifies once", async () => {
    st.failNextOrderUpdate = true
    await expect(autods("SHIPPED")).rejects.toThrow("db write failed")
    expect(st.order.autodsShippedEmailSentAt).toBeNull()
    expect(st.notified).toBe(0)
    await autods("SHIPPED")
    expect(st.notified).toBe(1)
  })

  it("a replay after a restart (fresh module state) does not notify again: the claim is in the row", async () => {
    await autods("SHIPPED")
    vi.resetModules()
    await autods("SHIPPED", "TRK1")
    expect(st.notified).toBe(1)
  })

  it("a tracking-number correction at the same stage is still applied", async () => {
    await autods("SHIPPED", "TRK1")
    const r = await autods("SHIPPED", "TRK2")
    expect(r.updated).toBe(true)
    expect(st.order.autodsTracking).toBe("TRK2")
    expect(st.notified).toBe(1)
  })
})

// ------------------------------------------------------------------------------------------------------ Shopify
const integration = { id: "int1", userId: "sup1" } as never
async function shopify(topic: string, payload: Record<string, unknown>, webhookId: string) {
  const { ShopifyProvider } = await import("@/lib/supplier-sync/shopify/provider")
  return new ShopifyProvider().handleWebhook({ integration, topic, shopDomain: "s.myshopify.com", payload, webhookId })
}
const product = (updatedAt: string) => ({ id: 42, title: "T", updated_at: updatedAt, variants: [{ price: "10.00" }] })

describe("Shopify — an event is only kept as processed if its work succeeded", () => {
  it("work fails (Shopify API 502) → claim released → the retry with the SAME webhook id is processed", async () => {
    st.shopifyFetchOk = false
    expect(await shopify("inventory_levels/update", { inventory_item_id: 7, available: 3 }, "wh-1")).toMatchObject({ ok: false })
    expect(st.events.has("wh-1")).toBe(false)
    st.shopifyFetchOk = true
    expect(await shopify("inventory_levels/update", { inventory_item_id: 7, available: 3 }, "wh-1")).toMatchObject({ ok: true, action: "updated" })
    expect(st.upserts).toHaveLength(1)
  })

  it("work throws → claim released and the error still propagates (route answers 500, Shopify retries)", async () => {
    st.throwInWork = true
    await expect(shopify("inventory_levels/update", { inventory_item_id: 7, available: 3 }, "wh-2")).rejects.toThrow("socket hang up")
    expect(st.events.has("wh-2")).toBe(false)
  })

  it("work succeeds → claim kept → a replay is a duplicate (nothing re-applied)", async () => {
    await shopify("products/update", product("2026-12-01T10:00:00Z"), "wh-3")
    expect(await shopify("products/update", product("2026-12-01T10:00:00Z"), "wh-3")).toMatchObject({ action: "duplicate" })
    expect(st.upserts).toHaveLength(1)
  })

  it("out of order: an OLDER products/update delivered after a newer one is ignored", async () => {
    await shopify("products/update", product("2026-12-01T12:00:00Z"), "wh-new")
    expect(await shopify("products/update", product("2026-12-01T11:00:00Z"), "wh-old")).toMatchObject({ action: "stale" })
    expect(st.upserts).toEqual(["2026-12-01T12:00:00Z"])
    expect(await shopify("products/update", product("2026-12-01T13:00:00Z"), "wh-newer")).toMatchObject({ action: "updated" })
  })
})
