/**
 * AutoDS fulfilment progression — pure (no Prisma client, no next/server): used by `apply-tracking-update.ts` and by
 * the real-PostgreSQL proof `scripts/sql/test-autods-progress-race.ts`.
 */
import type { Prisma } from "@prisma/client"

/**
 * How far an order has gone: DELIVERED > SHIPPED > any stage before shipment (PROCESSING, ORDERED, FAILED…).
 * AutoDS — like any webhook sender — retries and does not guarantee delivery order: a late "SHIPPED" after "DELIVERED"
 * put the order back to SHIPPED, a late "FAILED" after "SHIPPED" put a shipped order back in the ops MANUAL_REQUIRED
 * queue (risk of a manual re-purchase). Complements the guarded shipment writer (money state, first-shipment claim).
 */
export function autodsProgressRank(status: string | null | undefined): number {
  const s = (status ?? "").trim().toUpperCase()
  if (!s) return 0
  if (s === "DELIVERED") return 3
  if (s === "SHIPPED") return 2
  return 1
}

export function currentProgressRank(order: { autodsStatus: string | null; fulfillmentStatus: string | null }): number {
  const f = (order.fulfillmentStatus ?? "").toUpperCase()
  return Math.max(autodsProgressRank(order.autodsStatus), f === "DELIVERED" ? 3 : f === "SHIPPED" ? 2 : 0)
}

/**
 * The same rule as a DATABASE condition for session A's writer (`writeOrderShipment` `progressGuard`, #73): added to
 * every statement it issues, so two events of different stages processed at the same time cannot move the order
 * backwards — the late one's statement re-evaluates this condition after the other one commits and writes nothing
 * (outcome `stale`). `fulfillmentStatus` is a non-null enum, so `notIn` never silently excludes a NULL row.
 * DELIVERED (top rank) needs no guard.
 */
export function autodsProgressGuard(nextStatus: string): Prisma.OrderWhereInput | undefined {
  const rank = autodsProgressRank(nextStatus)
  if (rank >= 3) return undefined
  return { fulfillmentStatus: { notIn: rank === 2 ? ["DELIVERED"] : ["SHIPPED", "DELIVERED"] } }
}
