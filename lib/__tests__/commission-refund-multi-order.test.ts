import { beforeEach, describe, expect, it, vi } from "vitest"

type Row = {
  id: string
  totalCents: number
  subtotalCents: number
  sellingPriceCents: number
  taxCents: number
  platformCommissionCents: number
  paymentSettlementStatus: string
}
const { orders, recordedRefunds, orderUpdates, reverse, clawbackFull, clawbackPartial, superseded } = vi.hoisted(() => ({
  superseded: [] as Array<{ orderId: string; role: string; errorCode: string }>,
  orders: {} as Record<string, Row>,
  recordedRefunds: [] as Array<{ orderId: string; stripeRefundId: string; amountCents: number }>,
  orderUpdates: [] as Array<{ id: string; data: Record<string, unknown> }>,
  reverse: vi.fn(async () => ({})),
  clawbackFull: vi.fn(async () => ({ executed: true })),
  clawbackPartial: vi.fn(async () => ({})),
}))

vi.mock("@/lib/emails/notify-order-cancelled", () => ({ notifyOrderCancelled: vi.fn(async () => {}) }))
vi.mock("@/lib/sponsor/charge-sponsor-on-sale", () => ({ reverseSponsorSuccessFeesForOrder: vi.fn(async () => {}) }))
vi.mock("@/lib/stripe-transfer-reversal", () => ({ reverseConnectTransfersForRefund: reverse }))
vi.mock("@/lib/order-payout", () => ({
  clawbackOrderPayoutsOnPartialRefund: clawbackPartial,
  clawbackOrderPayoutsOnRefund: clawbackFull,
}))
vi.mock("@/lib/payout-reversal-safety", () => ({
  alertClawbackBlocked: vi.fn(),
  evaluateClawbackSafety: async () => ({ allowed: true }),
  markRefundPendingClawback: vi.fn(async () => {}),
}))
vi.mock("@/lib/stripe", () => ({ getStripeClient: () => ({}) }))
vi.mock("@/lib/prisma", () => {
  const prisma = {
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma),
    transferAttempt: {
      updateMany: async (args: { where: { orderId: string; role: string; status: string }; data: { errorCode: string } }) => {
        superseded.push({ orderId: args.where.orderId, role: args.where.role, errorCode: args.data.errorCode })
        return { count: 1 }
      },
    },
    order: {
      findMany: async () => Object.values(orders).map((o) => ({ id: o.id })),
      findUnique: async ({ where }: { where: { id: string } }) => orders[where.id] ?? null,
      update: async (args: { where: { id: string }; data: Record<string, unknown> }) => {
        orderUpdates.push({ id: args.where.id, data: args.data })
        return {}
      },
    },
    orderStripeRefund: {
      findUnique: async ({ where }: { where: { stripeRefundId: string } }) =>
        recordedRefunds.find((r) => r.stripeRefundId === where.stripeRefundId) ?? null,
      create: async ({ data }: { data: { orderId: string; stripeRefundId: string; amountCents: number } }) => {
        recordedRefunds.push(data)
        return data
      },
    },
  }
  return { prisma }
})

import { handleStripeChargeRefundedWithCommission } from "@/lib/stripe-commission-refund"

const row = (id: string, total: number): Row => ({
  id,
  totalCents: total,
  subtotalCents: total,
  sellingPriceCents: total,
  taxCents: 0,
  platformCommissionCents: 0,
  paymentSettlementStatus: "PAID",
})

function charge(refunds: Array<{ id: string; amount: number; orderId?: string }>, refunded: number) {
  return {
    id: "ch_1",
    amount: 4000,
    amount_refunded: refunded,
    refunds: {
      data: refunds.map((r) => ({ id: r.id, amount: r.amount, reason: null, metadata: r.orderId ? { orderId: r.orderId } : {} })),
    },
  } as never
}

