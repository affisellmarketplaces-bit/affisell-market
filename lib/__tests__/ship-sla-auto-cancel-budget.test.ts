import { beforeEach, describe, expect, it, vi } from "vitest"

/**
 * R12 — the 10-per-run cap is GLOBAL: concurrent runs share it. The fake database below behaves like PostgreSQL for
 * what matters here: `pg_advisory_xact_lock` serialises transactions until they end, reads in between are real.
 */
const db = vi.hoisted(() => ({
  claimed: new Map<string, Date>(),
  lockQueue: Promise.resolve() as Promise<void>,
  lockCalls: 0,
}))

vi.mock("@/lib/admin/orders/cancel-supplier-job", () => ({ cancelSupplierFulfillmentJob: vi.fn(async () => ({ ok: true })) }))
vi.mock("@/lib/emails/notify-order-cancelled", () => ({ notifyOrderCancelled: vi.fn(async () => ({ sent: true })) }))
vi.mock("@/lib/marketplace-refund-pipeline", () => ({
  initiateMarketplaceRefundPipeline: vi.fn(async ({ orderId }: { orderId: string }) => ({ ok: true, stripeRefundId: `re_${orderId}` })),
}))

const h = vi.hoisted(() => {
function orderRow(id: string) {
  const deadline = new Date(Date.now() - 4 * 24 * 3600 * 1000)
  return {
    id,
    status: "paid",
    supplierId: "s",
    affiliateId: "a",
    autoCancelledAt: db.claimed.get(id) ?? null,
    cancelledEmailSentAt: null,
    shipDeadlineAt: deadline,
    paidAt: deadline,
    createdAt: deadline,
    trackingNumber: null,
    product: { name: "P" },
    supplierFulfillmentLinks: [],
    shipExtensions: [],
    fulfillmentMessages: [],
  }
}

const tick = () => new Promise((r) => setTimeout(r, 0))

const orderApi = {
  findUnique: vi.fn(async ({ where }: { where: { id: string } }) => orderRow(where.id)),
  count: vi.fn(async ({ where }: { where: { autoCancelledAt: { gte: Date } } }) => {
    await tick() // a real round-trip: lets a concurrent run interleave
    return [...db.claimed.values()].filter((d) => d >= where.autoCancelledAt.gte).length
  }),
  updateMany: vi.fn(async ({ where, data }: { where: { id: string }; data: { autoCancelledAt: Date } }) => {
    await tick()
    if (db.claimed.has(where.id)) return { count: 0 }
    db.claimed.set(where.id, data.autoCancelledAt)
    return { count: 1 }
  }),
  update: vi.fn(async () => ({})),
}

  return { orderApi }
})

vi.mock("@/lib/prisma", () => ({
  prisma: {
    order: h.orderApi,
    notification: { createMany: vi.fn(async () => ({})), updateMany: vi.fn(async () => ({})) },
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
      let release: () => void = () => {}
      let holdsLock = false
      const tx = {
        order: h.orderApi,
        $executeRaw: async () => {
          db.lockCalls++
          const prev = db.lockQueue
          db.lockQueue = new Promise<void>((r) => (release = r))
          holdsLock = true
          await prev
          return 1
        },
      }
      try {
        return await fn(tx)
      } finally {
        if (holdsLock) release()
      }
    }),
  },
}))

import { autoCancelMarketplaceOrderShipSlaBreach } from "@/lib/orders/auto-cancel-ship-sla-breach"

const budget = { max: 10, windowMs: 20 * 60 * 1000 }

describe("R12 — global auto-cancel budget under concurrent cron runs", () => {
  beforeEach(() => {
    db.claimed.clear()
    db.lockQueue = Promise.resolve()
    db.lockCalls = 0
  })

  it("two runs of 10 eligible orders each, in parallel: 10 cancelled in total, the rest refused with budget_exhausted", async () => {
    const runA = (async () => {
      const out = []
      for (let i = 0; i < 10; i++) out.push(await autoCancelMarketplaceOrderShipSlaBreach(`a${i}`, { budget }))
      return out
    })()
    const runB = (async () => {
      const out = []
      for (let i = 0; i < 10; i++) out.push(await autoCancelMarketplaceOrderShipSlaBreach(`b${i}`, { budget }))
      return out
    })()
    const all = [...(await runA), ...(await runB)]
    expect(all.filter((r) => r.ok)).toHaveLength(10)
    expect(all.filter((r) => r.skipped === "budget_exhausted")).toHaveLength(10)
    expect(db.claimed.size).toBe(10)
    expect(db.lockCalls).toBe(20)
  })

  it("the same order claimed by two runs at once is cancelled (and refunded) once", async () => {
    const { initiateMarketplaceRefundPipeline } = await import("@/lib/marketplace-refund-pipeline")
    vi.mocked(initiateMarketplaceRefundPipeline).mockClear()
    const [x, y] = await Promise.all([
      autoCancelMarketplaceOrderShipSlaBreach("same", { budget }),
      autoCancelMarketplaceOrderShipSlaBreach("same", { budget }),
    ])
    expect([x.ok, y.ok].filter(Boolean)).toHaveLength(1)
    expect(vi.mocked(initiateMarketplaceRefundPipeline)).toHaveBeenCalledTimes(1)
  })

  it("auto-cancels older than the budget window do not count", async () => {
    for (let i = 0; i < 10; i++) db.claimed.set(`old${i}`, new Date(Date.now() - 25 * 60 * 1000))
    expect((await autoCancelMarketplaceOrderShipSlaBreach("n1", { budget })).ok).toBe(true)
  })

  it("without a budget (manual / admin path) the claim is the plain atomic update, as before", async () => {
    expect((await autoCancelMarketplaceOrderShipSlaBreach("m1")).ok).toBe(true)
    expect(db.lockCalls).toBe(0)
  })
})
