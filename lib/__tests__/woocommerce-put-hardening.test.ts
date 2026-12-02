import { beforeEach, describe, expect, it, vi } from "vitest"

const db = vi.hoisted(() => ({ orders: [] as Array<Record<string, unknown>>, tracking: vi.fn() }))
vi.mock("@/lib/prisma", () => ({
  prisma: {
    order: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const o = db.orders.find((x) => x.id === where.id)
        return o ? { ...o, product: { name: "P" } } : null
      }),
      findMany: vi.fn(async () => db.orders.filter((o) => o.status === "paid")),
    },
  },
}))
vi.mock("@/lib/autods/apply-tracking-update", () => ({ applyAutoDsTrackingUpdate: db.tracking }))

import { stableNumericId, wooCommerceUpdateOrder } from "@/lib/woocommerce-compat/rest-handlers"

const order = (id: string) => ({
  id, quantity: 1, sellingPriceCents: 1000, customerEmail: "buyer@example.com", createdAt: new Date(), status: "paid",
  trackingNumber: null, autodsOrderId: null, autodsStatus: null,
})

beforeEach(() => {
  db.orders = [order("ord_a"), order("ord_b")]
  db.tracking.mockReset()
})

describe("WooCommerce PUT — the order is selected by the URL id only", () => {
  it("a body `_affisell_order_id` naming ANOTHER order than the URL is refused (404), nothing written", async () => {
    const r = await wooCommerceUpdateOrder(String(stableNumericId("ord_a")), {
      meta_data: [{ key: "_affisell_order_id", value: "ord_b" }, { key: "_tracking_number", value: "T1" }],
    })
    expect(r.status).toBe(404)
    expect(db.tracking).not.toHaveBeenCalled()
  })
  it("matching body hint + URL id → updated; the response carries NO buyer e-mail", async () => {
    const r = await wooCommerceUpdateOrder(String(stableNumericId("ord_a")), {
      meta_data: [{ key: "_affisell_order_id", value: "ord_a" }, { key: "_tracking_number", value: "T1" }],
    })
    expect(r.status).toBe(200)
    expect(db.tracking).toHaveBeenCalledTimes(1)
    const text = JSON.stringify(await r.json())
    expect(text).not.toContain("buyer@example.com")
    expect(text).not.toContain("@")
  })
  it("two orders sharing the numeric id (hash collision) → refused, never a guess", async () => {
    db.orders = [order("ord_a"), { ...order("ord_c"), id: "ord_c" }]
    const { prisma } = await import("@/lib/prisma")
    vi.mocked(prisma.order.findMany).mockResolvedValueOnce([order("ord_a"), order("ord_a2")].map((o, i) => ({ ...o, id: i === 0 ? "ord_a" : "ord_a" })) as never)
    const r = await wooCommerceUpdateOrder(String(stableNumericId("ord_a")), { meta_data: [{ key: "_tracking_number", value: "T1" }] })
    expect(r.status).toBe(404)
    expect(db.tracking).not.toHaveBeenCalled()
  })
})