describe("refund of a multi-order charge (A 30 €, B 10 €)", () => {
  beforeEach(() => {
    for (const k of Object.keys(orders)) delete orders[k]
    orders.A = row("A", 3000)
    orders.B = row("B", 1000)
    recordedRefunds.length = 0
    orderUpdates.length = 0
    reverse.mockClear()
    clawbackFull.mockClear()
    clawbackPartial.mockClear()
    superseded.length = 0
  })

  it("applies a refund only to the order it names", async () => {
    await handleStripeChargeRefundedWithCommission(charge([{ id: "re_A", amount: 3000, orderId: "A" }], 3000))
    expect(recordedRefunds).toEqual([expect.objectContaining({ orderId: "A", stripeRefundId: "re_A" })])
    expect(reverse).toHaveBeenCalledTimes(1)
    // B keeps its money: not refunded, no clawback for it.
    expect(orderUpdates.some((u) => u.id === "B")).toBe(false)
    expect(clawbackFull).toHaveBeenCalledTimes(1)
  })

  it("never guesses when a multi-order refund names no order", async () => {
    await handleStripeChargeRefundedWithCommission(charge([{ id: "re_X", amount: 3000 }], 3000))
    expect(recordedRefunds).toEqual([])
    expect(reverse).not.toHaveBeenCalled()
    expect(clawbackFull).not.toHaveBeenCalled()
    expect(orderUpdates).toEqual([])
  })

  it("refunds the VAT too: a full refund of a VAT order is recognised at the charged total", async () => {
    orders.A = { ...row("A", 3000), totalCents: 3000, subtotalCents: 3000, taxCents: 600 } // corrupted total: HT only
    delete orders.B
    await handleStripeChargeRefundedWithCommission(charge([{ id: "re_A", amount: 3600 }], 3600))
    expect(clawbackFull).toHaveBeenCalledTimes(1)
    expect(orderUpdates.find((u) => u.id === "A")?.data.status).toBe("refunded")
  })

  it("does not treat an HT-only refund as full when VAT was charged", async () => {
    orders.A = { ...row("A", 3000), totalCents: 3000, subtotalCents: 3000, taxCents: 600 }
    delete orders.B
    await handleStripeChargeRefundedWithCommission(charge([{ id: "re_A", amount: 3000 }], 3000))
    expect(clawbackFull).not.toHaveBeenCalled()
    expect(orderUpdates.find((u) => u.id === "A")?.data.paymentSettlementStatus).toBe("PARTIALLY_REFUNDED")
  })

  it("a FULL refund cancels the transfers that have not left yet, for both roles", async () => {
    await handleStripeChargeRefundedWithCommission(charge([{ id: "re_A", amount: 3000, orderId: "A" }], 3000))
    expect(superseded).toEqual([
      { orderId: "A", role: "SUPPLIER", errorCode: "ORDER_REFUNDED" },
      { orderId: "A", role: "AFFILIATE", errorCode: "ORDER_REFUNDED" },
    ])
  })

  it("a PARTIAL refund leaves them pending (the release pays only what is still owed)", async () => {
    orders.A = { ...row("A", 3000), totalCents: 3000, subtotalCents: 3000, taxCents: 600 }
    delete orders.B
    await handleStripeChargeRefundedWithCommission(charge([{ id: "re_A", amount: 3000 }], 3000))
    expect(superseded).toEqual([])
  })
})

