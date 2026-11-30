import type Stripe from "stripe"

/**
 * 7-day grace period on a failed renewal (owner decision, 2026-11-30).
 *
 * A subscription whose renewal payment failed is `past_due` at Stripe while Stripe retries the card (Smart Retries /
 * the retry schedule configured in the Stripe dashboard). Until now the plan (Pro, Radar, Growth) was removed at the
 * FIRST failure, cutting off customers whose card was only temporarily declined. Now:
 *
 *   active / trialing                       → entitled
 *   past_due, unpaid invoice < 7 days old   → entitled ("grace"), the customer is asked to pay
 *   past_due, unpaid invoice ≥ 7 days old   → NOT entitled ("grace_expired"): paid features suspended
 *   unpaid                                  → NOT entitled (non-payment, Stripe gave up retrying)
 *   canceled                                → NOT entitled, with WHY: voluntary / non-payment / dispute
 *   incomplete, incomplete_expired, paused  → NOT entitled
 *
 * The grace clock is read FROM STRIPE (the unpaid invoice's creation time), never stored here: no migration, and every
 * delivery — late, duplicated, out of order — and the periodic sweep compute the same answer from the same facts.
 * A refund never appears here on purpose: refunding an invoice does not change the subscription's status, so it does not
 * change access (ending access is a cancellation, a separate action).
 *
 * Pure. `nowMs` is injected for tests.
 */
export const SUBSCRIPTION_GRACE_DAYS = 7
export const SUBSCRIPTION_GRACE_MS = SUBSCRIPTION_GRACE_DAYS * 24 * 60 * 60 * 1000

export type EntitlementReason =
  | "active"
  | "trialing"
  | "grace"
  | "grace_expired"
  | "grace_unknown_start"
  | "unpaid"
  | "canceled_voluntary"
  | "canceled_nonpayment"
  | "canceled_dispute"
  | "canceled_other"
  | "incomplete"
  | "incomplete_expired"
  | "paused"
  | "gone"

export type Entitlement = {
  entitled: boolean
  reason: EntitlementReason
  /** Set while in grace (and when it has just expired): when paid features stop / stopped. */
  graceEndsAtMs?: number
}

/** The unpaid invoice that put the subscription in `past_due`, when Stripe expanded it. */
export function unpaidInvoiceOf(sub: Stripe.Subscription): Stripe.Invoice | null {
  const inv = sub.latest_invoice
  if (!inv || typeof inv === "string") return null
  return inv.status === "open" || inv.status === "uncollectible" ? inv : null
}

/** Start of the grace period: when the unpaid renewal invoice was created (seconds at Stripe). */
export function graceStartMs(sub: Stripe.Subscription): number | null {
  const inv = unpaidInvoiceOf(sub)
  if (!inv || typeof inv.created !== "number" || !Number.isFinite(inv.created)) return null
  return inv.created * 1000
}

export function entitlementFor(sub: Stripe.Subscription | null, nowMs: number = Date.now()): Entitlement {
  if (!sub) return { entitled: false, reason: "gone" }
  switch (sub.status) {
    case "active":
      return { entitled: true, reason: "active" }
    case "trialing":
      return { entitled: true, reason: "trialing" }
    case "past_due": {
      const start = graceStartMs(sub)
      // Without the invoice we cannot date the failure: no grace (the pre-grace rule) rather than an open-ended one.
      if (start === null) return { entitled: false, reason: "grace_unknown_start" }
      const graceEndsAtMs = start + SUBSCRIPTION_GRACE_MS
      return nowMs < graceEndsAtMs
        ? { entitled: true, reason: "grace", graceEndsAtMs }
        : { entitled: false, reason: "grace_expired", graceEndsAtMs }
    }
    case "unpaid":
      return { entitled: false, reason: "unpaid" }
    case "canceled": {
      const why = sub.cancellation_details?.reason ?? null
      if (why === "cancellation_requested") return { entitled: false, reason: "canceled_voluntary" }
      if (why === "payment_failed") return { entitled: false, reason: "canceled_nonpayment" }
      if (why === "payment_disputed") return { entitled: false, reason: "canceled_dispute" }
      return { entitled: false, reason: "canceled_other" }
    }
    case "incomplete":
      return { entitled: false, reason: "incomplete" }
    case "incomplete_expired":
      return { entitled: false, reason: "incomplete_expired" }
    case "paused":
      return { entitled: false, reason: "paused" }
    default:
      return { entitled: false, reason: "canceled_other" }
  }
}

