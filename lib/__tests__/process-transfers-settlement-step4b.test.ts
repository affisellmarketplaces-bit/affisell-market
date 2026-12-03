import { beforeEach, describe, expect, it, vi } from "vitest"

import { baseOrderRow, createFakeOrderDb } from "./helpers/fake-order-db"

/**
 * Step 4b — `applyOrderSettlement` (process-transfers) on an in-memory table that evaluates the real where clauses.
 * The defect (alert 02/12): the settlement was computed from the snapshot read at the top and written by an
 * unconditional `order.update`, so a refund recorded between that read and the write was overwritten with SETTLED.
 * The race is landed inside the one await between them (`user.updateMany`). Counter-test: the old function fails the
 * race cases below.
 */
const fake = vi.hoisted(() => ({ db: null as null | ReturnType<typeof import("./helpers/fake-order-db").createFakeOrderDb>, onUserWrite: null as null | (() => void), alerts: [] as string[] }))

vi.mock("@/lib/prisma", () => ({
  get prisma() {
    return {
      ...(fake.db!.client as Record<string, unknown>),
      user: {
        updateMany: async () => {
          fake.onUserWrite?.()
          return { count: 1 }
        },
      },
    }
  },
}))
vi.mock("@/lib/ops-webhook", () => ({
  opsWebhookAlert: async (t: string) => {
    fake.alerts.push(t)
    return { slack: false, discord: false }
  },
}))
vi.mock("@/lib/stripe", () => ({ getStripeClient: () => ({}) }))

import { applyOrderSettlement } from "@/lib/transfers/process-transfers"

const success = (role: string, id: string) => ({ role, status: "SUCCESS", amountCents: 100, stripeTransferId: id, destination: `acct_${role}`, lastAttemptAt: new Date(0) })

beforeEach(() => {
  fake.db = createFakeOrderDb()
  fake.onUserWrite = null
  fake.alerts = []
})

function seed(over: Record<string, unknown> = {}, attempts = [success("SUPPLIER", "tr_s"), success("AFFILIATE", "tr_a")]) {
  fake.db!.seed(baseOrderRow({ status: "delivered", payoutStatus: "PENDING", supplierPayoutAt: null, affiliatePayoutAt: null, transferAttempts: attempts, ...over }))
}

describe("applyOrderSettlement — step 4b", () => {
  it("positive: both legs paid → SETTLED, PAID, facts recorded", async () => {
    seed()
    await applyOrderSettlement("o1")
    expect(fake.db!.row()).toMatchObject({ paymentSettlementStatus: "SETTLED", payoutStatus: "PAID", splitStatus: "SUCCESS", stripeTransferId: "tr_s" })
    expect(fake.alerts).toEqual([])
  })

  it.each([
    ["full refund", { paymentSettlementStatus: "REFUNDED", status: "refunded" }],
    ["clawback pending", { paymentSettlementStatus: "REFUND_PENDING_CLAWBACK" }],
    ["cancellation", { paymentSettlementStatus: "CANCELLED" }],
  ])("%s recorded between the read and the write → settlement NOT overwritten, facts recorded, ops alerted", async (_l, landed) => {
    seed()
    fake.onUserWrite = () => Object.assign(fake.db!.row(), landed)
    await applyOrderSettlement("o1")
    expect(fake.db!.row().paymentSettlementStatus).toBe(landed.paymentSettlementStatus) // G3
    expect(fake.db!.row()).toMatchObject({ splitStatus: "SUCCESS", stripeTransferId: "tr_s" }) // the money moved
    expect(fake.alerts.some((a) => a.includes("refund / cancellation was recorded meanwhile"))).toBe(true)
  })

  it("partial refund BEFORE the transfers (snapshot) stays PARTIALLY_REFUNDED, no alert (old behaviour kept)", async () => {
    seed({ paymentSettlementStatus: "PARTIALLY_REFUNDED" })
    await applyOrderSettlement("o1")
    expect(fake.db!.row().paymentSettlementStatus).toBe("PARTIALLY_REFUNDED")
    expect(fake.alerts).toEqual([])
  })

  it("payout status: PAID only from PENDING — a payout another rail holds (PROCESSING) is not overwritten", async () => {
    seed()
    fake.onUserWrite = () => Object.assign(fake.db!.row(), { payoutStatus: "PROCESSING" })
    await applyOrderSettlement("o1")
    expect(fake.db!.row().payoutStatus).toBe("PROCESSING")
  })

  it("one leg still pending → no SETTLED, no PAID", async () => {
    seed({}, [success("SUPPLIER", "tr_s"), { role: "AFFILIATE", status: "PENDING", amountCents: 100, stripeTransferId: null, destination: "acct_a", lastAttemptAt: null }])
    await applyOrderSettlement("o1")
    expect(fake.db!.row()).toMatchObject({ paymentSettlementStatus: "PAID", payoutStatus: "PENDING" })
  })

  it("never an unconditional order.update (the fake throws on it)", async () => {
    seed()
    await expect(applyOrderSettlement("o1")).resolves.toBeUndefined()
  })
})
