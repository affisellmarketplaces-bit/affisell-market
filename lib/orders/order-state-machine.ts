import { decideBlindTrackingWrite, decideMarketplaceShipmentWrite } from "@/lib/orders/fulfillment-transition"
import {
  DISPUTED_ORDER_STATUS,
  isOrderClosedForPayout,
  isOrderDisputed,
  settlementAfterSchedule,
  settlementAfterTransfersSucceeded,
  statusAfterPaymentConfirmed,
  statusWhenDisputeOpens,
  statusWhenDisputeReleased,
  type OrderStatusFacts,
} from "@/lib/orders/payment-state"

/**
 * ORDER → MONEY STATE MACHINE (marketplace `Order`, blind `BlindDropshipOrder`). Pure, no I/O.
 *
 * Why: `Order.status` / `paymentSettlementStatus` have ~40 writers (payment webhooks, refunds, disputes, cancellations,
 * five shipping paths, crons, routes). Each must know what the others closed; several did not (#68: a supplier
 * "shipped" re-opened a cancelled order). This module is the ONE answer to "event E happens to an order in state S:
 * what may be written?". It does not replace the existing helpers of `payment-state.ts` / `fulfillment-transition.ts`
 * — it COMPOSES them (and a test proves it decides exactly like them on every combination), and adds what no helper
 * states: which events may never happen in which state, and the guarantees that hold whatever the order of events.
 *
 * Guarantees (property-tested over random histories, `order-state-machine.test.ts`):
 *   G1 a closed order (refunded / cancelled status, or REFUNDED / REFUND_PENDING_CLAWBACK / CANCELLED settlement) is
 *      never re-opened, by any event;
 *   G2 an order never paid is never preparing / shipped / completed, and its settlement is never PAID / SETTLED;
 *   G3 the settlement never goes back from a refund state to PAID / SETTLED, nor from PARTIALLY_REFUNDED to PAID /
 *      SETTLED;
 *   G4 fulfilment events (preparing, shipped, delivered, confirmed) never change the settlement;
 *   G5 a refund that fails (#51) changes nothing — restoring is a person's decision;
 *   G6 every event is idempotent: applying it twice = once;
 *   G7 while a dispute is open, fulfilment never overwrites "disputed".
 *
 * Writers are migrated one by one (see the inventory test); nothing calls this yet in a write path.
 */

export type OrderEvent =
  | { type: "payment_confirmed" }
  | { type: "fulfilment_started" }
  | { type: "shipped" }
  | { type: "delivered" }
  | { type: "delivery_confirmed" }
  | { type: "transfers_settled" }
  | { type: "refund_partial" }
  | { type: "refund_full"; clawbackComplete: boolean }
  | { type: "clawback_completed" }
  | { type: "refund_failed" }
  | { type: "dispute_opened" }
  | { type: "dispute_won"; previousStatus?: string | null }
  | { type: "dispute_lost"; clawbackComplete: boolean }
  | { type: "cancelled" }

export type OrderState = OrderStatusFacts & {
  status: string
  paymentSettlementStatus: string
}

export type TransitionResult =
  | { outcome: "write"; next: OrderState; changed: string[] }
  | { outcome: "noop"; next: OrderState; reason: string }
  | { outcome: "refuse"; next: OrderState; reason: string; requiresHuman?: boolean }

const norm = (v: string | null | undefined) => (v ?? "").trim()
const lower = (v: string | null | undefined) => norm(v).toLowerCase()
const upper = (v: string | null | undefined) => norm(v).toUpperCase()

const UNPAID_STATUS = new Set(["", "pending", "pending_payment", "awaiting_payment", "payment_failed"])
const REFUND_SETTLEMENTS = new Set(["REFUNDED", "REFUND_PENDING_CLAWBACK"])

export function isClosed(s: Pick<OrderState, "status" | "paymentSettlementStatus">): boolean {
  return isOrderClosedForPayout(s)
}

/** Never paid = settlement PENDING (or empty) and a pre-payment status. */
export function isUnpaid(s: Pick<OrderState, "status" | "paymentSettlementStatus">): boolean {
  const settlement = upper(s.paymentSettlementStatus)
  return (settlement === "" || settlement === "PENDING") && UNPAID_STATUS.has(lower(s.status))
}

function result(prev: OrderState, patch: Partial<OrderState>): TransitionResult {
  const next = { ...prev, ...patch }
  const changed = (Object.keys(patch) as Array<keyof OrderState>).filter((k) => prev[k] !== next[k]).map(String)
  return changed.length === 0 ? { outcome: "noop", next: prev, reason: "already_in_state" } : { outcome: "write", next, changed }
}
const refuse = (prev: OrderState, reason: string, requiresHuman = false): TransitionResult => ({
  outcome: "refuse",
  next: prev,
  reason,
  ...(requiresHuman ? { requiresHuman: true } : {}),
})

