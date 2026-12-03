import { beforeEach, describe, expect, it, vi } from "vitest"

const s = vi.hoisted(() => ({
  creates: [] as Array<{ params: Record<string, unknown>; opts: { idempotencyKey?: string } }>,
  handled: [] as string[],
  handlerFails: false,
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
})
