import { readFileSync } from "node:fs"

import { describe, expect, it } from "vitest"

import {
  netClawbackCentsForRole,
  realizedTransferCents,
  remainingClawbackCapCents,
  resolvedClawbackAmountCents,
  roleWasPaidOut,
} from "@/lib/payout-settlement"
import { proportionalRefundShareCents } from "@/lib/transfer-reversal-amounts"

type ClawbackOrder = NonNullable<Awaited<ReturnType<typeof import("@/lib/payout-settlement").loadOrderClawbackContext>>>

function mockOrder(overrides: Partial<ClawbackOrder> = {}): ClawbackOrder {
  return {
    id: "ord_1",
    supplierId: "sup_1",
    affiliateId: "aff_1",
    supplierPayoutAt: null,
    affiliatePayoutAt: null,
    supplierPayoutCents: 5000,
    affiliatePayoutCents: 1200,
    affiliateMarginRetainedCents: 800,
    affiliateFeeCents: 200,
    affiliateMarginCents: 1000,
    basePriceCents: 5000,
    supplierPriceCents: 5000,
    supplierCommissionRateBps: 1500,
    supplierFeeCents: 500,
    usesAffisellAutoBuy: false,
    aeWholesaleCents: null,
    payoutStatus: "PENDING",
    transferAttempts: [],
    merchantPayoutLedger: [],
    product: { name: "Test product" },
    ...overrides,
  }
}

describe("payout-settlement clawback helpers", () => {
  it("roleWasPaidOut is true when TransferAttempt SUCCESS exists", () => {
    const order = mockOrder({
      transferAttempts: [
        { role: "SUPPLIER", amountCents: 4500, stripeTransferId: "tr_sup" },
      ],
    })
    expect(roleWasPaidOut("SUPPLIER", order)).toBe(true)
    expect(roleWasPaidOut("AFFILIATE", order)).toBe(false)
  })

  it("roleWasPaidOut is false for unmarked phantom legacy ledger", () => {
    const order = mockOrder({
      supplierPayoutAt: new Date(),
      merchantPayoutLedger: [
        {
          beneficiaryRole: "SUPPLIER",
          amountCents: 4500,
          entryType: "PAYOUT",
          stripeTransferId: null,
          idempotencyKey: "payout:supplier:ord_1",
          payoutRail: "ledger_only",
          blindDropshipOrderId: null,
        },
      ],
    })
    expect(roleWasPaidOut("SUPPLIER", order)).toBe(false)
  })

  it("roleWasPaidOut is true for stripe-linked ledger", () => {
    const order = mockOrder({
      merchantPayoutLedger: [
        {
          beneficiaryRole: "AFFILIATE",
          amountCents: 1800,
          entryType: "PAYOUT",
          stripeTransferId: "tr_aff",
          idempotencyKey: "stripe:tr:tr_aff",
          payoutRail: "connect",
          blindDropshipOrderId: null,
        },
      ],
    })
    expect(roleWasPaidOut("AFFILIATE", order)).toBe(true)
  })

  it("resolvedClawbackAmountCents prefers TransferAttempt amount", () => {
    const order = mockOrder({
      supplierPayoutCents: 9999,
      transferAttempts: [
        { role: "SUPPLIER", amountCents: 4200, stripeTransferId: "tr_1" },
      ],
    })
    expect(resolvedClawbackAmountCents("SUPPLIER", order)).toBe(4200)
  })

  it("resolvedClawbackAmountCents uses stripe-linked ledger when no attempt", () => {
    const order = mockOrder({
      merchantPayoutLedger: [
        {
          beneficiaryRole: "AFFILIATE",
          amountCents: 1750,
          entryType: "PAYOUT",
          stripeTransferId: "tr_aff",
          idempotencyKey: "stripe:tr:tr_aff",
          payoutRail: "connect",
          blindDropshipOrderId: null,
        },
      ],
    })
    expect(resolvedClawbackAmountCents("AFFILIATE", order)).toBe(1750)
  })
})

type LedgerRow = ClawbackOrder["merchantPayoutLedger"][number]
const payout = (role: "SUPPLIER" | "AFFILIATE", amountCents: number, over: Partial<LedgerRow> = {}): LedgerRow => ({
  beneficiaryRole: role,
  amountCents,
  entryType: "PAYOUT",
  stripeTransferId: `tr_${role.toLowerCase()}`,
  idempotencyKey: `stripe:tr:tr_${role.toLowerCase()}`,
  payoutRail: "connect",
  blindDropshipOrderId: null,
  ...over,
})
const clawback = (role: "SUPPLIER" | "AFFILIATE", amountCents: number, key: string): LedgerRow => ({
  beneficiaryRole: role,
  amountCents,
  entryType: "CLAWBACK",
  stripeTransferId: null,
  idempotencyKey: key,
  payoutRail: "ledger_only",
  blindDropshipOrderId: null,
})