export function transitionOrder(state: OrderState, event: OrderEvent): TransitionResult {
  const closed = isClosed(state)
  switch (event.type) {
    case "payment_confirmed": {
      if (closed) return refuse(state, "order_closed")
      return result(state, {
        status: statusAfterPaymentConfirmed(state.status),
        paymentSettlementStatus: settlementAfterSchedule(state.paymentSettlementStatus),
      })
    }
    case "fulfilment_started": {
      if (closed) return refuse(state, "order_closed")
      if (isUnpaid(state)) return refuse(state, "order_unpaid")
      if (isOrderDisputed(state)) return refuse(state, "dispute_open")
      const s = lower(state.status)
      if (s === "paid") return result(state, { status: "preparing" })
      if (s === "preparing") return { outcome: "noop", next: state, reason: "already_in_state" }
      return refuse(state, `not_awaiting_preparation:${s}`)
    }
    case "shipped":
    case "delivered": {
      // Stricter than the #68 helper on one point only: an EMPTY settlement counts as unpaid here (the column is
      // non-null, default PENDING, so this never happens with real rows — found by G2 on synthetic states).
      if (isUnpaid(state)) return refuse(state, "order_unpaid")
      const d = decideMarketplaceShipmentWrite(state)
      if (d.kind === "refuse") return refuse(state, d.reason, d.reason === "order_closed")
      if (d.kind === "keep_status") return { outcome: "noop", next: state, reason: "dispute_open" }
      // Both events write "shipped" (delivery is a date, `deliveredAt`, not a status) — the existing writers' contract.
      return result(state, { status: lower(state.status) === "completed" ? state.status : "shipped" })
    }
    case "delivery_confirmed": {
      if (closed) return refuse(state, "order_closed")
      if (isOrderDisputed(state)) return refuse(state, "dispute_open")
      const s = lower(state.status)
      if (s === "shipped" || s === "delivered") return result(state, { status: "completed" })
      if (s === "completed") return { outcome: "noop", next: state, reason: "already_in_state" }
      return refuse(state, `not_shipped:${s}`)
    }
    case "transfers_settled": {
      // Transfers only exist after a payment: settling an unpaid order is a contradiction (the existing helper would
      // write SETTLED on a PENDING settlement — never reached today, refused here).
      if (isUnpaid(state)) return refuse(state, "order_unpaid", true)
      return result(state, { paymentSettlementStatus: settlementAfterTransfersSucceeded(state.paymentSettlementStatus) })
    }
    case "refund_partial": {
      if (closed) return { outcome: "noop", next: state, reason: "order_closed" }
      if (isUnpaid(state)) return refuse(state, "order_unpaid", true)
      return result(state, { paymentSettlementStatus: "PARTIALLY_REFUNDED" })
    }
    case "refund_full":
    case "dispute_lost": {
      const settlement = upper(state.paymentSettlementStatus)
      if (settlement === "REFUNDED") return { outcome: "noop", next: state, reason: "already_refunded" }
      if (settlement === "CANCELLED") return { outcome: "noop", next: state, reason: "order_cancelled" }
      if (event.clawbackComplete) return result(state, { paymentSettlementStatus: "REFUNDED", status: "refunded" })
      // A pending clawback keeps its status until the cron completes it (stripe-dispute.ts / retry-pending-clawback).
      return result(state, { paymentSettlementStatus: "REFUND_PENDING_CLAWBACK" })
    }
    case "clawback_completed": {
      if (upper(state.paymentSettlementStatus) !== "REFUND_PENDING_CLAWBACK") {
        return upper(state.paymentSettlementStatus) === "REFUNDED"
          ? { outcome: "noop", next: state, reason: "already_refunded" }
          : refuse(state, "no_pending_clawback")
      }
      return result(state, { paymentSettlementStatus: "REFUNDED", status: "refunded" })
    }
    case "refund_failed":
      // #51: what was clawed back is NOT restored, the order is NOT re-opened — a person decides.
      return refuse(state, "refund_failed_review", true)
    case "dispute_opened": {
      // A dispute needs a charge. On a never-paid order it is a contradiction: writing "disputed" there would later be
      // "restored" as "paid" by dispute_won (statusBeforeDispute) — an unpaid order looking paid. Found by G2.
      if (isUnpaid(state)) return refuse(state, "order_unpaid", true)
      const next = statusWhenDisputeOpens(state)
      if (next === null) return { outcome: "noop", next: state, reason: closed ? "order_closed" : "already_disputed" }
      return result(state, { status: next })
    }
    case "dispute_won": {
      const next = statusWhenDisputeReleased(state, event.previousStatus)
      if (next === null) return { outcome: "noop", next: state, reason: "not_disputed" }
      return result(state, { status: next })
    }
    case "cancelled": {
      if (closed) return { outcome: "noop", next: state, reason: "order_closed" }
      if (isUnpaid(state)) return result(state, { status: "cancelled", paymentSettlementStatus: "CANCELLED" })
      // Paid: the cancellation is a refund request. Status "refunded" now (the payout-closing signal while the refund
      // webhook is on its way, exactly like notify-order-cancelled); the settlement is written by the refund webhook.
      return result(state, { status: "refunded" })
    }
  }
}

