import { ordersBlockingSupplierPurchase } from "@/lib/orders/order-write-guard"

/**
 * ORDER MONEY FENCE for supplier purchases. Pure (SQL text + verdicts), shared by the claim store and the reports.
 *
 * Why: the claim (`guard.server.ts`) guarantees "at most once per order", but it never looked at the ORDER: the batch
 * engine selects `status = 'paid'` orders, then claims, pays the supplier and places the order — possibly minutes later
 * in the BullMQ worker. A refund, a cancellation or a dispute landing in between did not stop anything: Affisell paid
 * the supplier and goods left for an order nobody pays for any more (and nothing reported it: the reconciliation only
 * looks at `claimed` / `uncertain` claims, a `placed` one on a refunded order is silent).
 *
 * The rule is NOT re-invented here: it is the order → money state machine's (`ordersBlockingSupplierPurchase`, session
 * A, #70–#73): a line is not bought when the machine refuses `fulfilment_started` for a MONEY reason (closed, never paid,
 * disputed). Lines further in the pipeline (preparing, shipped…) are not a money reason and pass.
 *
 * Where it is applied (guard.server.ts):
 *   1. CLAIM — the order rows are read `FOR SHARE` inside the claim transaction. A refund already committed → refused;
 *      a refund in flight → the claim WAITS for it, then sees the refunded row → refused; a refund that starts after →
 *      waits until the claim commits (it is never blocked longer than the claim transaction, a few ms).
 *   2. WALLET DEBIT — same `FOR SHARE` read inside the debit transaction: the money never leaves for a closed order.
 *   3. BEFORE AN IRREVERSIBLE CALL that cannot be inside a transaction (Stripe transfer, placement by a held claim in the
 *      worker): a plain read just before it. This narrows the window to the call itself; it cannot close it.
 *   4. AFTERWARDS — what can still slip through that last window (or a refund that lands after placement, which is the
 *      buyer's right) is REPORTED, never silent: `CLOSED_ORDER_PURCHASE_SQL` lists claims that bought or paid for an
 *      order that is now closed or disputed, with the action to take (cancel at the supplier, recover the payment).
 *
 * Keys other than `order:<Order.id>` (blind dropship `blind:…`, China agent `china:…`) are not fenced here: their
 * orders live in other tables with their own state rules (blind: `transitionBlind`).
 */
export const ORDER_KEY_PREFIX = "order:"

export function orderIdsOfPurchaseKeys(keys: readonly string[]): string[] {
  return [
    ...new Set(
      keys
        .filter((k) => k.startsWith(ORDER_KEY_PREFIX))
        .map((k) => k.slice(ORDER_KEY_PREFIX.length).trim())
        .filter(Boolean),
    ),
  ].sort()
}

export type FencedOrderRow = { id: string; status: string; paymentSettlementStatus: string }

export const ORDER_FENCE_SQL = {
  /** Inside a transaction: the rows cannot change (refund, cancel, dispute) until it ends. Sorted: stable lock order. */
  lock: `SELECT "id", "status", "paymentSettlementStatus"::text AS "paymentSettlementStatus" FROM "Order"
WHERE "id" = ANY($1::text[]) ORDER BY "id" FOR SHARE`,
  /** Outside a transaction: a check right before a call that cannot be part of one. */
  read: `SELECT "id", "status", "paymentSettlementStatus"::text AS "paymentSettlementStatus" FROM "Order"
WHERE "id" = ANY($1::text[])`,
} as const

/**
 * null = every order of the purchase may still be bought; otherwise the first refusal as `<reason>:<orderId>`
 * (`order_closed`, `order_unpaid`, `dispute_open`, `order_missing`). A missing row is a refusal (fail-closed).
 */
