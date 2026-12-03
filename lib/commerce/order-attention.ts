import type { OrderAttention } from "@/lib/commerce/buyer-order-situation"

/**
 * Backend side of C's contract C2 (`attention`, docs/design/COMMERCE-CONTINUITY-2026-12.md §4), closing DIV-4: a paid
 * line that the system could not buy automatically (W6 sibling of a refunded line, AutoDS pre-call refusal, uncertain
 * supplier answer) is NEVER invisible to the shopper. Pure, buyer-safe: it maps internal states to ONE word and
 * leaks no internal code, supplier, reason or amount.
 *
 *   supplier_check  ← order still paid / preparing, no tracking yet, AND
 *                      fulfillmentStatus = MANUAL_REQUIRED (a person must act — W6, pre-call, ops queue)
 *                      or autodsStatus ∈ {UNCERTAIN, FAILED} (supplier answer unknown / refused, a person decides)
 *   null            ← everything else (closed, shipped, delivered, normal waiting).
 * `refund_in_progress` is NOT derived here: when a refund counts as "in progress" for the shopper is a money-wording
 * decision of A and C (left open on purpose).
 */
export function orderAttentionFromFacts(o: {
  status: string
  trackingNumber: string | null
  deliveredAt: Date | string | null
  fulfillmentStatus: string | null
  autodsStatus: string | null
}): OrderAttention {
  const status = o.status.trim().toLowerCase()
  if (status !== "paid" && status !== "preparing") return null
  if (o.trackingNumber || o.deliveredAt) return null
  if ((o.fulfillmentStatus ?? "").toUpperCase() === "MANUAL_REQUIRED") return "supplier_check"
  if (["UNCERTAIN", "FAILED"].includes((o.autodsStatus ?? "").toUpperCase())) return "supplier_check"
  return null
}
