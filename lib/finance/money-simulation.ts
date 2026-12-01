import type { OrderMoneySnapshot } from "@/lib/finance/money-invariants"
import { diagnoseOrderMoney, type OrderMoneyDiagnosis } from "@/lib/finance/order-money-diagnosis"
import { planLegionOverrideRecovery, type LegionRecoveryPolicy } from "@/lib/legion/override-recovery"
import { planLegionOverrideReservation } from "@/lib/legion/split"
import { planMarketplaceRefund } from "@/lib/stripe-refund-marketplace-order"
import { computeIncrementalReversalCents } from "@/lib/transfer-reversal-amounts"
import { payableAfterRefunds } from "@/lib/transfers/payable-after-refunds"

/**
 * Money crisis simulator — LOCAL, deterministic, no database, no Stripe.
 *
 * It plays thousands of hostile histories of one checkout (one charge shared by 1–3 orders, each with a supplier, a
 * reseller and sometimes a Légion sponsor) through the REAL pure money rules of the engine:
 *   - refund requests: `planMarketplaceRefund` (#61), with a faithful model of Stripe idempotency;
 *   - payout release after an early refund: `payableAfterRefunds` (reduced transfer);
 *   - transfer reversals: `computeIncrementalReversalCents` (#45: real amount as ceiling, scheduled share as base),
 *     refunds applied in time order with cumulative "full" detection (#51 fix);
 *   - Légion: `planLegionOverrideReservation` (#55) and, as a SIMULATED policy, `planLegionOverrideRecovery` (#59);
 *   - the radar (#58) is then run on the final books and compared with the simulator's ground truth.
 * Hostility: duplicated and concurrent refund requests from different sources, webhook deliveries that are late,
 * duplicated and batched, reversals that fail (beneficiary balance) and are retried, refunds that later fail.
 *
 * What the engine code around these rules does (Prisma writes, Stripe calls) is MODELLED, not executed: the simulator
 * proves the rules compose safely; the per-module tests prove the code applies them.
 */

export type SimRole = "SUPPLIER" | "AFFILIATE" | "LEGION_SPONSOR"

type Transfer = { id: string; orderId: string; role: SimRole; scheduledCents: number; amountCents: number; reversedCents: number }
type Refund = { id: string; orderId: string; amountCents: number; created: number; status: "succeeded" | "failed"; key: string }
type Reversal = { transferId: string; refundId: string; amountCents: number }

export type SimOrder = {
  id: string
  totalCents: number
  supplierCents: number
  affiliateCents: number
  legionCents: number
}

export type SimResult = {
  seed: number
  orders: SimOrder[]
  /** Stripe truth. */
  refunds: Refund[]
  transfers: Transfer[]
  reversals: Reversal[]
  /** Books, per order, as the engine would have recorded them. */
  snapshots: OrderMoneySnapshot[]
  diagnoses: OrderMoneyDiagnosis[]
  /** Ground truth per order: what Affisell kept (charged − refunded − net out to every beneficiary). */
  keptByOrder: Record<string, number>
  /** Reversals that failed for good (beneficiary balance never came back). */
  permanentFailures: number
  violations: string[]
}

export type SimOptions = {
  seed: number
  legionPolicy?: LegionRecoveryPolicy
  /** Probability that a reversal attempt fails (balance) — retried up to 3 times. */
  reversalFailRate?: number
  /** Probability that a refund fails after creation (#51). */
  refundFailRate?: number
}

function rng(seed: number) {
  let s = seed >>> 0 || 1
  return {
    next() {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0
      return s / 2 ** 32
    },
    int(n: number) {
      return Math.floor(this.next() * n)
    },
    chance(p: number) {
      return this.next() < p
    },
  }
}

