import { describe, expect, it } from "vitest"

import type { PurchaseDependency } from "@/lib/checkout/deliverability"
import { computeCheckoutImpact } from "@/lib/supplier-purchase/checkout-impact"

const deps: Record<string, PurchaseDependency[] | null> = {
  native: [],
  ae: [{ channel: "aliexpress", via: "auto_buy" }],
  cjPaid: [
    { channel: "cj", via: "engine" },
    { channel: "supplier_payment", via: "engine_payment" },
  ],
  blind: [{ channel: "partner_rest", via: "blind_dropship" }],
  broken: null,
}
const sales = new Map([
  ["ae", { orders: 4, cents: 12_000 }],
  ["cjPaid", { orders: 2, cents: 9_000 }],
  ["blind", { orders: 1, cents: 500 }],
  ["broken", { orders: 1, cents: 100 }],
])
const run = (env: Record<string, string | undefined>) =>
  computeCheckoutImpact({
    productIds: Object.keys(deps),
    env,
    loadDependencies: async (id) => deps[id] ?? null,
    salesOf: async (ids) => new Map(ids.flatMap((id) => (sales.has(id) ? [[id, sales.get(id)!] as const] : []))),
  })

describe("exact checkout impact — the gate's own decision, not a SQL estimate", () => {
  it("default production env (every channel closed): natives stay payable, everything else is counted with its sales", async () => {
    const r = await run({})
    expect(r).toMatchObject({ scanned: 5, deliverable: 1, refused: 4, unknown: ["broken"] })
    expect(r.refusedSales).toEqual({ orders: 8, cents: 21_600 })
    // opening ONE channel unblocks only products whose single closed channel it is
    expect(r.byChannel.aliexpress).toEqual({ products: 1, sales: { orders: 4, cents: 12_000 } })
    expect(r.byChannel.partner_rest.products).toBe(1)
    expect(r.byChannel.cj.products).toBe(0) // cjPaid needs cj AND supplier_payment
    expect(r.top[0]).toMatchObject({ productId: "ae" })
  })

  it("the same env the gate reads: opening aliexpress with a quota makes those products payable", async () => {
    const r = await run({
      SUPPLIER_PURCHASES_ENABLED: "true",
      SUPPLIER_PURCHASE_CHANNELS: "aliexpress",
      SUPPLIER_PURCHASE_DAILY_LIMITS: "aliexpress=unlimited",
    })
    expect(r.deliverable).toBe(2)
    expect(r.top.map((t) => t.productId)).not.toContain("ae")
  })
})
