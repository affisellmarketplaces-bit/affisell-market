/**
 * READ-ONLY RECONCILIATION — the checks (pure: SQL text + row → finding). Session B, 02/12/2026.
 *
 * It DETECTS, explains and PROPOSES; it never repairs. Every proposed action needs a person's authorisation
 * (`authorization`). Sources already proven elsewhere are REUSED, not re-implemented:
 *   - money (payout ledger ↔ refunds ↔ disputes): `evaluateOrderMoneyInvariants` (lib/finance), mapped by the engine;
 *   - inbox / outbox health: `diagnoseReliability` (lib/reliability/diagnose.ts), mapped by the engine.
 * The checks below cover what nothing checked yet:
 *   - order status ↔ payment settlement (each closing signal without the other);
 *   - refunds recorded ↔ settlement;
 *   - Stripe webhooks that failed and that Stripe has stopped retrying;
 *   - supplier-purchase claims ↔ orders (when the claim table exists — #35 / #76);
 * and, once session A's journal exists (step 5), transitions ↔ outbox (contract only, see the engine).
 *
 * Closed / active vocabularies mirror `isOrderClosedForPayout` (lib/orders/payment-state.ts) — keep in sync.
 */
export type ReconcileSeverity = "critical" | "high" | "medium" | "low" | "info"

export type ReconcileFinding = {
  code: string
  domain: "money" | "order_payment" | "refund" | "webhook" | "supplier_purchase" | "delivery" | "engine"
  severity: ReconcileSeverity
  /** Identifiers only (order id, claim id, webhook id…) — never personal data. */
  refs: Record<string, string>
  explanation: string
  /** What the database says now. */
  observed: string
  /** What it should say if everything had gone through. */
  expected: string
  proposedAction: string
  /** Every action is PROPOSED: who may authorise it. Nothing is applied by this engine. */
  authorization: "owner" | "ops"
}

export const SEVERITY_RANK: Record<ReconcileSeverity, number> = { critical: 0, high: 1, medium: 2, low: 3, info: 4 }

export const CLOSED_STATUSES = ["refunded", "cancelled", "canceled"] as const
export const CLOSED_SETTLEMENTS = ["REFUNDED", "REFUND_PENDING_CLAWBACK", "CANCELLED"] as const
/** Statuses under which fulfilment may still move goods or money forward. */
export const ACTIVE_STATUSES = ["paid", "preparing", "fulfilling", "shipped", "delivered"] as const

const list = (xs: readonly string[]) => xs.map((x) => `'${x}'`).join(", ")

/** Grace before a missing second signal is an anomaly (the refund webhook lands after the cancellation). */
export const SETTLEMENT_LAG_MS = 60 * 60_000
/** Stripe retries a failed webhook for up to 3 days; after that, nothing will deliver it again. */
export const STRIPE_RETRY_WINDOW_MS = 3 * 24 * 3600_000
export const CLAIM_UNCERTAIN_ALERT_MS = 2 * 3600_000

