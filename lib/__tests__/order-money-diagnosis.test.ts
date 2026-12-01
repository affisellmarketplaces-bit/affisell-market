import { describe, expect, it } from "vitest"

import { diagnoseOrderMoney, summarizeDiagnoses, type OrderMoneyDiagnosisInput } from "@/lib/finance/order-money-diagnosis"

const NOW = new Date("2026-12-01T12:00:00Z")
const DAY = 86_400_000
const ago = (d: number) => new Date(NOW.getTime() - d * DAY)

function order(over: Partial<OrderMoneyDiagnosisInput> = {}): OrderMoneyDiagnosisInput {
  return {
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
      { role: "AFFILIATE", amountCents: 1500, status: "SUCCESS", stripeTransferId: "tr_a" },
    ],
    ledger: [
      { beneficiaryRole: "SUPPLIER", entryType: "PAYOUT", amountCents: 7000, stripeTransferId: "tr_s", payoutRail: "connect", createdAt: ago(5) },
      { beneficiaryRole: "AFFILIATE", entryType: "PAYOUT", amountCents: 1500, stripeTransferId: "tr_a", payoutRail: "connect", createdAt: ago(5) },
    ],
    disputes: [],
    now: NOW,
    ...over,
  }
}

describe("diagnoseOrderMoney", () => {
  it("a normal settled order is healthy, and the flows add up", () => {
    const d = diagnoseOrderMoney(order())
    expect(d.verdict).toBe("healthy")
    expect(d.findings).toEqual([])
    expect(d.flows).toEqual({
      chargedCents: 10_000,
      refundedCents: 0,
      netOutByRole: { SUPPLIER: 7000, AFFILIATE: 1500 },
      platformKeptCents: 1500,
    })
  })

  it("PLATFORM FLOOR: a full refund with payouts never clawed back = Affisell funded the order", () => {
    const d = diagnoseOrderMoney(
      order({ refunds: [{ amountCents: 10_000 }], paymentSettlementStatus: "REFUNDED", status: "refunded" }),
    )
    expect(d.verdict).toBe("loss_detected")
    const floor = d.findings.find((f) => f.code === "platform_below_floor")!
    expect(floor.atRiskCents).toBe(8500)
    expect(floor.explanation).toMatch(/payé 100\.00 €, remboursé 100\.00 €, sorti vers les bénéficiaires 85\.00 €/)
    expect(d.findings[0]!.verdict).toBe("loss_detected")
  })

  it("the same full refund with both payouts clawed back is not a loss", () => {
    const d = diagnoseOrderMoney(
      order({
        refunds: [{ amountCents: 10_000 }],
        paymentSettlementStatus: "REFUNDED",
        status: "refunded",
        ledger: [
          ...order().ledger,
          { beneficiaryRole: "SUPPLIER", entryType: "CLAWBACK", amountCents: 7000, stripeTransferId: "tr_s", payoutRail: "connect", createdAt: ago(1) },
          { beneficiaryRole: "AFFILIATE", entryType: "CLAWBACK", amountCents: 1500, stripeTransferId: "tr_a", payoutRail: "connect", createdAt: ago(1) },
        ],
      }),
    )
    expect(d.findings.find((f) => f.code === "platform_below_floor")).toBeUndefined()
    expect(d.flows.platformKeptCents).toBe(0)
  })

  it("a Légion override paid then the order refunded: exposure is the paid override, flagged for a person", () => {
    const d = diagnoseOrderMoney(
      order({
        refunds: [{ amountCents: 10_000 }],
        paymentSettlementStatus: "REFUNDED",
        status: "refunded",
        ledger: [
          ...order().ledger,
          { beneficiaryRole: "SUPPLIER", entryType: "CLAWBACK", amountCents: 7000, stripeTransferId: "tr_s", payoutRail: "connect", createdAt: ago(1) },
          { beneficiaryRole: "AFFILIATE", entryType: "CLAWBACK", amountCents: 1500, stripeTransferId: "tr_a", payoutRail: "connect", createdAt: ago(1) },
          { beneficiaryRole: "LEGION_SPONSOR", entryType: "LEGION_OVERRIDE", amountCents: 200, stripeTransferId: "tr_l", payoutRail: "connect", createdAt: ago(4) },
        ],
      }),
    )
    const legion = d.findings.find((f) => f.code === "legion_override_not_reclaimed")!
    expect(legion).toMatchObject({ atRiskCents: 200, actor: "person" })
    // The same 2 € also take Affisell below its floor: the order is a loss, and risk is not counted twice.
    expect(d.verdict).toBe("loss_detected")
    expect(d.atRiskCents).toBe(200)
  })

  it("a partial refund exposes only the proportional share of the Légion override", () => {
    const d = diagnoseOrderMoney(
      order({
        refunds: [{ amountCents: 2500 }],
        ledger: [
          ...order().ledger,
          { beneficiaryRole: "LEGION_SPONSOR", entryType: "LEGION_OVERRIDE", amountCents: 200, stripeTransferId: "tr_l", payoutRail: "connect", createdAt: ago(4) },
        ],
      }),
    )
    expect(d.findings.find((f) => f.code === "legion_override_not_reclaimed")?.atRiskCents).toBe(50)
  })

  it("a held leg (Stripe already shows money) needs a person and never a re-run", () => {
    const d = diagnoseOrderMoney(
      order({
        attempts: [{ role: "SUPPLIER", amountCents: 7000, status: "PENDING", stripeTransferId: null }],
        ledger: [],
        attemptDetails: [{ role: "SUPPLIER", errorCode: "EXISTING_TRANSFERS_SEVERAL", createdAt: ago(2), attempts: 1 }],
      }),
    )
    expect(d.verdict).toBe("action_required")
    expect(d.findings[0]).toMatchObject({ code: "held_leg:EXISTING_TRANSFERS_SEVERAL", actor: "person" })
    expect(d.findings[0]!.nextStep).toMatch(/ne jamais relancer/)
  })

  it("a payout pending for 20 days without a single try points at the engine, not a person", () => {
    const d = diagnoseOrderMoney(
      order({
        attempts: [{ role: "AFFILIATE", amountCents: 1500, status: "PENDING", stripeTransferId: null }],
        ledger: [],
        attemptDetails: [{ role: "AFFILIATE", errorCode: null, createdAt: ago(20), attempts: 0 }],
      }),
    )
    expect(d.findings[0]).toMatchObject({ code: "stale_pending_leg", actor: "engine", verdict: "watch" })
    expect(d.findings[0]!.explanation).toMatch(/depuis 20 jours sans essai/)
  })

  it("a refund recovery stuck for more than 7 days becomes action_required", () => {
    const fresh = diagnoseOrderMoney(
      order({
        refunds: [{ amountCents: 10_000 }],
        paymentSettlementStatus: "REFUND_PENDING_CLAWBACK",
        ledger: [
          ...order().ledger,
          { beneficiaryRole: "AFFILIATE", entryType: "CLAWBACK", amountCents: 1500, stripeTransferId: "tr_a", payoutRail: "connect", createdAt: ago(1) },
        ],
      }),
    )
    expect(fresh.findings.find((f) => f.code === "refund_clawback_pending")).toMatchObject({ verdict: "watch", actor: "engine" })
    const stuck = diagnoseOrderMoney(
      order({
        refunds: [{ amountCents: 10_000 }],
        paymentSettlementStatus: "REFUND_PENDING_CLAWBACK",
        ledger: [
          ...order().ledger,
          { beneficiaryRole: "AFFILIATE", entryType: "CLAWBACK", amountCents: 1500, stripeTransferId: "tr_a", payoutRail: "connect", createdAt: ago(9) },
        ],
      }),
    )
    expect(stuck.findings.find((f) => f.code === "refund_clawback_pending")).toMatchObject({
      verdict: "action_required",
      actor: "person",
      atRiskCents: 7000,
    })
  })

  it("an open dispute is watched with the whole unrefunded charge at stake", () => {
    const d = diagnoseOrderMoney(order({ disputes: [{ status: "dispute_open", createdAt: ago(1) }] }))
    expect(d.findings.find((f) => f.code === "dispute_open")?.atRiskCents).toBe(10_000)
  })

  it("the sentinel's rules come through explained (double transfer for one role)", () => {
    const d = diagnoseOrderMoney(
      order({
        ledger: [
          ...order().ledger,
          { beneficiaryRole: "SUPPLIER", entryType: "PAYOUT", amountCents: 7000, stripeTransferId: "tr_s2", payoutRail: "connect", createdAt: ago(4) },
        ],
      }),
    )
    expect(d.findings.map((f) => f.code)).toContain("invariant:several_transfers_one_role")
    expect(d.verdict).not.toBe("healthy")
  })

  it("is deterministic: the same snapshot gives the same diagnosis", () => {
    const input = order({ refunds: [{ amountCents: 10_000 }], paymentSettlementStatus: "REFUNDED", status: "refunded" })
    expect(diagnoseOrderMoney(input)).toEqual(diagnoseOrderMoney(input))
  })
})

describe("summarizeDiagnoses — the loss radar", () => {
  it("ranks orders by severity then money at risk, and totals per cause", () => {
    const healthy = diagnoseOrderMoney(order({ orderId: "ok" }))
    const loss = diagnoseOrderMoney(
      order({ orderId: "loss", refunds: [{ amountCents: 10_000 }], paymentSettlementStatus: "REFUNDED", status: "refunded" }),
    )
    const dispute = diagnoseOrderMoney(order({ orderId: "dp", disputes: [{ status: "dispute_open", createdAt: ago(1) }] }))
    const s = summarizeDiagnoses([healthy, dispute, loss])
    expect(s.orders).toBe(3)
    expect(s.byVerdict).toMatchObject({ healthy: 1, watch: 1, loss_detected: 1 })
    expect(s.top.map((t) => t.orderId)).toEqual(["loss", "dp"])
    expect(s.byCode.find((c) => c.code === "platform_below_floor")).toMatchObject({ orders: 1, atRiskCents: 8500 })
  })
})