describe("a refund that already failed / was canceled at Stripe is never recorded nor clawed back", () => {
  const chargeWith = (refunds: Array<{ id: string; amount: number; status: string }>, refunded: number) =>
    ({
      id: "ch_1",
      amount: 3000,
      amount_refunded: refunded,
      refunds: { data: refunds.map((r) => ({ ...r, reason: null, metadata: {} })) },
    }) as never

  beforeEach(() => {
    for (const k of Object.keys(orders)) delete orders[k]
    orders.A = row("A", 3000)
    recordedRefunds.length = 0
    orderUpdates.length = 0
    reverse.mockClear()
    clawbackFull.mockClear()
    clawbackPartial.mockClear()
    vi.spyOn(console, "log").mockImplementation(() => {})
  })

  for (const status of ["failed", "canceled"]) {
    it(`${status}: nothing recorded, no transfer reversed, no clawback`, async () => {
      await handleStripeChargeRefundedWithCommission(chargeWith([{ id: "re_dead", amount: 3000, status }], 0))
      expect(recordedRefunds).toEqual([])
      expect(reverse).not.toHaveBeenCalled()
      expect(clawbackFull).not.toHaveBeenCalled()
      expect(clawbackPartial).not.toHaveBeenCalled()
    })
  }

  it("a live refund next to a failed one: only the live one counts", async () => {
    await handleStripeChargeRefundedWithCommission(
      chargeWith(
        [
          { id: "re_dead", amount: 3000, status: "failed" },
          { id: "re_ok", amount: 1000, status: "succeeded" },
        ],
        1000,
      ),
    )
    expect(recordedRefunds.map((r) => r.stripeRefundId)).toEqual(["re_ok"])
    expect(reverse).toHaveBeenCalledTimes(1)
    expect(reverse).toHaveBeenCalledWith(expect.objectContaining({ stripeRefundId: "re_ok", isFullRefund: false }))
  })

  it("pending and requires_action ARE recorded (money is, or may be, going back)", async () => {
    await handleStripeChargeRefundedWithCommission(
      chargeWith(
        [
          { id: "re_p", amount: 500, status: "pending" },
          { id: "re_ra", amount: 500, status: "requires_action" },
        ],
        1000,
      ),
    )
    expect(recordedRefunds.map((r) => r.stripeRefundId)).toEqual(["re_p", "re_ra"])
  })
})


describe("single-order charge: several refunds processed in ONE delivery (webhook lag)", () => {
  beforeEach(() => {
    for (const k of Object.keys(orders)) delete orders[k]
    orders.A = row("A", 10_000)
    recordedRefunds.length = 0
    orderUpdates.length = 0
    reverse.mockClear()
    clawbackFull.mockClear()
    clawbackPartial.mockClear()
  })

  const single = (refunds: Array<{ id: string; amount: number; created: number }>, refunded: number) =>
    ({
      id: "ch_1",
      amount: 10_000,
      amount_refunded: refunded,
      // Stripe lists a charge's refunds NEWEST first.
      refunds: { data: refunds.map((r) => ({ ...r, reason: null, status: "succeeded", metadata: {} })) },
    }) as never

  const calls = () =>
    (reverse.mock.calls as unknown as Array<[{ stripeRefundId: string; isFullRefund: boolean }]>).map(([a]) => [
      a.stripeRefundId,
      a.isFullRefund,
    ])

  it("an EARLIER partial refund is not treated as 'full' because a later one completed the charge", async () => {
    await handleStripeChargeRefundedWithCommission(
      single(
        [
          { id: "re_2", amount: 7000, created: 200 },
          { id: "re_1", amount: 3000, created: 100 },
        ],
        10_000,
      ),
    )
    // Chronological: re_1 takes its 30 % share, re_2 completes the refund and takes what is left.
    expect(calls()).toEqual([
      ["re_1", false],
      ["re_2", true],
    ])
    expect(clawbackPartial).toHaveBeenCalledTimes(1)
  })

  it("a refund already recorded counts BEFORE the new one, whatever the listing order", async () => {
    recordedRefunds.push({ orderId: "A", stripeRefundId: "re_0", amountCents: 2000 })
    await handleStripeChargeRefundedWithCommission(
      single(
        [
          { id: "re_1", amount: 3000, created: 200 },
          { id: "re_0", amount: 2000, created: 100 },
        ],
        5000,
      ),
    )
    expect(calls()).toEqual([["re_1", false]])
  })

  it("the charge total still completes the NEWEST refund when older ones are beyond the listed page", async () => {
    // Stripe returned only the newest refund (7 000); the charge says 10 000 were refunded in all.
    await handleStripeChargeRefundedWithCommission(single([{ id: "re_9", amount: 7000, created: 900 }], 10_000))
    expect(calls()).toEqual([["re_9", true]])
  })
})
