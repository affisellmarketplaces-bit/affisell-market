import { describe, expect, it } from "vitest"

import {
  diagnoseOrderMoney,
  priorityOf,
  summarizeDiagnoses,
  type OrderMoneyDiagnosisInput,
} from "@/lib/finance/order-money-diagnosis"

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
      vatOwedCents: 0,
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
    // The supplier and the reseller gave everything back: the 2 € sit with the sponsor, whom nothing can reach today.
    expect(d.findings.find((f) => f.code === "platform_below_floor")).toMatchObject({
      recoverableCents: 0,
      unrecoverableCents: 200,
    })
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
      nature: "confirmed_loss",
      verdict: "loss_detected",
      actor: "person",
      atRiskCents: 7000,
      recoverableCents: 7000,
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
    expect(s.queue.map((t) => t.orderId)).toEqual(["loss", "dp"])
    expect(s.byCode.find((c) => c.code === "platform_below_floor")).toMatchObject({ orders: 1, atRiskCents: 8500 })
  })
})

describe("radar v2 — nature, recoverability, evidence, priority", () => {
  const refundedNoClawback = (over: Partial<OrderMoneyDiagnosisInput> = {}) =>
    order({ refunds: [{ amountCents: 10_000 }], paymentSettlementStatus: "REFUNDED", status: "refunded", ...over })

  it("a funded order is a CONFIRMED loss, fully recoverable from the beneficiaries who still hold it", () => {
    const f = diagnoseOrderMoney(refundedNoClawback()).findings.find((x) => x.code === "platform_below_floor")!
    expect(f).toMatchObject({ nature: "confirmed_loss", recoverableCents: 8500, unrecoverableCents: 0, urgency: "now" })
    expect(f.evidence).toEqual(expect.arrayContaining(["payé 100.00 €", "net sorti SUPPLIER 70.00 €"]))
    expect(f.reasoning).toMatch(/frais Stripe/)
  })

  it("NO false alarm while a recovery is still running (< 7 days): exposure, handled by the engine", () => {
    const d = diagnoseOrderMoney(
      refundedNoClawback({
        paymentSettlementStatus: "REFUND_PENDING_CLAWBACK",
        ledger: [
          ...order().ledger,
          { beneficiaryRole: "AFFILIATE", entryType: "CLAWBACK", amountCents: 1500, stripeTransferId: "trr_a", payoutRail: "connect", createdAt: ago(2) },
        ],
      }),
    )
    expect(d.verdict).not.toBe("loss_detected")
    for (const f of d.findings) expect(f.nature).not.toBe("confirmed_loss")
    expect(d.findings.find((f) => f.code === "platform_below_floor")).toMatchObject({ nature: "potential_exposure", actor: "engine" })
  })

  it("a Légion bonus is exposure that NOTHING can take back today (unrecoverable)", () => {
    const d = diagnoseOrderMoney(
      order({
        refunds: [{ amountCents: 2500 }],
        ledger: [
          ...order().ledger,
          { beneficiaryRole: "LEGION_SPONSOR", entryType: "LEGION_OVERRIDE", amountCents: 200, stripeTransferId: "tr_l", payoutRail: "connect", createdAt: ago(4) },
        ],
      }),
    )
    expect(d.findings.find((f) => f.code === "legion_override_not_reclaimed")).toMatchObject({
      nature: "potential_exposure",
      recoverableCents: 0,
      unrecoverableCents: 50,
    })
  })

  it("INVISIBLE loss: above the floor, but what Affisell keeps does not cover the VAT it owes", () => {
    // 120 € TTC (20 € VAT); beneficiaries got 105 € → Affisell keeps 15 € < 20 € of VAT owed.
    const d = diagnoseOrderMoney(
      order({
        totalCents: 12_000,
        subtotalCents: 10_000,
        taxCents: 2000,
        sellingPriceCents: 10_000,
        attempts: [
          { role: "SUPPLIER", amountCents: 9000, status: "SUCCESS", stripeTransferId: "tr_s" },
          { role: "AFFILIATE", amountCents: 1500, status: "SUCCESS", stripeTransferId: "tr_a" },
        ],
        ledger: [
          { beneficiaryRole: "SUPPLIER", entryType: "PAYOUT", amountCents: 9000, stripeTransferId: "tr_s", payoutRail: "connect", createdAt: ago(5) },
          { beneficiaryRole: "AFFILIATE", entryType: "PAYOUT", amountCents: 1500, stripeTransferId: "tr_a", payoutRail: "connect", createdAt: ago(5) },
        ],
      }),
    )
    expect(d.flows).toMatchObject({ platformKeptCents: 1500, vatOwedCents: 2000 })
    expect(d.findings.find((f) => f.code === "vat_not_covered")).toMatchObject({ unrecoverableCents: 500 })
  })

  it("a stale pending payout is an anomaly with nothing at risk (no money left Affisell)", () => {
    const d = diagnoseOrderMoney(
      order({
        attempts: [{ role: "AFFILIATE", amountCents: 1500, status: "PENDING", stripeTransferId: null }],
        ledger: [],
        attemptDetails: [{ role: "AFFILIATE", errorCode: null, createdAt: ago(20), attempts: 0 }],
      }),
    )
    expect(d.findings[0]).toMatchObject({ nature: "no_loss_anomaly", atRiskCents: 0 })
  })

  it("priority: amount matters on a log scale, and nature/urgency dominate cosmetic noise", () => {
    expect(priorityOf({ nature: "confirmed_loss", urgency: "now", atRiskCents: 100_000 })).toBe(100)
    expect(priorityOf({ nature: "confirmed_loss", urgency: "now", atRiskCents: 1000 })).toBe(60)
    expect(priorityOf({ nature: "no_loss_anomaly", urgency: "weeks", atRiskCents: 1_000_000 })).toBe(10)
    expect(priorityOf({ nature: "confirmed_loss", urgency: "now", atRiskCents: 200 })).toBeGreaterThan(
      priorityOf({ nature: "no_loss_anomaly", urgency: "weeks", atRiskCents: 1_000_000 }),
    )
  })

  it("every finding carries an explanation, a reasoning, evidence and a next step", () => {
    const d = diagnoseOrderMoney(refundedNoClawback({ disputes: [{ status: "dispute_open", createdAt: ago(1) }] }))
    for (const f of d.findings) {
      expect(f.explanation.length).toBeGreaterThan(10)
      expect(f.reasoning.length).toBeGreaterThan(10)
      expect(f.nextStep.length).toBeGreaterThan(5)
      expect(f.atRiskCents).toBe(f.recoverableCents + f.unrecoverableCents)
    }
    expect(d.headline).toContain("→")
  })

  it("the summary counts each order once per nature and the queue is ordered by priority", () => {
    const s = summarizeDiagnoses([
      diagnoseOrderMoney(order({ orderId: "ok" })),
      diagnoseOrderMoney(refundedNoClawback({ orderId: "loss" })),
      diagnoseOrderMoney(order({ orderId: "dp", disputes: [{ status: "dispute_open", createdAt: ago(1) }] })),
    ])
    expect(s.byNature.confirmed_loss).toMatchObject({ orders: 1, atRiskCents: 8500, recoverableCents: 8500 })
    expect(s.queue[0]!.orderId).toBe("loss")
    for (let i = 1; i < s.queue.length; i += 1) expect(s.queue[i - 1]!.priority).toBeGreaterThanOrEqual(s.queue[i]!.priority)
  })
})

