/**
 * Supplier purchase claim — FORMAL lifecycle (session A, money invariants). Pure specification: it does not replace
 * the guard (`guard.server.ts`, session B), it states what every implementation (guard, AutoDS orphan attach,
 * reconcilers, future multi-supplier adapters) must respect, and `lib/__tests__/claim-lifecycle.test.ts` checks it
 * over random event histories, including EXPIRY (a claim that never settles) and LATE supplier answers.
 *
 * Identifiers that must never be confused (one per role):
 *   - `orderId`            : the Affisell `Order.id` (what the buyer paid for);
 *   - `claimKey`           : what is bought, e.g. `order:<orderId>`, `blind:<orderId>:<supplierId>` — the reservation;
 *   - `claimToken`         : the holder of ONE attempt on that key (a new claim of a re-claimable key gets a new token);
 *   - `supplierIdempotencyKey` : what the SUPPLIER deduplicates on (e.g. AutoDS `sell_site_order_id`, AliExpress
 *                            out-order id) — derived from the claimKey, stable across attempts of the same key;
 *   - `supplierOrderId`    : the supplier's own reference, a FACT reported by the supplier;
 *   - `outboxCorrelationId`: the event-bus correlation (session B's Outbox/Inbox), never used as an idempotency key.
 */

export type ClaimStatus = "none" | "claimed" | "placed" | "rejected" | "uncertain"

export type ClaimState = {
  status: ClaimStatus
  /** Money left Affisell for this claim (wallet debit / Connect transfer). Never cleared automatically. */
  paid: boolean
  supplierOrderId: string | null
  /** Ops must look (duplicate purchase suspected, late placement after a rejection, expiry…). */
  needsHuman: boolean
  attempts: number
}

export type ClaimEvent =
  | { type: "claim" }
  | { type: "paid" }
  | { type: "supplier_placed"; supplierOrderId: string }
  | { type: "supplier_rejected" }
  | { type: "send_failed_unknown" }
  /** No settlement within the deadline (crash mid-send, worker killed). */
  | { type: "expired" }
  /** A supplier answer arriving AFTER the claim left `claimed` (webhook, poll, reconciler). */
  | { type: "late_placed"; supplierOrderId: string }
  | { type: "late_rejected" }
  /** A person, with proof from the supplier, closes an uncertain claim. */
  | { type: "human_resolved"; as: "placed" | "rejected"; supplierOrderId?: string }

export const INITIAL_CLAIM: ClaimState = { status: "none", paid: false, supplierOrderId: null, needsHuman: false, attempts: 0 }

export type ClaimDecision = { accepted: boolean; next: ClaimState; reason: string }

const flag = (s: ClaimState, reason: string): ClaimDecision => ({ accepted: true, next: { ...s, needsHuman: true }, reason })
const keep = (s: ClaimState, reason: string): ClaimDecision => ({ accepted: false, next: s, reason })
const to = (s: ClaimState, patch: Partial<ClaimState>, reason = "ok"): ClaimDecision => ({ accepted: true, next: { ...s, ...patch }, reason })

/**
 * May a NEW purchase attempt start on this key? Only "never claimed" or "rejected with no money gone" — and never while
 * a question is open (needsHuman), e.g. a supplier order that showed up without a claim of ours.
 */
export function isReclaimable(s: ClaimState): boolean {
  if (s.needsHuman) return false
  return s.status === "none" || (s.status === "rejected" && !s.paid)
}

export function transitionClaim(s: ClaimState, e: ClaimEvent): ClaimDecision {
  switch (e.type) {
    case "claim":
      return isReclaimable(s) ? to(s, { status: "claimed", attempts: s.attempts + 1, supplierOrderId: null }) : keep(s, `not_reclaimable:${s.status}`)
    case "paid":
      return s.status === "claimed" ? to(s, { paid: true }) : keep(s, `payment_outside_claim:${s.status}`)
    case "supplier_placed":
      return s.status === "claimed" ? to(s, { status: "placed", supplierOrderId: e.supplierOrderId }) : keep(s, `answer_outside_claim:${s.status}`)
    case "supplier_rejected":
      // A rejection after money left is not a clean "no": money must be recovered first.
      return s.status === "claimed" ? to(s, { status: s.paid ? "uncertain" : "rejected" }) : keep(s, `answer_outside_claim:${s.status}`)
    case "send_failed_unknown":
      return s.status === "claimed" ? to(s, { status: "uncertain" }) : keep(s, `answer_outside_claim:${s.status}`)
    case "expired":
      // EXPIRY NEVER RELEASES A KEY: a claim that never settled may have reached the supplier → uncertain + human.
      return s.status === "claimed" ? to(s, { status: "uncertain", needsHuman: true }, "expired_in_flight") : keep(s, "nothing_to_expire")
    case "late_placed":
      if (s.status === "uncertain" || s.status === "claimed") return to(s, { status: "placed", supplierOrderId: e.supplierOrderId }, "attached")
      if (s.status === "placed") {
        return s.supplierOrderId === e.supplierOrderId ? keep(s, "duplicate_answer") : flag(s, "second_supplier_order") // two orders at the supplier
      }
      // Placed AFTER we recorded a rejection: the key may have been re-bought → duplicate purchase suspected.
      if (s.status === "rejected") return flag({ ...s }, "placed_after_rejection")
      return flag(s, "placed_without_claim")
    case "late_rejected":
      // Late "no" never re-opens the key by itself: an uncertain claim stays uncertain until a person decides.
      return s.status === "placed" ? flag(s, "rejected_after_placement") : keep(s, `late_rejection_ignored:${s.status}`)
    case "human_resolved":
      if (s.status !== "uncertain" && !s.needsHuman) return keep(s, "nothing_to_resolve")
      if (e.as === "rejected" && s.paid) return keep(s, "paid_claim_cannot_be_rejected") // recover the money first
      return to(s, { status: e.as, supplierOrderId: e.as === "placed" ? (e.supplierOrderId ?? s.supplierOrderId) : null, needsHuman: false }, "resolved")
  }
}

/**
 * Invariants checked after every event of every history (claim-lifecycle.test.ts):
 *   C1 a key with money gone is never re-claimable (no second purchase paid twice);
 *   C2 expiry never makes a key re-claimable;
 *   C3 `placed` always carries a supplier order id;
 *   C4 a second supplier order / a placement after a rejection is never silent (needsHuman);
 *   C5 only `rejected` with no money and no open question is re-claimable;
 *   C6 `paid` never goes back to false;
 *   C7 a supplier order that appeared without a claim of ours blocks any new purchase of the key.
 */
export function claimInvariantViolations(prev: ClaimState, event: ClaimEvent, d: ClaimDecision): string[] {
  const out: string[] = []
  const n = d.next
  if (n.paid && isReclaimable(n)) out.push("C1_paid_reclaimable")
  if (event.type === "expired" && prev.status === "claimed" && isReclaimable(n)) out.push("C2_expiry_released")
  if (n.status === "placed" && !n.supplierOrderId) out.push("C3_placed_without_id")
  if ((d.reason === "second_supplier_order" || d.reason === "placed_after_rejection") && !n.needsHuman) out.push("C4_silent_duplicate")
  if (isReclaimable(n) && (n.needsHuman || !(n.status === "none" || (n.status === "rejected" && !n.paid)))) out.push("C5")
  // C7: a supplier order that appeared without our claim blocks any new purchase of that key.
  if (d.reason === "placed_without_claim" && isReclaimable(n)) out.push("C7_unclaimed_order_reclaimable")
  if (prev.paid && !n.paid) out.push("C6_paid_cleared")
  return out
}
