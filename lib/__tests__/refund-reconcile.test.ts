import { beforeEach, describe, expect, it, vi } from "vitest"

import { isLiveRefund, planRefundReconciliation, refundReconcileMode } from "@/lib/finance/refund-reconcile"

const ours = new Map([
  ["ch_a", "order_a"],
  ["ch_b", "order_b"],
])

describe("planRefundReconciliation (pure)", () => {
  it("replays a refund Stripe has but OrderStripeRefund never recorded (lost charge.refunded)", () => {
    const d = planRefundReconciliation([{ id: "re_1", charge: "ch_a", status: "succeeded", amount: 500 }], ours, new Set())
    expect(d).toEqual([{ action: "replay", chargeId: "ch_a", orderId: "order_a", refundIds: ["re_1"], amount: 500 }])
  })

  it("groups several missed refunds of one charge into ONE replay (the handler processes a whole charge)", () => {
    const d = planRefundReconciliation(
      [
        { id: "re_2", charge: "ch_a", status: "succeeded", amount: 300 },
        { id: "re_1", charge: "ch_a", status: "pending", amount: 200 },
      ],
      ours,
      new Set(),
    )
    expect(d).toEqual([{ action: "replay", chargeId: "ch_a", orderId: "order_a", refundIds: ["re_1", "re_2"], amount: 500 }])
  })

  it("leaves a recorded refund alone, and replays only the missing one on the same charge", () => {
    const d = planRefundReconciliation(
      [
        { id: "re_1", charge: "ch_a", status: "succeeded", amount: 300 },
        { id: "re_2", charge: "ch_a", status: "succeeded", amount: 200 },
      ],
      ours,
      new Set(["re_1"]),
    )
    expect(d.filter((x) => x.action === "replay")).toEqual([
      { action: "replay", chargeId: "ch_a", orderId: "order_a", refundIds: ["re_2"], amount: 200 },
    ])
    expect(d).toContainEqual({ action: "skip", refundId: "re_1", reason: "already_recorded" })
  })

  it("ignores refunds on charges that are not marketplace orders, and failed / canceled refunds", () => {
    const d = planRefundReconciliation(
      [
        { id: "re_x", charge: "ch_subscription", status: "succeeded", amount: 999 },
        { id: "re_f", charge: "ch_b", status: "failed", amount: 100 },
        { id: "re_c", charge: "ch_b", status: "canceled", amount: 100 },
        { id: "re_n", charge: null, status: "succeeded", amount: 100 },
      ],
      ours,
      new Set(),
    )
    expect(d.filter((x) => x.action === "replay")).toEqual([])
    expect(d).toContainEqual({ action: "skip", refundId: "re_x", reason: "not_our_charge" })
    expect(d).toContainEqual({ action: "skip", refundId: "re_f", reason: "not_live" })
    expect(d).toContainEqual({ action: "skip", refundId: "re_c", reason: "not_live" })
    expect(d).toContainEqual({ action: "skip", refundId: "re_n", reason: "not_our_charge" })
  })

  it("a second run after the replay finds nothing to do (idempotent plan)", () => {
    const refunds = [{ id: "re_1", charge: "ch_a", status: "succeeded", amount: 500 }]
    expect(planRefundReconciliation(refunds, ours, new Set(["re_1"])).filter((x) => x.action === "replay")).toEqual([])
  })

  it("live = succeeded or pending (or unknown); mode switch is exactly off | apply, anything else = report", () => {
    expect([isLiveRefund("succeeded"), isLiveRefund("pending"), isLiveRefund(null)]).toEqual([true, true, true])
    expect([isLiveRefund("failed"), isLiveRefund("canceled"), isLiveRefund("requires_action")]).toEqual([false, false, false])
    expect(refundReconcileMode("apply")).toBe("apply")
    expect(refundReconcileMode("off")).toBe("off")
    for (const raw of [undefined, "", "APPLY", "apply ", "yes", "report"]) expect(refundReconcileMode(raw)).toBe("report")
  })
})

// ---- service (Stripe + database faked at their module boundary) ----

const db = vi.hoisted(() => ({
  orders: [] as Array<{ id: string; stripeChargeId: string | null }>,
  recorded: new Set<string>(),
}))

vi.mock("@/lib/prisma", () => ({
  prisma: {
    order: {
      findMany: vi.fn(async ({ where }: { where: { stripeChargeId: { in: string[] } } }) =>
        db.orders.filter((o) => o.stripeChargeId && where.stripeChargeId.in.includes(o.stripeChargeId)),
      ),
    },
    orderStripeRefund: {
      findMany: vi.fn(async ({ where }: { where: { stripeRefundId: { in: string[] } } }) =>
        where.stripeRefundId.in.filter((id) => db.recorded.has(id)).map((stripeRefundId) => ({ stripeRefundId })),
      ),
    },
  },
}))
vi.mock("@/lib/stripe", () => ({ getStripeClient: () => { throw new Error("tests inject a fake Stripe") } }))