describe("a clawback never exceeds what was really transferred (Vercel review on #16, process-transfers:600)", () => {
  // Order total 100.00; supplier share scheduled 50.00. A 30.00 refund landed BEFORE the transfer, so process-transfers
  // paid 50.00 − 15.00 = 35.00 and recorded 35.00 in the ledger; the TransferAttempt still says 50.00 (scheduled).
  const reducedOrder = (ledger: LedgerRow[] = [payout("SUPPLIER", 3500)]) =>
    mockOrder({
      transferAttempts: [{ role: "SUPPLIER", amountCents: 5000, stripeTransferId: "tr_supplier" }],
      merchantPayoutLedger: ledger,
    })

  it("realized amount = recorded PAYOUT rows with a transfer id (clawbacks, ledger-only and phantom rows excluded)", () => {
    const order = reducedOrder([
      payout("SUPPLIER", 3500),
      payout("SUPPLIER", 999, { stripeTransferId: null, payoutRail: "ledger_only", idempotencyKey: "x1" }),
      payout("SUPPLIER", 777, { payoutRail: "phantom_legacy", idempotencyKey: "x2" }),
      clawback("SUPPLIER", 400, "c1"),
      { ...clawback("SUPPLIER", 300, "c2"), stripeTransferId: "tr_supplier" }, // a reversal row linked to its transfer
      payout("AFFILIATE", 1200),
    ])
    expect(realizedTransferCents("SUPPLIER", order)).toBe(3500)
    expect(realizedTransferCents("AFFILIATE", order)).toBe(1200)
    expect(realizedTransferCents("AFFILIATE", mockOrder())).toBeNull()
  })

  it("a transfer recorded twice (legacy + Stripe row, same transfer id) counts once; distinct transfers add up", () => {
    const twice = reducedOrder([payout("SUPPLIER", 3500), payout("SUPPLIER", 3500, { idempotencyKey: "payout:supplier:ord_1" })])
    expect(realizedTransferCents("SUPPLIER", twice)).toBe(3500)
    const two = reducedOrder([payout("SUPPLIER", 3500), payout("SUPPLIER", 500, { stripeTransferId: "tr_other", idempotencyKey: "k2" })])
    expect(realizedTransferCents("SUPPLIER", two)).toBe(4000)
  })

  it("FULL refund after the reduced transfer → claws back 35.00 (what was paid), not the scheduled 50.00", () => {
    const order = reducedOrder()
    expect(resolvedClawbackAmountCents("SUPPLIER", order)).toBe(5000) // the scheduled share — the old base
    expect(remainingClawbackCapCents("SUPPLIER", order)).toBe(3500)
  })

  it("a full refund after earlier partial clawbacks takes only the remainder, and nothing once fully clawed", () => {
    expect(remainingClawbackCapCents("SUPPLIER", reducedOrder([payout("SUPPLIER", 3500), clawback("SUPPLIER", 1000, "p1")]))).toBe(2500)
    expect(remainingClawbackCapCents("SUPPLIER", reducedOrder([payout("SUPPLIER", 3500), clawback("SUPPLIER", 3500, "p1")]))).toBe(0)
    expect(remainingClawbackCapCents("SUPPLIER", reducedOrder([payout("SUPPLIER", 3500), clawback("SUPPLIER", 9000, "p1")]))).toBe(0)
  })

  it("successive partial refunds: each takes its share of the refund, capped so the total never exceeds what was paid", () => {
    // refunds after the transfer: 40.00 then 50.00 of the 100.00 order (with the first 30.00 that is 120% of the order —
    // only possible through data drift, which is exactly when the cap matters)
    let ledger: LedgerRow[] = [payout("SUPPLIER", 3500)]
    const takes: number[] = []
    for (const [i, refund] of [4000, 5000].entries()) {
      const order = reducedOrder(ledger)
      const take = Math.min(
        proportionalRefundShareCents(resolvedClawbackAmountCents("SUPPLIER", order), refund, 10_000),
        remainingClawbackCapCents("SUPPLIER", order),
      )
      takes.push(take)
      ledger = [...ledger, clawback("SUPPLIER", take, `p${i}`)]
    }
    expect(takes).toEqual([2000, 1500]) // share of the 40.00 refund = 20.00; the 50.00 one is capped at the 15.00 left
    expect(netClawbackCentsForRole(ledger, "SUPPLIER")).toBe(3500)
  })

  it("legacy order without a recorded transfer row → unchanged behaviour (attempt / order fields)", () => {
    const order = mockOrder({ transferAttempts: [{ role: "SUPPLIER", amountCents: 4200, stripeTransferId: "tr_1" }] })
    expect(realizedTransferCents("SUPPLIER", order)).toBeNull()
    expect(remainingClawbackCapCents("SUPPLIER", order)).toBe(4200)
  })

  it("both refund paths go through the cap (source check)", () => {
    const src = readFileSync("lib/order-payout.ts", "utf8")
    expect(src.match(/remainingClawbackCapCents\("SUPPLIER", order\)/g)?.length).toBe(1)
    expect(src.match(/remainingClawbackCapCents\("AFFILIATE", order\)/g)?.length).toBe(1)
    expect(src).toMatch(/Math\.min\(\s*proportionalRefundShareCents\(baseCents, args\.refundAmountCents, args\.orderTotalCents\),\s*remainingClawbackCapCents\(role, order\),\s*\)/)
  })
})
