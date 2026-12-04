/**
 * Pending payouts report (03/12/2026) — what the transfer job would look at on its next runs, BEFORE anyone merges a
 * change that makes it run more often (F2 in the founder dossier). Pure aggregation over rows read by
 * `scripts/report-pending-payouts.ts` in a server-enforced read-only session.
 *
 * Output = counts and amounts only, per role / currency / order state / error code / age, plus the beneficiaries as
 * Stripe connected-account ids (acct_…) with their totals — no names, no e-mails, no addresses. "Would be considered
 * for payment" is NOT "would be paid": the job still re-checks each leg at Stripe (delivery, return window, dispute,
 * refunds, existing transfers) before paying; this report only shows the exposure.
 */
import type { FulfillmentStatus } from "@prisma/client"

import { evaluateTransferReleaseForRole } from "@/lib/order-transfer-gating"

export const TRANSFER_MAX_ATTEMPTS = 3

export type PendingPayoutRow = {
  role: string
  amountCents: number
  reversedAmountCents: number
  destination: string
  attempts: number
  errorCode: string | null
  createdAt: Date
  orderStatus: string
  settlement: string
  payoutStatus: string
  currency: string
  /**
   * Order facts read for the SAME release gate as the payout job (`evaluateTransferReleaseForRole`). Optional: a row
   * without them is reported under `release: "unknown"` (older callers / tests).
   */
  gate?: {
    usesAffisellAutoBuy: boolean
    shippedAt: Date | null
    trackingNumber: string | null
    deliveredAt: Date | null
    deliveryConfirmedAt: Date | null
    deliveryConfirmedBy: string | null
    payoutEligibleAt: Date | null
    fulfillmentStatus: string
    autoBuyLogStatus: string | null
    supplierJobStatuses: string[]
    returnStatuses: string[]
  }
}

export type OrderStateClass = "closed_refunded_or_cancelled" | "disputed" | "awaiting_delivery" | "delivered_or_shipped" | "other"

const CLOSED = new Set(["refunded", "cancelled", "canceled", "REFUNDED", "CANCELLED"])

export function orderStateClass(r: Pick<PendingPayoutRow, "orderStatus" | "settlement">): OrderStateClass {
  const s = r.orderStatus.trim()
  if (CLOSED.has(s) || r.settlement === "REFUNDED" || r.settlement === "REFUND_PENDING_CLAWBACK") return "closed_refunded_or_cancelled"
  if (s === "disputed") return "disputed"
  if (s === "paid" || s === "preparing" || s === "PENDING") return "awaiting_delivery"
  if (s === "shipped" || s === "delivered" || s === "completed") return "delivered_or_shipped"
  return "other"
}

type Bucket = { count: number; amountCents: number }
const add = (m: Record<string, Bucket>, k: string, cents: number) => {
  m[k] ??= { count: 0, amountCents: 0 }
  m[k].count++
  m[k].amountCents += cents
}

export type PendingPayoutsReport = {
  generatedAt: string
  pending: Bucket
  /** Rows the job still picks (attempts < max). */
  pickable: Bucket
  exhausted: Bucket
  byRole: Record<string, Bucket>
  byCurrency: Record<string, Bucket>
  byOrderState: Record<OrderStateClass, Bucket>
  byErrorCode: Record<string, Bucket>
  byAge: Record<"<7d" | "7-30d" | "30-90d" | ">90d", Bucket>
  /**
   * What the payout job's release gate says TODAY for each pickable leg: `release_now` = would be sent to Stripe on
   * the next run (Stripe still re-checks); otherwise the gate's phase:reason. Same function as the job.
   */
  byReleaseGate: Record<string, Bucket>
  beneficiaries: { count: number; top: Array<{ destination: string; legs: number; amountCents: number }> }
}