function fakeStripe(refunds: Array<{ id: string; charge: string; status: string; amount: number }>, failOn?: string) {
  return {
    refunds: {
      list: vi.fn(() =>
        (async function* () {
          for (const r of refunds) yield r
        })(),
      ),
    },
    charges: {
      retrieve: vi.fn(async (id: string) => {
        if (id === failOn) throw Object.assign(new Error("boom"), { name: "StripeConnectionError" })
        return { id, refunds: { data: refunds.filter((r) => r.charge === id) } }
      }),
    },
  }
}

describe("reconcileStripeRefunds (service)", () => {
  beforeEach(() => {
    db.orders = [
      { id: "order_a", stripeChargeId: "ch_a" },
      { id: "order_b", stripeChargeId: "ch_b" },
    ]
    db.recorded = new Set()
  })

  const missed = [
    { id: "re_1", charge: "ch_a", status: "succeeded", amount: 500 },
    { id: "re_2", charge: "ch_b", status: "succeeded", amount: 700 },
    { id: "re_3", charge: "ch_other", status: "succeeded", amount: 100 },
  ]

  it("report (default) plans but writes nothing (the handler is never called)", async () => {
    const { reconcileStripeRefunds } = await import("@/lib/finance/refund-reconcile.server")
    const replay = vi.fn()
    const stripe = fakeStripe(missed)
    const r = await reconcileStripeRefunds({ mode: "report" }, { stripe: stripe as never, replay })
    expect(r.toReplay).toBe(2)
    expect(replay).not.toHaveBeenCalled()
    expect(stripe.charges.retrieve).not.toHaveBeenCalled()
  })

  it("apply replays each planned charge once through the webhook handler; the re-check finds 0 left", async () => {
    const { reconcileStripeRefunds } = await import("@/lib/finance/refund-reconcile.server")
    const replay = vi.fn(async (charge: { id: string }) => {
      for (const r of missed.filter((m) => m.charge === charge.id)) db.recorded.add(r.id) // what the handler persists
      return { processedOrderIds: db.orders.filter((o) => o.stripeChargeId === charge.id).map((o) => o.id) }
    })
    const r = await reconcileStripeRefunds({ mode: "apply" }, { stripe: fakeStripe(missed) as never, replay: replay as never })
    expect(replay).toHaveBeenCalledTimes(2)
    expect(r.replayed.map((x) => [x.chargeId, x.status])).toEqual([
      ["ch_a", "applied"],
      ["ch_b", "applied"],
    ])
    expect(r.remainingUnrecorded).toBe(0)

    // second run: nothing to do, the handler is not called again
    const again = await reconcileStripeRefunds({ mode: "apply" }, { stripe: fakeStripe(missed) as never, replay: replay as never })
    expect(again.toReplay).toBe(0)
    expect(replay).toHaveBeenCalledTimes(2)
  })

  it("one failing charge never stops the others, and is reported as still unrecorded", async () => {
    const { reconcileStripeRefunds } = await import("@/lib/finance/refund-reconcile.server")
    const replay = vi.fn(async (charge: { id: string }) => {
      for (const r of missed.filter((m) => m.charge === charge.id)) db.recorded.add(r.id)
      return { processedOrderIds: [] }
    })
    const r = await reconcileStripeRefunds({ mode: "apply" }, { stripe: fakeStripe(missed, "ch_a") as never, replay: replay as never })
    expect(r.replayed).toContainEqual({ chargeId: "ch_a", orderIds: ["order_a"], status: "failed", error: "StripeConnectionError" })
    expect(r.replayed).toContainEqual(expect.objectContaining({ chargeId: "ch_b", status: "applied" }))
    expect(r.remainingUnrecorded).toBe(1)
  })

  it("off does not even call Stripe", async () => {
    const { reconcileStripeRefunds } = await import("@/lib/finance/refund-reconcile.server")
    const stripe = fakeStripe(missed)
    const r = await reconcileStripeRefunds({ mode: "off" }, { stripe: stripe as never })
    expect(r.refundsSeen).toBe(0)
    expect(stripe.refunds.list).not.toHaveBeenCalled()
  })

  it("an error while listing Stripe refunds throws (a partial list is never judged)", async () => {
    const { reconcileStripeRefunds } = await import("@/lib/finance/refund-reconcile.server")
    const stripe = {
      refunds: {
        list: () =>
          (async function* () {
            yield missed[0]
            throw new Error("page 2 failed")
          })(),
      },
      charges: { retrieve: vi.fn() },
    }
    await expect(reconcileStripeRefunds({ mode: "apply" }, { stripe: stripe as never, replay: vi.fn() })).rejects.toThrow("page 2 failed")
  })
})
