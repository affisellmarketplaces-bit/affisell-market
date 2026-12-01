import { describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import type { OrderMoneySnapshot } from "@/lib/finance/money-invariants"
import { previewMarketplaceRefund } from "@/lib/finance/refund-preview"

const NOW = new Date("2026-12-01T12:00:00Z")
const base = (over: Partial<OrderMoneySnapshot> = {}): OrderMoneySnapshot => ({
  orderId: "ord_1",
  status: "delivered",
  paymentSettlementStatus: "PAID",
  payoutStatus: "PAID",
  totalCents: 10_000,
  subtotalCents: 10_000,
  taxCents: 0,
  sellingPriceCents: 10_000,
  refunds: [],
  attempts: [
    { role: "SUPPLIER", amountCents: 7000, status: "SUCCESS", stripeTransferId: "tr_s" },
    { role: "AFFILIATE", amountCents: 1300, status: "SUCCESS", stripeTransferId: "tr_a" },
  ],
  ledger: [
    { beneficiaryRole: "SUPPLIER", entryType: "PAYOUT", amountCents: 7000, stripeTransferId: "tr_s", payoutRail: "connect", createdAt: NOW },
    { beneficiaryRole: "AFFILIATE", entryType: "PAYOUT", amountCents: 1300, stripeTransferId: "tr_a", payoutRail: "connect", createdAt: NOW },
  ],
  disputes: [],
  ...over,
})

describe("previewMarketplaceRefund — what a refund will do, before it is sent", () => {
  it("a partial refund: each beneficiary gives back its share, Affisell stays above the floor", () => {
    const p = previewMarketplaceRefund({ snapshot: base(), wantedCents: 5000, now: NOW })
    expect(p.refund).toMatchObject({ requestedCents: 5000, isFullRefund: false, idempotencyKey: "mkt_refund:ord_1:5000" })
    expect(p.reversals).toEqual([
      { role: "SUPPLIER", transferId: "tr_s", reverseCents: 3500, staysWithBeneficiaryCents: 3500 },
      { role: "AFFILIATE", transferId: "tr_a", reverseCents: 650, staysWithBeneficiaryCents: 650 },
    ])
    expect(p.before.platformKeptCents).toBe(1700)
    expect(p.after.platformKeptCents).toBe(850)
    expect(p.after.diagnosis.verdict).toBe("healthy")
  })

  it("a full refund with a Légion bonus paid: the preview WARNS that 2 € will stay with the sponsor and below the floor", () => {
    const snapshot = base({
      ledger: [
        ...base().ledger,
        { beneficiaryRole: "LEGION_SPONSOR", entryType: "LEGION_OVERRIDE", amountCents: 200, stripeTransferId: "tr_l", payoutRail: "connect", createdAt: NOW },
      ],
    })
    const p = previewMarketplaceRefund({ snapshot, now: NOW })
    expect(p.refund).toMatchObject({ requestedCents: 10_000, isFullRefund: true })
    expect(p.unreachableCents).toBe(200)
    expect(p.after.platformKeptCents).toBe(-200)
    expect(p.after.diagnosis.findings.map((f) => f.code)).toEqual(
      expect.arrayContaining(["platform_below_floor", "legion_override_not_reclaimed"]),
    )
  })

  it("after a REDUCED transfer, the full refund reverses only what really left (never more than the transfer carries)", () => {
    // 3 000 refunded before the release: the supplier was paid 4 900 instead of 7 000.
    const snapshot = base({
      refunds: [{ amountCents: 3000 }],
      ledger: [
        { beneficiaryRole: "SUPPLIER", entryType: "PAYOUT", amountCents: 4900, stripeTransferId: "tr_s", payoutRail: "connect", createdAt: NOW },
        { beneficiaryRole: "AFFILIATE", entryType: "PAYOUT", amountCents: 910, stripeTransferId: "tr_a", payoutRail: "connect", createdAt: NOW },
      ],
    })
    const p = previewMarketplaceRefund({ snapshot, now: NOW })
    expect(p.refund).toMatchObject({ requestedCents: 7000, isFullRefund: true })
    expect(p.reversals.map((r) => [r.role, r.reverseCents, r.staysWithBeneficiaryCents])).toEqual([
      ["SUPPLIER", 4900, 0],
      ["AFFILIATE", 910, 0],
    ])
    expect(p.after.platformKeptCents).toBe(0)
  })

  it("nothing left to refund → no refund planned, books unchanged", () => {
    const p = previewMarketplaceRefund({ snapshot: base({ refunds: [{ amountCents: 10_000 }] }), now: NOW })
    expect(p).toMatchObject({ refund: null, reason: "already_refunded", reversals: [] })
  })

  it("is read-only: the snapshot given is not modified", () => {
    const snapshot = base()
    const copy = JSON.parse(JSON.stringify(snapshot))
    previewMarketplaceRefund({ snapshot, wantedCents: 4000, now: NOW })
    expect(JSON.parse(JSON.stringify(snapshot))).toEqual(copy)
  })
})