export function simulateCheckout(opts: SimOptions): SimResult {
  const r = rng(opts.seed)
  const policy = opts.legionPolicy ?? "proportional"
  const reversalFailRate = opts.reversalFailRate ?? 0.15
  const refundFailRate = opts.refundFailRate ?? 0.05
  const violations: string[] = []
  let clock = 0

  // ---- 1. The checkout: 1–3 orders on one charge.
  const orders: SimOrder[] = []
  const nOrders = 1 + r.int(3)
  for (let i = 0; i < nOrders; i += 1) {
    const total = 500 + r.int(20_000)
    const supplier = Math.round(total * (0.55 + r.next() * 0.25))
    const affiliateRaw = Math.round(total * (r.next() * 0.2))
    const hasSponsor = r.chance(0.4)
    const res = hasSponsor
      ? planLegionOverrideReservation({
          overrideCents: Math.round(total * 0.02),
          affiliatePayoutCents: affiliateRaw,
          affiliateMarginRetainedCents: 0,
        })
      : { appliedCents: 0, fromCommissionCents: 0, fromMarginCents: 0 }
    orders.push({
      id: `ord_${i}`,
      totalCents: total,
      supplierCents: supplier,
      affiliateCents: affiliateRaw - res.fromCommissionCents,
      legionCents: res.appliedCents,
    })
  }

  // ---- 2. Stripe model.
  const refunds: Refund[] = []
  const keys = new Map<string, { amount: number; source: string; refundId: string }>()
  const transfers: Transfer[] = []
  const reversals: Reversal[] = []
  const recorded = new Map<string, Set<string>>() // orderId → refund ids recorded by the webhook
  const reversedFor = new Set<string>() // `${refundId}:${transferId}` already reversed (idempotent)
  const pendingReversals: Array<{ refundId: string; transferId: string; cents: number; tries: number }> = []
  let permanentFailures = 0

  const outstandingFor = (orderId: string) =>
    refunds.filter((x) => x.orderId === orderId && x.status === "succeeded").reduce((s, x) => s + x.amountCents, 0)

  function requestRefund(order: SimOrder, wanted: number | null, source: string) {
    // Each caller lists Stripe first (#61), then creates with the cumulative key.
    const plan = planMarketplaceRefund({
      orderId: order.id,
      orderTotalCents: order.totalCents,
      alreadyRefundedCents: outstandingFor(order.id),
      wantedCents: wanted,
    })
    if (!plan) return
    const seen = keys.get(plan.idempotencyKey)
    if (seen) return // same key: Stripe returns the same refund, or refuses other parameters — never a second refund
    const refund: Refund = {
      id: `re_${refunds.length}`,
      orderId: order.id,
      amountCents: plan.requestedCents,
      created: (clock += 1),
      status: "succeeded",
      key: plan.idempotencyKey,
    }
    keys.set(plan.idempotencyKey, { amount: plan.requestedCents, source, refundId: refund.id })
    refunds.push(refund)
  }

  function releasePayouts(order: SimOrder) {
    const charged = order.totalCents
    const refundCents = refunds.filter((x) => x.orderId === order.id && x.status === "succeeded").map((x) => x.amountCents)
    if (refundCents.reduce((s, c) => s + c, 0) >= charged - 1) return // closed: nothing leaves
    const legs: Array<[SimRole, number]> = [
      ["SUPPLIER", order.supplierCents],
      ["AFFILIATE", order.affiliateCents],
      ["LEGION_SPONSOR", order.legionCents],
    ]
    for (const [role, scheduled] of legs) {
      if (scheduled <= 0 || transfers.some((t) => t.orderId === order.id && t.role === role)) continue
      const { payableCents } = payableAfterRefunds({ scheduledCents: scheduled, refundCents, orderChargedTotalCents: charged })
      if (payableCents <= 0) continue
      transfers.push({
        id: `tr_${order.id}_${role}`,
        orderId: order.id,
        role,
        scheduledCents: scheduled,
        amountCents: payableCents,
        reversedCents: 0,
      })
    }
  }

  function tryReverse(refundId: string, t: Transfer, cents: number, tries: number) {
    if (cents < 1) return
    if (r.chance(reversalFailRate)) {
      if (tries < 3) pendingReversals.push({ refundId, transferId: t.id, cents, tries: tries + 1 })
      else permanentFailures += 1
      return
    }
    const available = t.amountCents - t.reversedCents
    const take = Math.min(cents, available) // Stripe refuses more than what is left: the engine asks for at most that
    if (cents > available) violations.push(`reversal asked ${cents} > available ${available} on ${t.id}`)
    t.reversedCents += take
    reversals.push({ transferId: t.id, refundId, amountCents: take })
  }

  function deliverChargeRefunded() {
    // One delivery sees every refund that exists now (late / batched), processed per order in time order (#51 fix).
    for (const order of orders) {
      const done = recorded.get(order.id) ?? new Set<string>()
      recorded.set(order.id, done)
      let refundedSum = refunds.filter((x) => done.has(x.id)).reduce((s, x) => s + x.amountCents, 0)
      const fresh = refunds
        .filter((x) => x.orderId === order.id && !done.has(x.id) && x.status === "succeeded")
        .sort((a, b) => a.created - b.created)
      for (const refund of fresh) {
        const isFull = refundedSum + refund.amountCents >= order.totalCents - 1
        for (const t of transfers.filter((x) => x.orderId === order.id && x.role !== "LEGION_SPONSOR")) {
          const k = `${refund.id}:${t.id}`
          if (reversedFor.has(k)) continue
          reversedFor.add(k)
          const plan = computeIncrementalReversalCents({
            originalCents: t.amountCents,
            shareBaseCents: t.scheduledCents,
            reversedSoFar: t.reversedCents,
            refundAmountCents: refund.amountCents,
            orderTotalCents: order.totalCents,
            isFullRefund: isFull,
          })
          tryReverse(refund.id, t, plan.reverseCents, 0)
        }
        // Légion: SIMULATED policy (#59 planner) — not wired in the app.
        const sponsor = transfers.find((x) => x.orderId === order.id && x.role === "LEGION_SPONSOR")
        if (sponsor) {
          const p = planLegionOverrideRecovery({
            orderId: order.id,
            policy,
            paidCents: sponsor.amountCents,
            alreadyRecoveredCents: sponsor.reversedCents,
            chargedCents: order.totalCents,
            refundedCents: refundedSum + refund.amountCents,
            disputeLost: false,
            minReversalCents: 0,
          })
          if (p.reverseCents > 0) {
            sponsor.reversedCents += p.reverseCents
            reversals.push({ transferId: sponsor.id, refundId: refund.id, amountCents: p.reverseCents })
          }
        }
        done.add(refund.id)
        refundedSum += refund.amountCents
      }
    }
  }

  function retryCron() {
    const batch = pendingReversals.splice(0)
    for (const p of batch) {
      const t = transfers.find((x) => x.id === p.transferId)!
      tryReverse(p.refundId, t, Math.min(p.cents, t.amountCents - t.reversedCents), p.tries)
    }
  }

  // ---- 3. A hostile history.
  const steps = 6 + r.int(10)
  for (let s = 0; s < steps; s += 1) {
    const order = orders[r.int(orders.length)]!
    const roll = r.next()
    if (roll < 0.3) {
      const wanted = r.chance(0.5) ? null : 1 + r.int(order.totalCents)
      requestRefund(order, wanted, "supplier_mark_refunded")
      if (r.chance(0.4)) requestRefund(order, wanted, r.chance(0.5) ? "ship_sla_auto_cancel" : "supplier_mark_refunded")
    } else if (roll < 0.5) {
      releasePayouts(order)
    } else if (roll < 0.75) {
      deliverChargeRefunded()
      if (r.chance(0.3)) deliverChargeRefunded() // duplicated delivery
    } else if (roll < 0.85) {
      retryCron()
    } else if (refunds.length > 0 && r.chance(refundFailRate * 4)) {
      // A refund that fails BEFORE the webhook recorded it (#51: never recorded, never clawed back).
      const candidate = refunds.find((x) => x.status === "succeeded" && ![...recorded.values()].some((d) => d.has(x.id)))
      if (candidate) candidate.status = "failed"
    }
  }
  // Settle: every pending delivery and retry eventually happens.
  deliverChargeRefunded()
  for (let i = 0; i < 4; i += 1) retryCron()
  permanentFailures += pendingReversals.length

  // ---- 4. Books (what the engine records) and ground truth.
  const snapshots: OrderMoneySnapshot[] = []
  const keptByOrder: Record<string, number> = {}
  for (const order of orders) {
    const ordRefunds = refunds.filter((x) => x.orderId === order.id && x.status === "succeeded")
    const refunded = ordRefunds.reduce((s, x) => s + x.amountCents, 0)
    const ts = transfers.filter((x) => x.orderId === order.id)
    const netOut = ts.reduce((s, t) => s + t.amountCents - t.reversedCents, 0)
    keptByOrder[order.id] = order.totalCents - refunded - netOut
    const full = refunded >= order.totalCents - 1
    const unrecovered = ts.some((t) => t.role !== "LEGION_SPONSOR" && t.amountCents - t.reversedCents > 0)
    snapshots.push({
      orderId: order.id,
      status: full ? "refunded" : "delivered",
      paymentSettlementStatus: full ? (unrecovered ? "REFUND_PENDING_CLAWBACK" : "REFUNDED") : refunded > 0 ? "PARTIALLY_REFUNDED" : "PAID",
      payoutStatus: null,
      totalCents: order.totalCents,
      subtotalCents: order.totalCents,
      taxCents: 0,
      sellingPriceCents: order.totalCents,
      refunds: ordRefunds.map((x) => ({ amountCents: x.amountCents })),
      attempts: ts
        .filter((t) => t.role !== "LEGION_SPONSOR")
        .map((t) => ({ role: t.role, amountCents: t.scheduledCents, status: "SUCCESS", stripeTransferId: t.id })),
      ledger: [
        ...ts.map((t) => ({
          beneficiaryRole: t.role,
          entryType: t.role === "LEGION_SPONSOR" ? "LEGION_OVERRIDE" : "PAYOUT",
          amountCents: t.amountCents,
          stripeTransferId: t.id,
          payoutRail: "connect",
          createdAt: new Date(0),
        })),
        ...reversals
          .filter((v) => ts.some((t) => t.id === v.transferId))
          .map((v, i) => ({
            beneficiaryRole: ts.find((t) => t.id === v.transferId)!.role,
            entryType: "CLAWBACK",
            amountCents: v.amountCents,
            stripeTransferId: `trr_${v.transferId}_${i}`,
            payoutRail: "connect",
            // Old enough that a pending recovery counts as stuck: the simulator settled everything it could.
            createdAt: new Date(0),
          })),
      ],
      disputes: [],
    })
  }
  const diagnoses = snapshots.map((s) => diagnoseOrderMoney({ ...s, now: new Date(30 * 86_400_000) }))

  // ---- 5. Global invariants (Stripe truth).
  const chargeTotal = orders.reduce((s, o) => s + o.totalCents, 0)
  const refundedTotal = refunds.filter((x) => x.status === "succeeded").reduce((s, x) => s + x.amountCents, 0)
  if (refundedTotal > chargeTotal) violations.push(`charge over-refunded ${refundedTotal} > ${chargeTotal}`)
  for (const o of orders) {
    const ref = outstandingFor(o.id)
    if (ref > o.totalCents) violations.push(`${o.id} refunded ${ref} > its total ${o.totalCents} (taken from the other orders)`)
  }
  for (const t of transfers) {
    if (t.reversedCents > t.amountCents) violations.push(`${t.id} reversed ${t.reversedCents} > transferred ${t.amountCents}`)
    const perRefund = new Map<string, number>()
    for (const v of reversals.filter((x) => x.transferId === t.id)) perRefund.set(v.refundId, (perRefund.get(v.refundId) ?? 0) + v.amountCents)
    for (const [refundId, c] of perRefund) {
      const refund = refunds.find((x) => x.id === refundId)!
      if (refund.status !== "succeeded") violations.push(`${t.id} clawed back ${c} for refund ${refundId} that failed`)
    }
  }
  return {
    seed: opts.seed,
    orders,
    refunds,
    transfers,
    reversals,
    snapshots,
    diagnoses,
    keptByOrder,
    permanentFailures,
    violations,
  }
}