export const RECONCILE_SQL = {
  statusClosedSettlementOpen: `SELECT o."id", o."status", o."paymentSettlementStatus"::text AS "settlement", o."updatedAt"
FROM "Order" o
WHERE lower(btrim(o."status")) IN (${list(CLOSED_STATUSES)})
  AND o."paymentSettlementStatus"::text NOT IN (${list(CLOSED_SETTLEMENTS)}, 'PENDING')
  AND o."updatedAt" < $1 AND o."createdAt" >= $2
ORDER BY o."updatedAt" LIMIT 500`,
  settlementClosedStatusOpen: `SELECT o."id", o."status", o."paymentSettlementStatus"::text AS "settlement", o."updatedAt"
FROM "Order" o
WHERE o."paymentSettlementStatus"::text IN (${list(CLOSED_SETTLEMENTS)})
  AND lower(btrim(o."status")) IN (${list(ACTIVE_STATUSES)})
  AND o."createdAt" >= $1
ORDER BY o."updatedAt" LIMIT 500`,
  refundedWithoutRecord: `SELECT o."id", o."paymentSettlementStatus"::text AS "settlement"
FROM "Order" o
WHERE o."paymentSettlementStatus"::text = 'REFUNDED' AND o."createdAt" >= $1
  AND NOT EXISTS (SELECT 1 FROM "OrderStripeRefund" r WHERE r."orderId" = o."id")
ORDER BY o."updatedAt" LIMIT 500`,
  fullyRefundedSettlementOpen: `SELECT o."id", o."paymentSettlementStatus"::text AS "settlement", o."totalCents",
  sum(r."amountCents")::bigint AS "refundedCents"
FROM "Order" o JOIN "OrderStripeRefund" r ON r."orderId" = o."id"
WHERE o."createdAt" >= $1 AND o."totalCents" IS NOT NULL AND o."totalCents" > 0
  AND o."paymentSettlementStatus"::text NOT IN (${list(CLOSED_SETTLEMENTS)})
GROUP BY o."id", o."paymentSettlementStatus", o."totalCents"
HAVING sum(r."amountCents") >= o."totalCents"
LIMIT 500`,
  stripeWebhookFailed: `SELECT w."id", w."orderId", w."status", w."createdAt"
FROM "ProcessedWebhook" w
WHERE w."status" = 'failed' AND w."createdAt" < $1 AND w."createdAt" >= $2
ORDER BY w."createdAt" LIMIT 500`,
  tableExists: `SELECT to_regclass($1) IS NOT NULL AS "exists"`,
  claimsOnClosedOrders: `SELECT c."id", c."channel", c."status", c."supplierOrderId", c."paidCents",
  o."id" AS "orderId", o."status" AS "orderStatus", o."paymentSettlementStatus"::text AS "settlement"
FROM "SupplierPurchaseClaim" c JOIN "Order" o ON o."id" = substr(c."id", 7)
WHERE c."id" LIKE 'order:%' AND (c."status" <> 'rejected' OR c."paidCents" IS NOT NULL)
  AND (lower(btrim(o."status")) IN (${list(CLOSED_STATUSES)}) OR o."paymentSettlementStatus"::text IN (${list(CLOSED_SETTLEMENTS)}))
LIMIT 500`,
  claimsUncertainOld: `SELECT c."id", c."channel", c."status", c."updatedAt", left(c."error", 80) AS "error"
FROM "SupplierPurchaseClaim" c
WHERE c."status" IN ('uncertain', 'claimed') AND c."updatedAt" < $1
ORDER BY c."updatedAt" LIMIT 500`,
} as const

type Row = Record<string, unknown>
const s = (v: unknown) => (v === null || v === undefined ? "" : String(v))
const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : "")

export function findingStatusClosedSettlementOpen(r: Row): ReconcileFinding {
  return {
    code: "status_closed_settlement_open",
    domain: "order_payment",
    severity: "medium",
    refs: { orderId: s(r.id) },
    explanation:
      "The order was closed (refunded / cancelled) but its payment settlement still says the money is held. The refund webhook (charge.refunded) may have been missed, or the refund failed at Stripe.",
    observed: `status=${s(r.status)}, settlement=${s(r.settlement)} since ${iso(r.updatedAt)}`,
    expected: "settlement REFUNDED / REFUND_PENDING_CLAWBACK / CANCELLED",
    proposedAction:
      "Check the charge at Stripe (read-only). Refund present → replay the missed webhook (stripe-webhook-replay). Absent → decide whether to refund; never edit the settlement by hand.",
    authorization: "ops",
  }
}

export function findingSettlementClosedStatusOpen(r: Row): ReconcileFinding {
  return {
    code: "settlement_closed_status_open",
    domain: "order_payment",
    severity: "high",
    refs: { orderId: s(r.id) },
    explanation:
      "The money was refunded or cancelled, but the order still looks active: a writer that reads only the status could still ship goods or pay out for it (the guarded writers refuse it).",
    observed: `status=${s(r.status)}, settlement=${s(r.settlement)}`,
    expected: "status refunded / cancelled (or a dispute status)",
    proposedAction:
      "Stop any fulfilment for this order; if goods left, recall them. Correct the status through the order state machine (event refund_succeeded / cancelled), never by a raw update.",
    authorization: "ops",
  }
}

export function findingRefundedWithoutRecord(r: Row): ReconcileFinding {
  return {
    code: "refunded_without_refund_record",
    domain: "refund",
    severity: "medium",
    refs: { orderId: s(r.id) },
    explanation:
      "The settlement says REFUNDED but no Stripe refund is recorded for the order: the ledger cannot justify the amount returned (accounting proof missing), or the settlement was written by a path that skipped the record.",
    observed: "settlement=REFUNDED, 0 OrderStripeRefund rows",
    expected: "≥ 1 OrderStripeRefund row whose amounts explain the refund",
    proposedAction: "List the charge's refunds at Stripe (read-only) and record the missing one through the refund webhook replay.",
    authorization: "ops",
  }
}

