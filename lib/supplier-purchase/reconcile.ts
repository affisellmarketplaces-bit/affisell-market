/**
 * Reconciliation of supplier-purchase claims that the code will never retry by itself (pure; the report and the
 * resolver scripts read and write through it). A claim needs a human when:
 *   - `uncertain`: a supplier call (or a payment) may have happened — check the supplier / Stripe;
 *   - `claimed` for longer than STUCK_AFTER_MS: a crash or a lost worker between claim and settle;
 *   - money left with it (`paidCents`) and it is not `placed`: paid, not (provably) ordered.
 */
export const STUCK_AFTER_MS = 15 * 60 * 1000

export type ClaimForReconcile = {
  id: string
  channel: string
  path: string
  status: string
  supplierOrderId: string | null
  paidCents: number | null
  paymentRef: string | null
  error: string | null
  updatedAt: Date | string
}

export type ClaimAnomaly = {
  id: string
  kind: "uncertain_paid" | "uncertain" | "stuck_claimed_paid" | "stuck_claimed"
  detail: string
  action: string
}

export function classifyClaim(c: ClaimForReconcile, now: Date = new Date()): ClaimAnomaly | null {
  const paid = c.paidCents != null
  const age = now.getTime() - new Date(c.updatedAt).getTime()
  const money = paid ? ` — ${c.paidCents} cents paid (${c.paymentRef ?? "?"})` : ""
  const look = `look up the order at ${c.channel} (reference / order id in the logs, path ${c.path})`
  if (c.status === "uncertain") {
    return {
      id: c.id,
      kind: paid ? "uncertain_paid" : "uncertain",
      detail: `${c.error ?? "uncertain"}${money}`,
      action: paid
        ? `${look}; order exists → resolve --as placed; no order → return the money (wallet credit / transfer reversal), then resolve --as refunded`
        : `${look}; order exists → resolve --as placed; no order → resolve --as rejected (re-claimable)`,
    }
  }
  if (c.status === "claimed" && age > STUCK_AFTER_MS) {
    return {
      id: c.id,
      kind: paid ? "stuck_claimed_paid" : "stuck_claimed",
      detail: `claimed ${Math.round(age / 60_000)} min ago, never settled${money}`,
      action: `${look}; same decisions as uncertain`,
    }
  }
  return null
}

export type Resolution = "placed" | "rejected" | "refunded"

/**
 * The one transition a human may apply (by the resolver, dry-run by default). Only from `claimed` / `uncertain`:
 *   placed   — the supplier order exists (its id is required);
 *   rejected — no order and NO money left (refused by the database otherwise);
 *   refunded — no order, the money was returned outside (wallet credited / transfer reversed): clears the payment so
 *              the order may be bought again.
 */
export const RESOLVE_SQL: Record<Resolution, string> = {
  placed: `UPDATE "SupplierPurchaseClaim" SET "status" = 'placed', "supplierOrderId" = $2, "error" = 'resolved_by_hand: ' || coalesce("error", ''), "updatedAt" = now()
WHERE "id" = $1 AND "status" IN ('claimed', 'uncertain')`,
  rejected: `UPDATE "SupplierPurchaseClaim" SET "status" = 'rejected', "error" = 'resolved_by_hand: ' || coalesce("error", ''), "updatedAt" = now()
WHERE "id" = $1 AND "status" IN ('claimed', 'uncertain') AND "paidCents" IS NULL`,
  refunded: `UPDATE "SupplierPurchaseClaim" SET "status" = 'rejected', "paidCents" = NULL,
  "error" = 'resolved_by_hand: refunded ' || coalesce("paymentRef", '') || ' ' || coalesce("paidCents"::text, '') || ' ' || coalesce("error", ''),
  "paymentRef" = NULL, "updatedAt" = now()
WHERE "id" = $1 AND "status" IN ('claimed', 'uncertain') AND "paidCents" IS NOT NULL`,
}

/**
 * The supplier PROVED the order exists (e.g. a signed AutoDS webhook echoing our id): an `uncertain` claim — or one
 * still `claimed` because the answer is in flight — becomes `placed` with the supplier's id. Idempotent (a second
 * delivery matches no row); never touches a `rejected` / `placed` claim; never re-opens anything for purchase.
 */
export const ATTACH_SUPPLIER_ORDER_SQL = `UPDATE "SupplierPurchaseClaim"
SET "status" = 'placed', "supplierOrderId" = $3, "error" = 'attached_by_supplier_event: ' || coalesce("error", ''), "updatedAt" = now()
WHERE "id" = $1 AND "channel" = $2 AND "status" IN ('uncertain', 'claimed')`

/**
 * C7 (A's alert + contract 02/12, claim-lifecycle invariant): a supplier order that appears for a key with NO blocking
 * claim (no row, or a `rejected` one — resolved "absent" by hand, or bought through a path without a claim) must block
 * every new purchase of that key, in the same transaction as the attach attempt.
 *   - no row → created with status $4: `placed` (+ the supplier id) when the order is still purchasable and carries no
 *     other supplier id; `uncertain` otherwise (closed / disputed / unpaid order, another id: a person decides);
 *   - `rejected` row → `uncertain` (blocking, human), never `placed`: an existing reservation is never promoted;
 *   - claimed / uncertain / placed rows are never touched (ATTACH handles in-flight ones; a different placed id is an
 *     alert). Idempotent: ON CONFLICT on the claim id; two identical events concurrently → one row, no error.
 * $1 key · $2 channel · $3 supplier order id · $4 'placed' | 'uncertain' · $5 reason text. RETURNING the final status.
 */
export const BLOCK_KEY_FROM_SUPPLIER_EVENT_SQL = `INSERT INTO "SupplierPurchaseClaim" ("id", "channel", "path", "status", "supplierOrderId", "attempts", "error", "createdAt", "updatedAt")
VALUES ($1, $2, 'supplier_event.no_reservation', $4, $3, 0, 'blocked_by_supplier_event: ' || $5, now(), now())
ON CONFLICT ("id") DO UPDATE SET "status" = 'uncertain', "supplierOrderId" = EXCLUDED."supplierOrderId", "channel" = EXCLUDED."channel",
  "token" = NULL, "error" = 'blocked_by_supplier_event (was rejected): ' || $5 || ' | ' || coalesce("SupplierPurchaseClaim"."error", ''), "updatedAt" = now()
WHERE "SupplierPurchaseClaim"."status" = 'rejected'
RETURNING "status"`

/** C7 status for a NEW blocking claim: `placed` only for a still-purchasable order with no other supplier id. Pure. */
export function c7NewClaimStatus(args: {
  orderFenceVerdict: string | null
  storedSupplierOrderId: string | null
  eventSupplierOrderId: string
}): { status: "placed" | "uncertain"; reason: string } {
  if (args.orderFenceVerdict) return { status: "uncertain", reason: `order_not_purchasable:${args.orderFenceVerdict}` }
  if (args.storedSupplierOrderId && args.storedSupplierOrderId !== args.eventSupplierOrderId)
    return { status: "uncertain", reason: `other_supplier_id:${args.storedSupplierOrderId}` }
  return { status: "placed", reason: "supplier order seen without a blocking reservation" }
}

export const ANOMALY_SQL = `SELECT "id", "channel", "path", "status", "supplierOrderId", "paidCents", "paymentRef", "error", "updatedAt"
FROM "SupplierPurchaseClaim" WHERE "status" IN ('claimed', 'uncertain') ORDER BY "updatedAt"`