// ── Blind dropship ─────────────────────────────────────────────────────────────────────────────────────────────────

export type BlindEvent =
  | { type: "payment_confirmed" }
  | { type: "fulfilment_started" }
  | { type: "supplier_payment_blocked" }
  | { type: "fulfilment_failed" }
  | { type: "tracking_received" }
  | { type: "refund_full" }

/**
 * `BlindDropshipOrder.status` ∈ pending_payment | paid | fulfilling | shipped | failed | refunded | awaiting_manual_payment.
 * NOTE (cross-review #66, B4): today NO code writes "refunded" — `refund_full` is the target transition, not wired.
 */
export function transitionBlind(status: string, event: BlindEvent): TransitionResult & { nextStatus: string } {
  const s = lower(status)
  const st: OrderState = { status, paymentSettlementStatus: "" }
  const write = (to: string) =>
    s === to
      ? { outcome: "noop" as const, next: st, reason: "already_in_state", nextStatus: status }
      : { outcome: "write" as const, next: { ...st, status: to }, changed: ["status"], nextStatus: to }
  const no = (reason: string, requiresHuman = false) => ({ ...refuse(st, reason, requiresHuman), nextStatus: status })
  if (s === "refunded") return event.type === "refund_full" ? write("refunded") : no("order_closed", event.type === "tracking_received")
  switch (event.type) {
    case "payment_confirmed":
      return s === "pending_payment" ? write("paid") : s === "paid" ? write("paid") : no(`not_pending:${s}`)
    case "fulfilment_started":
      return s === "paid" || s === "fulfilling" ? write("fulfilling") : no(`not_paid:${s}`)
    case "supplier_payment_blocked":
      return s === "paid" || s === "awaiting_manual_payment" ? write("awaiting_manual_payment") : no(`not_paid:${s}`)
    case "fulfilment_failed":
      // A supplier not paid stays "awaiting_manual_payment" (blind-dropship-fulfill.ts keeps it).
      return s === "awaiting_manual_payment" ? write("awaiting_manual_payment") : s === "paid" || s === "fulfilling" || s === "failed" ? write("failed") : no(`not_fulfilling:${s}`)
    case "tracking_received": {
      const d = decideBlindTrackingWrite(status)
      return d.kind === "apply" ? write("shipped") : no(d.reason, s === "failed" || s === "awaiting_manual_payment")
    }
    case "refund_full":
      return s === "pending_payment" ? no("never_paid") : write("refunded")
  }
}

// ── Transition journal (replayable) ────────────────────────────────────────────────────────────────────────────────

export type TransitionRecord = {
  at: string
  source: string
  event: OrderEvent
  from: Pick<OrderState, "status" | "paymentSettlementStatus">
  to: Pick<OrderState, "status" | "paymentSettlementStatus">
}

/**
 * Replays a recorded history through the machine. Each record must start where the previous one ended and land where
 * the machine says; any record that does not is a write that bypassed (or contradicts) the machine. Deterministic:
 * the same journal always gives the same verdict — what the simulator (#65) and the radar (#58) consume.
 */
export function replayJournal(
  initial: OrderState,
  records: ReadonlyArray<TransitionRecord>,
): { final: OrderState; violations: Array<{ index: number; source: string; problem: string }> } {
  let state = initial
  const violations: Array<{ index: number; source: string; problem: string }> = []
  records.forEach((r, index) => {
    if (r.from.status !== state.status || r.from.paymentSettlementStatus !== state.paymentSettlementStatus) {
      violations.push({
        index,
        source: r.source,
        problem: `starts from ${r.from.status}/${r.from.paymentSettlementStatus} but the order was ${state.status}/${state.paymentSettlementStatus} (an unrecorded write happened)`,
      })
    }
    const t = transitionOrder({ ...state, ...r.from }, r.event)
    if (t.next.status !== r.to.status || t.next.paymentSettlementStatus !== r.to.paymentSettlementStatus) {
      violations.push({
        index,
        source: r.source,
        problem: `${r.event.type} wrote ${r.to.status}/${r.to.paymentSettlementStatus}; the machine ${t.outcome === "refuse" ? `refuses (${t.reason})` : `says ${t.next.status}/${t.next.paymentSettlementStatus}`}`,
      })
    }
    state = { ...state, ...r.to }
  })
  return { final: state, violations }
}

export { DISPUTED_ORDER_STATUS }
