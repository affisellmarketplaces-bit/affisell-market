import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

const h = vi.hoisted(() => ({
  refundError: null as Error | null,
  refunds: [] as Array<{ pi: string; key: string }>,
  emails: 0,
  alerts: [] as string[],
  stock: "out_of_stock",
}))

vi.mock("@/lib/ghost/ensure-ghost-schema", () => ({ ensureGhostStockSchema: vi.fn(async () => {}) }))
vi.mock("@/lib/ghost/check-stock", () => ({ checkStock: vi.fn(async () => ({ status: h.stock })) }))
vi.mock("@/lib/stripe-marketplace-commission-split", () => ({ findOrderIdsForCheckoutSession: vi.fn(async () => ["ord_1"]) }))
vi.mock("@/lib/prisma", () => ({
  prisma: {
    order: {
      findMany: vi.fn(async () => [
        { id: "ord_1", productId: "p_1", customerEmail: "b@t.test", product: { id: "p_1", name: "Lampe" } },
      ]),
    },
  },
}))
vi.mock("@/lib/stripe", () => ({
  getStripeClient: () => ({
    refunds: {
      create: vi.fn(async (args: { payment_intent: string }, opts: { idempotencyKey: string }) => {
        if (h.refundError) throw h.refundError
        h.refunds.push({ pi: args.payment_intent, key: opts.idempotencyKey })
        return { id: "re_1" }
      }),
    },
  }),
}))
vi.mock("@/lib/emails/resend-delivery", () => ({
  readResendDeliveryConfig: () => ({}),
  sendResendEmail: vi.fn(async () => {
    h.emails += 1
  }),
}))
vi.mock("@/lib/ops-webhook", () => ({
  opsWebhookAlert: vi.fn(async (m: string) => {
    h.alerts.push(m)
  }),
}))

import { ghostReverifyBeforeFulfill, GhostRefundFailedError } from "@/lib/ghost/post-pay-reverify"

const session = (pi: string | null = "pi_1") => ({ id: "cs_1", payment_intent: pi, metadata: {} }) as never

describe("Ghost OOS after payment — the buyer is told 'refunded' only when Stripe accepted the refund", () => {
  beforeEach(() => {
    h.refundError = null
    h.refunds = []
    h.emails = 0
    h.alerts = []
    h.stock = "out_of_stock"
  })

  it("refund accepted → refunded: true, one refund with a stable key, one email", async () => {
    await expect(ghostReverifyBeforeFulfill(session())).resolves.toEqual({ refunded: true })
    expect(h.refunds).toEqual([{ pi: "pi_1", key: "ghost-oos-refund:cs_1:p_1" }])
    expect(h.emails).toBe(1)
  })

  it("refund FAILS → throws (webhook retried), NO 'refunded' email, ops alerted", async () => {
    h.refundError = new Error("api_connection_error")
    await expect(ghostReverifyBeforeFulfill(session())).rejects.toBeInstanceOf(GhostRefundFailedError)
    expect(h.emails).toBe(0)
    expect(h.alerts.some((a) => a.includes("FAILED"))).toBe(true)
  })

  it("the retry after a failure uses the SAME idempotency key (never two refunds)", async () => {
    h.refundError = new Error("timeout")
    await expect(ghostReverifyBeforeFulfill(session())).rejects.toThrow()
    h.refundError = null
    await ghostReverifyBeforeFulfill(session())
    expect(h.refunds.map((r) => r.key)).toEqual(["ghost-oos-refund:cs_1:p_1"])
  })

  it("no payment_intent to refund → throws instead of claiming a refund", async () => {
    await expect(ghostReverifyBeforeFulfill(session(null))).rejects.toBeInstanceOf(GhostRefundFailedError)
    expect(h.emails).toBe(0)
  })

  it("in stock → nothing refunded, fulfilment goes on", async () => {
    h.stock = "in_stock"
    await expect(ghostReverifyBeforeFulfill(session())).resolves.toEqual({ refunded: false })
    expect(h.refunds).toEqual([])
  })
})
