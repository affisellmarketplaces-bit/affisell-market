import { beforeEach, describe, expect, it, vi } from "vitest"

/**
 * Refund AFTER a transfer that an earlier refund had already REDUCED (Vercel Agent finding on #16,
 * lib/transfers/process-transfers.ts:600). The real reversal engine and the real safety check run against a stateful
 * fake of the database and a fake Stripe that, like Stripe, refuses a reversal larger than what is left on the transfer.
 *
 * Order 100.00, supplier share scheduled 50.00. A 30.00 refund landed before the release, so process-transfers paid
 * 50.00 − 15.00 = 35.00 (ledger PAYOUT 35.00) while the TransferAttempt keeps the scheduled 50.00.
 */
const ORDER = "ord_reduced"
const TR = "tr_sup"

type ReversalRow = {
  orderId: string
  stripeRefundId: string
  stripeTransferId: string
  status: "SUCCESS" | "PARTIAL" | "FAILED"
  amountCents: number
  idempotencyKey: string
}

const db = vi.hoisted(() => ({
  attempt: { id: "ta_sup", role: "SUPPLIER", status: "SUCCESS", stripeTransferId: "tr_sup", amountCents: 5000, reversedAmountCents: 0 },
  ledger: [] as Array<{ entryType: string; stripeTransferId: string | null; amountCents: number; payoutRail: string | null }>,
  reversals: [] as Array<{
    orderId: string
    stripeRefundId: string
    stripeTransferId: string
    status: "SUCCESS" | "PARTIAL" | "FAILED"
    amountCents: number
    idempotencyKey: string
  }>,
  stripe: { amount: 3500, reversed: 0, calls: [] as number[] },
}))

vi.mock("@/lib/stripe", () => ({
  getStripeClient: () => ({
    transfers: {
      createReversal: vi.fn(async (_id: string, { amount }: { amount: number }) => {
        db.stripe.calls.push(amount)
        if (amount > db.stripe.amount - db.stripe.reversed) {
          throw new Error(`Amount ${amount} exceeds the unreversed amount of the transfer`)
        }
        db.stripe.reversed += amount
        return { id: `trr_${db.stripe.calls.length}` }
      }),
    },
  }),
}))

vi.mock("@/lib/prisma", () => ({
  prisma: {
    order: {
      findUnique: vi.fn(async () => ({
        id: ORDER,
        supplierPayoutCents: 5000,
        affiliatePayoutCents: 0,
        payoutTransferIds: null,
        transferAttempts: [{ ...db.attempt }],
        merchantPayoutLedger: db.ledger.filter((r) => r.entryType === "PAYOUT"),
      })),
    },
    transferReversal: {
      groupBy: vi.fn(async () => {
        const sums = new Map<string, number>()
        for (const r of db.reversals) {
          if (r.status !== "SUCCESS" && r.status !== "PARTIAL") continue
          sums.set(r.stripeTransferId, (sums.get(r.stripeTransferId) ?? 0) + r.amountCents)
        }
        return [...sums].map(([stripeTransferId, sum]) => ({ stripeTransferId, _sum: { amountCents: sum } }))
      }),
      create: vi.fn(async ({ data }: { data: ReversalRow }) => {
        if (db.reversals.some((r) => r.idempotencyKey === data.idempotencyKey)) throw Object.assign(new Error("dup"), { code: "P2002" })
        db.reversals.push({ ...data })
        return { status: data.status }
      }),
      findUnique: vi.fn(async ({ where }: { where: { idempotencyKey: string } }) =>
        db.reversals.find((r) => r.idempotencyKey === where.idempotencyKey) ?? null,
      ),
      update: vi.fn(async ({ where, data }: { where: { idempotencyKey: string }; data: Partial<ReversalRow> }) => {
        const row = db.reversals.find((r) => r.idempotencyKey === where.idempotencyKey)!
        Object.assign(row, data)
        return { status: row.status }
      }),
      findMany: vi.fn(async ({ where }: { where: { orderId: string; stripeRefundId?: string } }) =>
        db.reversals.filter((r) => r.orderId === where.orderId && (!where.stripeRefundId || r.stripeRefundId === where.stripeRefundId)),
      ),
    },
    transferAttempt: {
      findUnique: vi.fn(async () => ({ amountCents: db.attempt.amountCents, reversedAmountCents: db.attempt.reversedAmountCents })),
      update: vi.fn(async ({ data }: { data: { reversedAmountCents: number } }) => {
        db.attempt.reversedAmountCents = data.reversedAmountCents
        return {}
      }),
    },
  },
}))

import { evaluateClawbackSafety } from "@/lib/payout-reversal-safety"
import { reverseConnectTransfersForRefund } from "@/lib/stripe-transfer-reversal"

const refund = (id: string, amount: number, isFullRefund: boolean) =>
  reverseConnectTransfersForRefund({
    orderId: ORDER,
    stripeRefundId: id,
    refundAmountCents: amount,
    orderTotalCents: 10_000,
    isFullRefund,
    refundKey: id,
  })