/** Whether a removal is caused by non-payment (→ the "paid features suspended" notice), not by a choice or a dispute. */
export function isNonPaymentRemoval(reason: EntitlementReason): boolean {
  return reason === "grace_expired" || reason === "unpaid" || reason === "canceled_nonpayment"
}

/**
 * The plan sync functions grant on `active` / `trialing` only (their own status check). During grace the subscription
 * is `past_due`, so they are given a copy whose status says "entitled" — the decision was taken above, from Stripe's
 * real state; nothing else in the object changes.
 */
export function asEntitledForSync(sub: Stripe.Subscription): Stripe.Subscription {
  return sub.status === "past_due" ? ({ ...sub, status: "active" } as Stripe.Subscription) : sub
}

/** Renewal invoice of a subscription (API ≥ 2025: `parent.subscription_details.subscription`). */
export function subscriptionIdOfInvoice(invoice: Stripe.Invoice): string | null {
  const parent = invoice.parent
  if (parent?.type !== "subscription_details") return null
  const s = parent.subscription_details?.subscription
  return typeof s === "string" ? s : (s?.id ?? null)
}

/**
 * Who may SUSPEND for an expired grace (`SUBSCRIPTION_GRACE_SWEEP`, read per request):
 *   report (DEFAULT) — decide, log and report what would be suspended; never remove a plan for an expired grace.
 *   apply            — suspend (sweep and webhooks alike). Owner decision required before switching it on.
 *   off              — the sweep does nothing; webhooks still never suspend for an expired grace.
 * Anything other than exactly "apply" or "off" is "report" (fail safe: a typo never suspends anyone).
 * This governs ONLY grace-based suspensions (`grace_expired`, `grace_unknown_start`): an `unpaid` subscription or one
 * Stripe cancelled (voluntarily, for non-payment, for a dispute) is removed as before.
 */
export type GraceEnforcementMode = "apply" | "report" | "off"

export function graceEnforcementMode(raw: string | undefined): GraceEnforcementMode {
  return raw === "apply" || raw === "off" ? raw : "report"
}

/** Removals the grace period itself decides — the only ones `report` / `off` hold back. */
export function isGraceSuspension(reason: EntitlementReason): boolean {
  return reason === "grace_expired" || reason === "grace_unknown_start"
}

export type GraceReportRow = {
  subscriptionId: string
  reason: EntitlementReason
  /** Unpaid invoice creation (start of the grace) and end of the grace, ISO; null when undatable. */
  graceStart: string | null
  graceEnd: string | null
  /** Days since the grace started (1 decimal); null when undatable. */
  ageDays: number | null
  /** Whether `apply` would suspend it now. */
  wouldSuspend: boolean
}

/** Pure report line for one `past_due` subscription — no customer data, only the subscription id and dates. */
export function graceReportRow(sub: Stripe.Subscription, nowMs: number): GraceReportRow {
  const ent = entitlementFor(sub, nowMs)
  const start = graceStartMs(sub)
  return {
    subscriptionId: sub.id,
    reason: ent.reason,
    graceStart: start === null ? null : new Date(start).toISOString(),
    graceEnd: start === null ? null : new Date(start + SUBSCRIPTION_GRACE_MS).toISOString(),
    ageDays: start === null ? null : Math.round(((nowMs - start) / 86_400_000) * 10) / 10,
    wouldSuspend: !ent.entitled && isGraceSuspension(ent.reason),
  }
}