export function findingFullyRefundedSettlementOpen(r: Row): ReconcileFinding {
  return {
    code: "fully_refunded_settlement_open",
    domain: "refund",
    severity: "high",
    refs: { orderId: s(r.id) },
    explanation:
      "Recorded refunds cover the whole charge, yet the settlement still says the money is held: payouts may still be scheduled for money that was returned to the buyer.",
    observed: `refunded ${s(r.refundedCents)} cents ≥ total ${s(r.totalCents)} cents, settlement=${s(r.settlement)}`,
    expected: "settlement REFUNDED (or REFUND_PENDING_CLAWBACK if a payout already left)",
    proposedAction:
      "Run the payout preflight before any payout cycle; apply the refund transition through the state machine; claw back any payout already made.",
    authorization: "owner",
  }
}

export function findingStripeWebhookFailed(r: Row): ReconcileFinding {
  return {
    code: "stripe_webhook_failed_unretried",
    domain: "webhook",
    severity: "high",
    refs: { webhookId: s(r.id), ...(r.orderId ? { orderId: s(r.orderId) } : {}) },
    explanation:
      "A Stripe event failed in our handler more than 3 days ago: Stripe has stopped retrying, so nothing will deliver it again. Its effect (payment, refund, dispute) is missing.",
    observed: `ProcessedWebhook ${s(r.id)} status=failed since ${iso(r.createdAt)}`,
    expected: "status processed",
    proposedAction: "Fix the cause, then replay the event from Stripe's copy (stripe-webhook-replay, idempotent on the event id).",
    authorization: "ops",
  }
}

export function findingClaimOnClosedOrder(r: Row): ReconcileFinding {
  const paid = r.paidCents !== null && r.paidCents !== undefined
  const placed = s(r.status) === "placed"
  return {
    code: placed ? "supplier_order_on_closed_order" : paid ? "supplier_paid_on_closed_order" : "supplier_purchase_in_flight_on_closed_order",
    domain: "supplier_purchase",
    severity: paid ? "critical" : placed ? "high" : "medium",
    refs: { claimId: s(r.id), orderId: s(r.orderId), ...(r.supplierOrderId ? { supplierOrderId: s(r.supplierOrderId) } : {}) },
    explanation:
      "A supplier purchase exists (or may exist) for an order that is now refunded or cancelled: goods may ship to a buyer who got their money back, and the supplier may have been paid.",
    observed: `claim ${s(r.status)} at ${s(r.channel)}${paid ? `, ${s(r.paidCents)} cents paid` : ""}; order ${s(r.orderStatus)} / ${s(r.settlement)}`,
    expected: "no supplier purchase on a closed order, or a cancelled / refunded one",
    proposedAction: "Cancel at the supplier before it ships; recover the supplier payment; then resolve the claim (resolve:supplier-purchase-claim).",
    authorization: paid ? "owner" : "ops",
  }
}

export function findingClaimUncertainOld(r: Row): ReconcileFinding {
  return {
    code: s(r.status) === "claimed" ? "supplier_purchase_stuck_in_flight" : "supplier_purchase_uncertain",
    domain: "supplier_purchase",
    severity: "medium",
    refs: { claimId: s(r.id) },
    explanation:
      "We do not know whether the supplier created this order (timeout / ambiguous answer, or a crash during the call). It is never re-sent automatically; a person must find out.",
    observed: `claim ${s(r.status)} at ${s(r.channel)} since ${iso(r.updatedAt)}${r.error ? ` (${s(r.error)})` : ""}`,
    expected: "placed (with the supplier id) or rejected (proved absent)",
    proposedAction: "Search the supplier by OUR order id; found → record its id; absent twice 30 min apart → resolve as rejected.",
    authorization: "ops",
  }
}

/** Most severe first, then by code and first ref — stable output for diffs between two runs. */
export function sortFindings(fs: ReconcileFinding[]): ReconcileFinding[] {
  return [...fs].sort(
    (a, b) =>
      SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
      a.code.localeCompare(b.code) ||
      Object.values(a.refs).join().localeCompare(Object.values(b.refs).join()),
  )
}

/** 0 clean · 1 medium / low / info only · 2 at least one critical / high · (3 = engine error, set by the script). */
export function reconcileExitCode(fs: readonly ReconcileFinding[]): 0 | 1 | 2 {
  if (fs.some((f) => f.severity === "critical" || f.severity === "high")) return 2
  return fs.length > 0 ? 1 : 0
}
