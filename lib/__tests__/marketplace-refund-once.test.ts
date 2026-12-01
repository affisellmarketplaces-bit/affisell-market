import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

type R = { id: string; amount: number; status: string; metadata: Record<string, string> }
const h = vi.hoisted(() => ({
  refunds: [] as R[],
  created: [] as Array<{ amount: number; key: string }>,
  keys: new Map<string, { amount: number; source: string }>(),
  listFails: false,
  settlement: "PAID" as string,
}))

vi.mock("@/lib/prisma", () => ({
  prisma: {
    order: {
      findUnique: vi.fn(async () => ({
        id: "ord_A",
        status: "paid",
        stripeChargeId: "ch_shared",
        stripeSessionId: "cs_1:line:0",
        totalCents: 3000,
        subtotalCents: 3000,
        taxCents: 0,
        sellingPriceCents: 3000,
        paymentSettlementStatus: h.settlement,
      })),
    },
  },
}))

vi.mock("@/lib/stripe", () => ({
  getStripeClient: () => ({
    refunds: {
      list: () => {
        if (h.listFails) throw new Error("stripe down")
        const rows = [...h.refunds]
        return (async function* () {
          for (const r of rows) yield r
        })()
      },
      // Faithful model of Stripe idempotency: same key + same params → the SAME refund; same key + other params → error.
      create: vi.fn(async (p: { amount: number; metadata: Record<string, string> }, o: { idempotencyKey: string }) => {
        const seen = h.keys.get(o.idempotencyKey)
        if (seen) {
          if (seen.amount !== p.amount || seen.source !== p.metadata.source) throw new Error("idempotency_error")
          return { id: `re_${o.idempotencyKey}` }
        }
        h.keys.set(o.idempotencyKey, { amount: p.amount, source: p.metadata.source })
        h.created.push({ amount: p.amount, key: o.idempotencyKey })
        h.refunds.push({ id: `re_${o.idempotencyKey}`, amount: p.amount, status: "pending", metadata: p.metadata })
        return { id: `re_${o.idempotencyKey}` }
      }),
    },
  }),
}))

import { initiateMarketplaceOrderRefund } from "@/lib/stripe-refund-marketplace-order"

describe("marketplace order refund — once, even when called twice before the webhook", () => {
  beforeEach(() => {
    h.refunds = [
      // Another order of the same cart, on the same charge: never counted for ord_A.
      { id: "re_other", amount: 5000, status: "succeeded", metadata: { orderId: "ord_B" } },
    ]
    h.created = []
    h.keys = new Map()
    h.listFails = false
    h.settlement = "PAID"
  })

  it("a full refund, then the same call again (webhook not arrived yet) → ONE refund", async () => {
    const a = await initiateMarketplaceOrderRefund("ord_A", { metadata: { source: "supplier_mark_refunded" } })
    const b = await initiateMarketplaceOrderRefund("ord_A", { metadata: { source: "supplier_mark_refunded" } })
    expect(a.ok).toBe(true)
    expect(b).toEqual({ ok: false, skipped: "already_refunded" })
    expect(h.created).toEqual([{ amount: 3000, key: "mkt_refund:ord_A:3000" }])
  })

  it("two CONCURRENT callers (both list before either creates) → Stripe creates one refund", async () => {
    const [a, b] = await Promise.all([
      initiateMarketplaceOrderRefund("ord_A", { metadata: { source: "ship_sla_auto_cancel" } }),
      initiateMarketplaceOrderRefund("ord_A", { metadata: { source: "ship_sla_auto_cancel" } }),
    ])
    expect(a.ok && b.ok).toBe(true)
    expect(h.created).toHaveLength(1)
  })

  it("concurrent callers from DIFFERENT sources: the second is refused by Stripe, never paid twice", async () => {
    const [a, b] = await Promise.all([
      initiateMarketplaceOrderRefund("ord_A", { metadata: { source: "ship_sla_auto_cancel" } }),
      initiateMarketplaceOrderRefund("ord_A", { metadata: { source: "supplier_mark_refunded" } }),
    ])
    expect([a.ok, b.ok].sort()).toEqual([false, true])
    expect(h.created).toHaveLength(1)
  })

  it("two legitimate partial refunds of the same amount both go through, and the total is capped", async () => {
    await initiateMarketplaceOrderRefund("ord_A", { amountCents: 1000 })
    await initiateMarketplaceOrderRefund("ord_A", { amountCents: 1000 })
    const third = await initiateMarketplaceOrderRefund("ord_A", { amountCents: 2000 })
    expect(h.created.map((c) => c.amount)).toEqual([1000, 1000, 1000])
    expect(third.ok).toBe(true)
    expect(await initiateMarketplaceOrderRefund("ord_A")).toEqual({ ok: false, skipped: "already_refunded" })
  })

  it("a FAILED earlier refund does not count: the order can still be refunded", async () => {
    h.refunds.push({ id: "re_failed", amount: 3000, status: "failed", metadata: { orderId: "ord_A" } })
    const r = await initiateMarketplaceOrderRefund("ord_A")
    expect(r.ok).toBe(true)
    expect(h.created[0]!.amount).toBe(3000)
  })

  it("the other orders' refunds on the shared charge are never counted against this order", async () => {
    await initiateMarketplaceOrderRefund("ord_A")
    expect(h.created).toEqual([{ amount: 3000, key: "mkt_refund:ord_A:3000" }])
  })

  it("if Stripe cannot list the refunds, nothing is created (no blind refund)", async () => {
    h.listFails = true
    expect(await initiateMarketplaceOrderRefund("ord_A")).toEqual({ ok: false, error: "refund_list_failed" })
    expect(h.created).toEqual([])
  })
})