export function buildPendingPayoutsReport(rows: PendingPayoutRow[], now: Date, topN = 20): PendingPayoutsReport {
  const r: PendingPayoutsReport = {
    generatedAt: now.toISOString(),
    pending: { count: 0, amountCents: 0 },
    pickable: { count: 0, amountCents: 0 },
    exhausted: { count: 0, amountCents: 0 },
    byRole: {},
    byCurrency: {},
    byOrderState: {
      closed_refunded_or_cancelled: { count: 0, amountCents: 0 },
      disputed: { count: 0, amountCents: 0 },
      awaiting_delivery: { count: 0, amountCents: 0 },
      delivered_or_shipped: { count: 0, amountCents: 0 },
      other: { count: 0, amountCents: 0 },
    },
    byErrorCode: {},
    byAge: { "<7d": { count: 0, amountCents: 0 }, "7-30d": { count: 0, amountCents: 0 }, "30-90d": { count: 0, amountCents: 0 }, ">90d": { count: 0, amountCents: 0 } },
    byReleaseGate: {},
    beneficiaries: { count: 0, top: [] },
  }
  const perDest = new Map<string, { legs: number; amountCents: number }>()
  const day = 24 * 3600 * 1000
  for (const row of rows) {
    const cents = Math.max(0, row.amountCents - row.reversedAmountCents)
    r.pending.count++
    r.pending.amountCents += cents
    const bucket = row.attempts < TRANSFER_MAX_ATTEMPTS ? r.pickable : r.exhausted
    bucket.count++
    bucket.amountCents += cents
    add(r.byRole, row.role, cents)
    add(r.byCurrency, (row.currency || "EUR").toUpperCase(), cents)
    const cls = orderStateClass(row)
    r.byOrderState[cls].count++
    r.byOrderState[cls].amountCents += cents
    add(r.byErrorCode, row.errorCode?.split(":")[0] || "(none)", cents)
    const age = now.getTime() - row.createdAt.getTime()
    const ageKey = age < 7 * day ? "<7d" : age < 30 * day ? "7-30d" : age < 90 * day ? "30-90d" : ">90d"
    r.byAge[ageKey].count++
    r.byAge[ageKey].amountCents += cents
    if (row.attempts < TRANSFER_MAX_ATTEMPTS) add(r.byReleaseGate, releaseGateKey(row, now), cents)
    const d = perDest.get(row.destination) ?? { legs: 0, amountCents: 0 }
    d.legs++
    d.amountCents += cents
    perDest.set(row.destination, d)
  }
  r.beneficiaries.count = perDest.size
  r.beneficiaries.top = [...perDest.entries()]
    .map(([destination, v]) => ({ destination: maskDestination(destination), ...v }))
    .sort((a, b) => b.amountCents - a.amountCents)
    .slice(0, topN)
  return r
}

/** The payout job's own release gate, applied to one leg: "release_now" or "<phase>:<reason>". */
export function releaseGateKey(row: PendingPayoutRow, now: Date): string {
  if (!row.gate) return "unknown"
  if (row.role !== "SUPPLIER" && row.role !== "AFFILIATE") return `unknown_role:${row.role}`
  const v = evaluateTransferReleaseForRole(
    row.role,
    {
      status: row.orderStatus,
      usesAffisellAutoBuy: row.gate.usesAffisellAutoBuy,
      shippedAt: row.gate.shippedAt,
      trackingNumber: row.gate.trackingNumber,
      deliveredAt: row.gate.deliveredAt,
      deliveryConfirmedAt: row.gate.deliveryConfirmedAt,
      deliveryConfirmedBy: row.gate.deliveryConfirmedBy,
      payoutEligibleAt: row.gate.payoutEligibleAt,
      fulfillmentStatus: row.gate.fulfillmentStatus as FulfillmentStatus,
      autoBuyLogStatus: row.gate.autoBuyLogStatus,
      supplierJobStatuses: row.gate.supplierJobStatuses,
      returns: row.gate.returnStatuses.map((status) => ({ status })),
    },
    now,
  )
  return v.eligible ? "release_now" : `${v.phase}:${v.reason}`
}

/** Only Stripe account ids are printed (acct_…); anything else is reduced to its kind. */
export function maskDestination(d: string): string {
  return /^acct_[A-Za-z0-9]+$/.test(d) ? d : d ? "(non-Stripe destination)" : "(empty)"
}

export function formatPendingPayoutsReport(r: PendingPayoutsReport): string {
  const eur = (c: number) => (c / 100).toFixed(2)
  const b = (x: Bucket) => `${x.count} leg(s), ${eur(x.amountCents)}`
  const lines = [
    `[report:pending-payouts] ${r.generatedAt} (read-only)`,
    `pending: ${b(r.pending)} · still picked by the job: ${b(r.pickable)} · attempts exhausted: ${b(r.exhausted)}`,
    `by role: ${Object.entries(r.byRole).map(([k, v]) => `${k} ${b(v)}`).join(" · ") || "—"}`,
    `by currency: ${Object.entries(r.byCurrency).map(([k, v]) => `${k} ${b(v)}`).join(" · ") || "—"}`,
    `by order state: ${Object.entries(r.byOrderState).filter(([, v]) => v.count).map(([k, v]) => `${k} ${b(v)}`).join(" · ") || "—"}`,
    `by last error code: ${Object.entries(r.byErrorCode).map(([k, v]) => `${k} ${b(v)}`).join(" · ") || "—"}`,
    `by age: ${Object.entries(r.byAge).filter(([, v]) => v.count).map(([k, v]) => `${k} ${b(v)}`).join(" · ") || "—"}`,
    `release gate today (same check as the job): ${Object.entries(r.byReleaseGate).sort((a, b) => b[1].amountCents - a[1].amountCents).map(([k, v]) => `${k} ${b(v)}`).join(" · ") || "—"}`,
    `beneficiaries (Stripe accounts): ${r.beneficiaries.count}`,
    ...r.beneficiaries.top.map((t) => `  ${t.destination}  ${t.legs} leg(s)  ${eur(t.amountCents)}`),
    "Note: amounts in each order's currency (net of reversals). 'Picked' is not 'paid': each leg is re-checked at Stripe before payment.",
  ]
  return lines.join("\n")
}