export function orderFenceVerdict(orderIds: readonly string[], rows: readonly FencedOrderRow[]): string | null {
  const byId = new Map(rows.map((r) => [r.id, r]))
  const missing = orderIds.find((id) => !byId.has(id))
  if (missing) return `order_missing:${missing}`
  const blocked = ordersBlockingSupplierPurchase(orderIds.map((id) => byId.get(id)!))
  return blocked.length > 0 ? `${blocked[0]!.reason}:${blocked[0]!.id}` : null
}

export const ORDER_NOT_PURCHASABLE = "order_not_purchasable"

/**
 * W6 — a grouped purchase (one SupplierFulfillmentOrder = N order lines) is refused WHOLE when ONE line is closed,
 * disputed or unpaid. The closed line belongs to the refund / dispute flow; its PAID siblings must not be left looking
 * "in progress" with nothing buying them. Returns the lines of the purchase that are still purchasable (present and not
 * blocked by the state machine): the caller sends them to the ops queue (MANUAL_REQUIRED), never re-buys them itself.
 */
export function purchasableLinesOfRefusedPurchase(orderIds: readonly string[], rows: readonly FencedOrderRow[]): string[] {
  const byId = new Map(rows.map((r) => [r.id, r]))
  const present = [...new Set(orderIds)].filter((id) => byId.has(id))
  const blocked = new Set(ordersBlockingSupplierPurchase(present.map((id) => byId.get(id)!)).map((b) => b.id))
  return present.filter((id) => !blocked.has(id)).sort()
}

/**
 * READ-ONLY report: a claim that BOUGHT (placed), may have bought (claimed / uncertain) or PAID for an order that is now
 * closed or disputed. Joined on the `order:` key; the verdict itself is decided in TypeScript by the same machine.
 */
export const CLOSED_ORDER_PURCHASE_SQL = `SELECT c."id", c."channel", c."status", c."supplierOrderId", c."paidCents", c."paymentRef",
  o."id" AS "orderId", o."status" AS "orderStatus", o."paymentSettlementStatus"::text AS "orderSettlement"
FROM "SupplierPurchaseClaim" c
JOIN "Order" o ON o."id" = substr(c."id", ${ORDER_KEY_PREFIX.length + 1})
WHERE c."id" LIKE '${ORDER_KEY_PREFIX}%' AND (c."status" <> 'rejected' OR c."paidCents" IS NOT NULL)`

export type ClosedOrderPurchaseRow = {
  id: string
  channel: string
  status: string
  supplierOrderId: string | null
  paidCents: number | null
  paymentRef: string | null
  orderId: string
  orderStatus: string
  orderSettlement: string
}

export type ClosedOrderPurchase = {
  id: string
  orderId: string
  reason: string
  kind: "placed_on_closed_order" | "paid_on_closed_order" | "in_flight_on_closed_order"
  action: string
}

export function classifyClosedOrderPurchase(r: ClosedOrderPurchaseRow): ClosedOrderPurchase | null {
  const verdict = orderFenceVerdict([r.orderId], [
    { id: r.orderId, status: r.orderStatus, paymentSettlementStatus: r.orderSettlement },
  ])
  if (!verdict) return null
  const reason = verdict.split(":")[0]!
  const money = r.paidCents != null ? ` — ${r.paidCents} cents paid (${r.paymentRef ?? "?"})` : ""
  if (r.status === "placed") {
    return {
      id: r.id,
      orderId: r.orderId,
      reason,
      kind: "placed_on_closed_order",
      action: `supplier order ${r.supplierOrderId ?? "?"} at ${r.channel} for an order now ${reason}${money}: cancel it at the supplier before it ships, or recover the goods / the payment`,
    }
  }
  return {
    id: r.id,
    orderId: r.orderId,
    reason,
    kind: r.paidCents != null ? "paid_on_closed_order" : "in_flight_on_closed_order",
    action: `claim ${r.status} at ${r.channel} for an order now ${reason}${money}: check whether a supplier order exists; cancel it / recover the payment, then resolve the claim`,
  }
}
