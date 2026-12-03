import { beforeEach, describe, expect, it, vi } from "vitest"

const s = vi.hoisted(() => ({
  creates: [] as Array<{ params: Record<string, unknown>; opts: { idempotencyKey?: string } }>,
  handled: [] as string[],
  handlerFails: false,
  existing: [] as Array<{ id: string; amount: number; status: string; metadata: Record<string, string> }>,
  listFails: false,
}))

vi.mock("@/lib/prisma", () => ({
  prisma: {
    order: {
      findUnique: vi.fn(async () => ({
        id: "order_1",
        status: "paid",
        stripeChargeId: "ch_1",
        stripeSessionId: "cs_1",
        totalCents: 5000,
        subtotalCents: 5000,
        taxCents: 0,
        sellingPriceCents: 5000,
        paymentSettlementStatus: "PAID",
      })),
    },
  },
}))
vi.mock("@/lib/stripe", () => ({
  getStripeClient: () => ({
    refunds: {
      list: vi.fn(() => {
        if (s.listFails) throw Object.assign(new Error("Stripe unreachable"), { type: "StripeConnectionError" })
        return (async function* () {
          yield* s.existing
        })()
      }),
      create: vi.fn(async (params: Record<string, unknown>, opts: { idempotencyKey?: string }) => {
        s.creates.push({ params, opts })
        return { id: "re_1" }
      }),
    },
    charges: { retrieve: vi.fn(async (id: string) => ({ id, refunds: { data: [{ id: "re_1" }] } })) },
  }),
}))
vi.mock("@/lib/stripe-charge-refunded", () => ({
  handleStripeChargeRefunded: vi.fn(async (charge: { id: string }) => {
    if (s.handlerFails) throw Object.assign(new Error("db down"), { name: "PrismaClientInitializationError" })
    s.handled.push(charge.id)
    return { processedOrderIds: ["order_1"] }
  }),
}))

describe("Affisell's own refunds are recorded at once (incident 03/12: 37/37 waited for a webhook that never came)", () => {
  beforeEach(() => {
    s.creates = []
    s.handled = []
    s.handlerFails = false
    s.existing = []
    s.listFails = false
  })

  it("creates the refund with a stable idempotency key, then records it through the webhook's own handler", async () => {
    const { initiateMarketplaceOrderRefund, marketplaceRefundIdempotencyKey } = await import("@/lib/stripe-refund-marketplace-order")
    const r = await initiateMarketplaceOrderRefund("order_1", { metadata: { source: "ship_sla_auto_cancel" } })
    expect(r).toEqual({ ok: true, stripeRefundId: "re_1" })
    expect(s.creates[0].opts.idempotencyKey).toBe(marketplaceRefundIdempotencyKey("order_1", "ch_1", 5000, "ship_sla_auto_cancel"))
    expect(s.handled).toEqual(["ch_1"])
  })

  it("a retry of the same request sends the same idempotency key (Stripe returns the first refund, no second one)", async () => {
    const { initiateMarketplaceOrderRefund } = await import("@/lib/stripe-refund-marketplace-order")
    await initiateMarketplaceOrderRefund("order_1", { metadata: { source: "ship_sla_auto_cancel" } })
    await initiateMarketplaceOrderRefund("order_1", { metadata: { source: "ship_sla_auto_cancel" } })
    expect(s.creates[0].opts.idempotencyKey).toBe(s.creates[1].opts.idempotencyKey)
  })

  it("if recording fails, the refund still succeeds (webhook / reconciler catch up) and nothing throws", async () => {
    s.handlerFails = true
    const err = vi.spyOn(console, "error").mockImplementation(() => {})
    const { initiateMarketplaceOrderRefund } = await import("@/lib/stripe-refund-marketplace-order")
    await expect(initiateMarketplaceOrderRefund("order_1")).resolves.toEqual({ ok: true, stripeRefundId: "re_1" })
    expect(JSON.stringify(err.mock.calls)).toContain("record_deferred")
    err.mockRestore()
  })

  it("a refund already made at Stripe for this order (lost response, key expired after 24 h) is recorded, never repeated", async () => {
    s.existing = [{ id: "re_old", amount: 5000, status: "succeeded", metadata: { orderId: "order_1", source: "ship_sla_auto_cancel" } }]
    const { initiateMarketplaceOrderRefund } = await import("@/lib/stripe-refund-marketplace-order")
    const r = await initiateMarketplaceOrderRefund("order_1", { metadata: { source: "ship_sla_auto_cancel" } })
    expect(r).toEqual({ ok: true, stripeRefundId: "re_old", skipped: "already_refunded_at_stripe" })
    expect(s.creates).toHaveLength(0)
    expect(s.handled).toEqual(["ch_1"])
  })

  it("refunds of OTHER order lines on the same charge, failed or canceled refunds: do not count", async () => {
    s.existing = [
      { id: "re_other", amount: 5000, status: "succeeded", metadata: { orderId: "order_2" } },
      { id: "re_failed", amount: 5000, status: "failed", metadata: { orderId: "order_1" } },
      { id: "re_canceled", amount: 5000, status: "canceled", metadata: { orderId: "order_1" } },
    ]
    const { initiateMarketplaceOrderRefund } = await import("@/lib/stripe-refund-marketplace-order")
    expect((await initiateMarketplaceOrderRefund("order_1")).stripeRefundId).toBe("re_1")
    expect(s.creates).toHaveLength(1)
  })

  it("if Stripe cannot be read first, nothing is created (fail closed; the retry sweep tries again)", async () => {
    s.listFails = true
    const { initiateMarketplaceOrderRefund } = await import("@/lib/stripe-refund-marketplace-order")
    const r = await initiateMarketplaceOrderRefund("order_1")
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/^refund_precheck_failed/)
    expect(s.creates).toHaveLength(0)
  })

  it("a DIFFERENT partial refund of the same order is not blocked (admin refunds 10 € twice)", async () => {
    s.existing = [{ id: "re_first", amount: 1000, status: "succeeded", metadata: { orderId: "order_1", source: "admin_refund" } }]
    const { initiateMarketplaceOrderRefund } = await import("@/lib/stripe-refund-marketplace-order")
    // same source and amount → the same request: recorded, not repeated
    expect((await initiateMarketplaceOrderRefund("order_1", { amountCents: 1000, metadata: { source: "admin_refund" } })).skipped).toBe(
      "already_refunded_at_stripe",
    )
    expect(s.creates).toHaveLength(0)
    // another amount → a new partial refund goes through
    expect((await initiateMarketplaceOrderRefund("order_1", { amountCents: 1500, metadata: { source: "admin_refund" } })).stripeRefundId).toBe("re_1")
    expect(s.creates).toHaveLength(1)
  })

  it("an order already refunded in full at Stripe (any sources) is never refunded again", async () => {
    s.existing = [
      { id: "re_a", amount: 3000, status: "succeeded", metadata: { orderId: "order_1", source: "admin_refund" } },
      { id: "re_b", amount: 2000, status: "pending", metadata: { orderId: "order_1", source: "supplier_mark_refunded" } },
    ]
    const { initiateMarketplaceOrderRefund } = await import("@/lib/stripe-refund-marketplace-order")
    const r = await initiateMarketplaceOrderRefund("order_1", { metadata: { source: "ship_sla_auto_cancel" } })
    expect(r.skipped).toBe("already_refunded_at_stripe")
    expect(s.creates).toHaveLength(0)
  })
})