beforeEach(() => {
  db.attempt.reversedAmountCents = 0
  db.ledger = [{ entryType: "PAYOUT", stripeTransferId: TR, amountCents: 3500, payoutRail: "connect" }]
  db.reversals = []
  db.stripe = { amount: 3500, reversed: 0, calls: [] }
  vi.spyOn(console, "log").mockImplementation(() => {})
  vi.spyOn(console, "error").mockImplementation(() => {})
})

describe("refund after a transfer an earlier refund had reduced", () => {
  it("FULL refund: reverses the 35.00 really transferred, and the full-recovery check passes (clawback can proceed)", async () => {
    const r = await refund("re_full", 7000, true)
    expect(db.stripe.calls).toEqual([3500]) // used to ask for the scheduled 50.00 → refused by Stripe
    expect(r.outcomes[0]).toMatchObject({ status: "reversed", amountCents: 3500, transferCents: 3500 })
    expect(db.stripe.reversed).toBe(3500)
    const safety = await evaluateClawbackSafety(ORDER, { stripeRefundId: "re_full", requireFullRecovery: true })
    expect(safety).toMatchObject({ allowed: true }) // used to stay "transfer_not_fully_reversed" forever
  })

  it("successive refunds: each takes its share of the SCHEDULED share, capped by what is left — total = what was paid", async () => {
    await refund("re_2", 2000, false) // 20 % of the order → 20 % of the scheduled 50.00 = 10.00
    expect(db.stripe.calls).toEqual([1000])
    await refund("re_3", 5000, true) // the rest → what is left on the transfer: 25.00
    expect(db.stripe.calls).toEqual([1000, 2500])
    expect(db.stripe.reversed).toBe(3500)
    expect(await evaluateClawbackSafety(ORDER, { stripeRefundId: "re_3", requireFullRecovery: true })).toMatchObject({ allowed: true })
  })

  it("no double recovery: a replayed refund (webhook redelivery / retry cron) reverses nothing more", async () => {
    await refund("re_full", 7000, true)
    const again = await refund("re_full", 7000, true)
    expect(db.stripe.calls).toEqual([3500])
    expect(again.outcomes[0]).toMatchObject({ status: "skipped", reason: "fully_reversed" })
    const other = await refund("re_late", 1000, true) // a further refund event on the same order
    expect(db.stripe.calls).toEqual([3500])
    expect(other.outcomes[0]).toMatchObject({ status: "skipped", reason: "fully_reversed" })
  })

  it("Stripe can never be asked for more than the transfer holds, whatever the refund sequence", async () => {
    const seq: Array<[string, number, boolean]> = [
      ["a", 4000, false],
      ["b", 4000, false],
      ["c", 4000, false],
      ["d", 1, true],
    ]
    for (const [id, amount, full] of seq) await refund(id, amount, full)
    expect(db.reversals.every((r) => r.status !== "FAILED")).toBe(true)
    expect(db.stripe.reversed).toBe(3500)
  })

  it("the same transfer recorded twice in the ledger (legacy + Stripe row) counts ONCE — never a doubled ceiling", async () => {
    db.ledger.push({ entryType: "PAYOUT", stripeTransferId: TR, amountCents: 3500, payoutRail: "connect" })
    await refund("re_full", 7000, true)
    expect(db.stripe.calls).toEqual([3500])
    expect(await evaluateClawbackSafety(ORDER, { stripeRefundId: "re_full", requireFullRecovery: true })).toMatchObject({ allowed: true })
  })

  it("refund while the transfer is in flight (ledger row not written yet): refused once, then the retry recovers exactly what was paid", async () => {
    db.ledger = [] // transfer created at Stripe, its PAYOUT row not committed yet
    await refund("re_full", 7000, true)
    expect(db.stripe.calls).toEqual([5000]) // falls back to the scheduled share → Stripe refuses, nothing moves
    expect(db.stripe.reversed).toBe(0)
    expect(db.reversals).toEqual([expect.objectContaining({ status: "FAILED" })])
    expect(await evaluateClawbackSafety(ORDER, { stripeRefundId: "re_full", requireFullRecovery: true })).toMatchObject({ allowed: false })
    db.ledger = [{ entryType: "PAYOUT", stripeTransferId: TR, amountCents: 3500, payoutRail: "connect" }] // committed
    await refund("re_full", 7000, true) // retry-pending-clawback replays the same refund
    expect(db.stripe.calls).toEqual([5000, 3500])
    expect(db.reversals).toEqual([expect.objectContaining({ status: "SUCCESS", amountCents: 3500 })]) // FAILED upgraded, same key
    expect(await evaluateClawbackSafety(ORDER, { stripeRefundId: "re_full", requireFullRecovery: true })).toMatchObject({ allowed: true })
  })

  it("out of order: a partial refund delivered AFTER the full one reverses nothing more", async () => {
    await refund("re_full", 7000, true)
    await refund("re_partial_late", 1000, false)
    expect(db.stripe.calls).toEqual([3500])
    expect(db.stripe.reversed).toBe(3500)
  })

  it("legacy order without a ledger PAYOUT row: unchanged (scheduled share is the base)", async () => {
    db.ledger = []
    db.stripe.amount = 5000
    await refund("re_full", 10_000, true)
    expect(db.stripe.calls).toEqual([5000])
  })
})
