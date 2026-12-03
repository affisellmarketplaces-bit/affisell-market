/**
 * R12 follow-up (03/12/2026): a Ship Pulse auto-cancel CLAIMS the order (`autoCancelledAt`) before asking Stripe for
 * the refund. If that refund failed (Stripe down, timeout, rate limit), the order stayed cancelled, the buyer was told
 * the refund was on its way — and nothing ever retried it: the claim excludes the order from every later run.
 *
 * This sweep retries those refunds through the normal pipeline, which is safe to repeat: the Stripe idempotency key
 * covers 24 h and, beyond that, `initiateMarketplaceOrderRefund` asks Stripe first whether a refund for this order
 * already exists (recorded, never repeated). Bounded: orders auto-cancelled in the last 7 days, at most
 * `SHIP_SLA_REFUND_RETRY_PER_RUN` per run, at most `SHIP_SLA_REFUND_MAX_RETRIES` attempts per order; permanent errors
 * (no charge at all) are never retried. What is still unrefunded after 24 h goes to a person (daily ops digest).
 */
export const SHIP_SLA_REFUND_RETRY_PER_RUN = 10
export const SHIP_SLA_REFUND_MAX_RETRIES = 12
export const SHIP_SLA_REFUND_RETRY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000
/** Leave the in-flight auto-cancel alone (it claims first, refunds a moment later). */
export const SHIP_SLA_REFUND_RETRY_MIN_AGE_MS = 15 * 60 * 1000
export const SHIP_SLA_REFUND_ESCALATE_AFTER_MS = 24 * 60 * 60 * 1000

const PERMANENT_ERRORS = ["no_stripe_charge", "order_not_found"]

export type ShipSlaRefundCandidate = {
  id: string
  autoCancelledAt: Date
  fulfillmentErrors: unknown
}

type ShipSlaErrorEntry = {
  source?: string
  refunded?: boolean
  refundError?: string | null
  refundRetries?: number
  lastRefundRetryAt?: string
  [k: string]: unknown
}

/** The Ship Pulse entry the auto-cancel wrote (first entry whose source is ship_sla_auto_cancel). */
export function shipSlaEntry(fulfillmentErrors: unknown): ShipSlaErrorEntry | null {
  if (!Array.isArray(fulfillmentErrors)) return null
  const e = fulfillmentErrors.find((x) => x && typeof x === "object" && (x as ShipSlaErrorEntry).source === "ship_sla_auto_cancel")
  return (e as ShipSlaErrorEntry) ?? null
}

export type RefundRetryVerdict = "retry" | "skip_refunded" | "skip_permanent" | "skip_exhausted" | "skip_not_ship_sla" | "skip_too_recent"

/** Pure: may this auto-cancelled, still-unrefunded order be retried now? */
export function refundRetryVerdict(c: ShipSlaRefundCandidate, now: Date): RefundRetryVerdict {
  if (now.getTime() - c.autoCancelledAt.getTime() < SHIP_SLA_REFUND_RETRY_MIN_AGE_MS) return "skip_too_recent"
  const e = shipSlaEntry(c.fulfillmentErrors)
  if (!e) return "skip_not_ship_sla"
  if (e.refunded === true) return "skip_refunded"
  const err = String(e.refundError ?? "")
  if (PERMANENT_ERRORS.some((p) => err.startsWith(p))) return "skip_permanent"
  if ((e.refundRetries ?? 0) >= SHIP_SLA_REFUND_MAX_RETRIES) return "skip_exhausted"
  return "retry"
}

export type ShipSlaRefundRetryDeps = {
  /** Auto-cancelled in [now − window, now], still awaiting shipment status, not refunded per the ledger. */
  findCandidates(windowStart: Date): Promise<ShipSlaRefundCandidate[]>
  refund(orderId: string): Promise<{ ok: boolean; stripeRefundId?: string; error?: string }>
  saveAttempt(orderId: string, fulfillmentErrors: unknown): Promise<void>
}

export type ShipSlaRefundRetryResult = {
  retried: number
  recovered: string[]
  stillFailing: string[]
  /** Unrefunded more than 24 h after the auto-cancel (or retries exhausted / permanent error): a person must act. */
  escalate: string[]
}

export async function retryFailedShipSlaRefunds(now: Date, deps: ShipSlaRefundRetryDeps): Promise<ShipSlaRefundRetryResult> {
  const candidates = await deps.findCandidates(new Date(now.getTime() - SHIP_SLA_REFUND_RETRY_WINDOW_MS))
  const out: ShipSlaRefundRetryResult = { retried: 0, recovered: [], stillFailing: [], escalate: [] }
  for (const c of candidates) {
    const verdict = refundRetryVerdict(c, now)
    const old = now.getTime() - c.autoCancelledAt.getTime() > SHIP_SLA_REFUND_ESCALATE_AFTER_MS
    if (verdict === "skip_permanent" || verdict === "skip_exhausted") {
      out.escalate.push(c.id)
      continue
    }
    if (verdict !== "retry") continue
    if (out.retried >= SHIP_SLA_REFUND_RETRY_PER_RUN) {
      if (old) out.escalate.push(c.id)
      continue
    }
    out.retried++
    let r: { ok: boolean; stripeRefundId?: string; error?: string }
    try {
      r = await deps.refund(c.id)
    } catch (e) {
      r = { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
    const entries = Array.isArray(c.fulfillmentErrors) ? [...(c.fulfillmentErrors as ShipSlaErrorEntry[])] : []
    const i = entries.findIndex((x) => x && x.source === "ship_sla_auto_cancel")
    const prev = entries[i] ?? { source: "ship_sla_auto_cancel" }
    const next: ShipSlaErrorEntry = {
      ...prev,
      refunded: r.ok,
      stripeRefundId: r.stripeRefundId ?? (prev.stripeRefundId as string | null | undefined) ?? null,
      refundError: r.ok ? null : (r.error ?? "unknown"),
      refundRetries: (prev.refundRetries ?? 0) + 1,
      lastRefundRetryAt: now.toISOString(),
    }
    if (i >= 0) entries[i] = next
    else entries.push(next)
    await deps.saveAttempt(c.id, entries)
    if (r.ok) out.recovered.push(c.id)
    else {
      out.stillFailing.push(c.id)
      if (old) out.escalate.push(c.id)
    }
  }
  return out
}