describe("goods shipped on a closed order (#68 class)", () => {
  const closedRefunded = (over: Partial<OrderMoneyDiagnosisInput> = {}) =>
    order({
      refunds: [{ amountCents: 10_000 }],
      paymentSettlementStatus: "REFUNDED",
      status: "refunded",
      ledger: [
        ...order().ledger,
        { beneficiaryRole: "SUPPLIER", entryType: "CLAWBACK", amountCents: 7000, stripeTransferId: "trr_s", payoutRail: "connect", createdAt: ago(1) },
        { beneficiaryRole: "AFFILIATE", entryType: "CLAWBACK", amountCents: 1500, stripeTransferId: "trr_a", payoutRail: "connect", createdAt: ago(1) },
      ],
      ...over,
    })

  it("refunded order with a parcel that left: flagged for a person, even though no money is missing", () => {
    const d = diagnoseOrderMoney(closedRefunded({ shipment: { shippedAt: ago(2), trackingNumber: "TRK9" } }))
    const f = d.findings.find((x) => x.code === "goods_shipped_on_closed_order")!
    expect(f).toMatchObject({ nature: "potential_exposure", actor: "person", recoverableCents: 0 })
    expect(f.explanation).toMatch(/suivi TRK9/)
    expect(d.findings.find((x) => x.code === "platform_below_floor")).toBeUndefined()
  })

  it("when auto-buy paid the supplier, that purchase is the amount at risk (recoverable by a return)", () => {
    const d = diagnoseOrderMoney(
      closedRefunded({ shipment: { shippedAt: ago(2), trackingNumber: null, autoBuyCostCents: 4200 } }),
    )
    expect(d.findings.find((x) => x.code === "goods_shipped_on_closed_order")).toMatchObject({ recoverableCents: 4200 })
  })

  it("no false alarm: a shipped OPEN order, or a closed order that never shipped", () => {
    expect(
      diagnoseOrderMoney(order({ shipment: { shippedAt: ago(2), trackingNumber: "T" } })).findings.map((f) => f.code),
    ).not.toContain("goods_shipped_on_closed_order")
    expect(diagnoseOrderMoney(closedRefunded()).findings.map((f) => f.code)).not.toContain("goods_shipped_on_closed_order")
  })
})
