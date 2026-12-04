import { DISPUTED_ORDER_STATUS, isOrderClosedForPayout, type OrderPaymentSnapshot } from "@/lib/orders/payment-state"

/**
 * Fulfilment events (a supplier says "shipped" / "delivered") against the order's MONEY state. Pure.
 *
 * A shipment is a fact about the parcel, not about the payment: it must never re-open an order that the money side
 * closed, nor make an unpaid order look paid. `Order.status` is one of the two signals that close an order for payouts
 * (`isOrderClosedForPayout`: status refunded / cancelled, or settlement REFUNDED / REFUND_PENDING_CLAWBACK / CANCELLED).
 * Between a cancellation (status "refunded" written at once) and the `charge.refunded` webhook (settlement written
 * later), the status is the ONLY closing signal — a supplier webhook that overwrote it with "shipped" re-opened the
 * order: its pending transfers became releasable, and if the refund then failed, nothing closed it again.
 */

export type ShipmentWriteDecision =
  /** Normal case: status "shipped", shippedAt, fulfilment status, buyer notification. */
  | { kind: "apply" }
  /** Dispute open: record the shipment facts but keep the status that says "disputed". */
  | { kind: "keep_status"; reason: "dispute_open" }
  /** Money went back / order cancelled: store the tracking number only, alert a person (goods left anyway). */
  | { kind: "refuse"; reason: "order_closed" | "order_unpaid" }

const UNPAID_STATUSES = new Set(["", "pending", "pending_payment", "awaiting_payment", "payment_failed"])

export function decideMarketplaceShipmentWrite(order: OrderPaymentSnapshot): ShipmentWriteDecision {
  if (isOrderClosedForPayout(order)) return { kind: "refuse", reason: "order_closed" }
  const status = (order.status ?? "").trim().toLowerCase()
  const settlement = (order.paymentSettlementStatus ?? "").trim().toUpperCase()
  // Unpaid only when BOTH say so (legacy rows may carry PENDING with a post-payment status: those are left alone).
  if (settlement === "PENDING" && UNPAID_STATUSES.has(status)) return { kind: "refuse", reason: "order_unpaid" }
  if (status === DISPUTED_ORDER_STATUS) return { kind: "keep_status", reason: "dispute_open" }
  return { kind: "apply" }
}

/**
 * Blind-dropship tracking push (`/api/webhooks/supplier/tracking`, session B's #66) — the same rule as an ALLOW-list.
 * `BlindDropshipOrder.status` ∈ pending_payment | paid | fulfilling | shipped | failed | refunded |
 * awaiting_manual_payment. Only an order whose payment is confirmed and whose supplier order exists may become
 * "shipped": `paid`, `fulfilling`, `shipped` (a carrier change). Everything else is refused, including:
 *   - `failed`: the payout code BLOCKS failed orders (`isBlindPayoutBlocked`); "shipped" would lift that block;
 *   - `awaiting_manual_payment`: the supplier has NOT been paid by Affisell; "shipped" would erase the only state that
 *     says a manual supplier payment is owed (ops would never pay it, or would pay it twice once the ledger payout runs);
 *   - any unknown / future status (fail closed).
 * Offered as a contract for #66, which refuses pending_payment / refunded / cancelled only.
 */
const BLIND_SHIPPABLE = new Set(["paid", "fulfilling", "shipped"])

export function decideBlindTrackingWrite(
  status: string | null | undefined,
): { kind: "apply" } | { kind: "refuse"; reason: string } {
  const s = (status ?? "").trim().toLowerCase()
  return BLIND_SHIPPABLE.has(s) ? { kind: "apply" } : { kind: "refuse", reason: s ? `status_${s}` : "status_missing" }
}
