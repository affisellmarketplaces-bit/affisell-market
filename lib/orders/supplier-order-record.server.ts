import type { Prisma } from "@prisma/client"

import { ordersBlockingSupplierPurchase, whereOrderMayRecordSupplierOrder } from "@/lib/orders/order-write-guard"

/**
 * State machine step 4 — ONE way to record "the supplier order is placed" on a marketplace `Order` (AliExpress DS
 * fulfil, auto-buy, its dry run). Replaces three unconditional `order.update({ status: "fulfilling" })`.
 *
 * The external purchase cannot be locked (it happens at the supplier, before this write). What CAN be decided is what
 * the order becomes afterwards, in the statement itself:
 *   1. still purchasable and not further along → status "fulfilling" + the facts (`fulfilling`);
 *   2. otherwise the goods were still bought: the supplier order id is a FACT and is kept (only where none, or the same,
 *      is stored — never replacing another purchase), but the status is NOT touched:
 *        - the order is closed / never paid / disputed (a refund landed during the purchase, or a replay of an old
 *          purchase on a refunded order) → `order_closed`: callers alert a person (cancel at the supplier / recover);
 *        - it is open but already further along (shipped, delivered…) → `status_kept` (a late replay, nothing lost).
 *
 * `db` is the Prisma client or a transaction client.
 */
export type SupplierOrderRecordOutcome =
  | { kind: "fulfilling" }
  | { kind: "status_kept"; supplierOrderIdKept: boolean }
  | { kind: "order_closed"; reason: "order_closed" | "order_unpaid" | "dispute_open"; supplierOrderIdKept: boolean }

type Db = {
  order: {
    updateMany(args: Prisma.OrderUpdateManyArgs): Promise<{ count: number }>
    findUnique(args: {
      where: { id: string }
      select: { status: true; paymentSettlementStatus: true }
    }): Promise<{ status: string; paymentSettlementStatus: string } | null>
  }
}

export async function recordSupplierOrderPlaced(
  db: Db,
  input: {
    orderId: string
    supplierOrderId: string
    /** Facts written with the status (dates, fulfilment status, wholesale snapshot…). Never `status`. */
    facts: Omit<Prisma.OrderUpdateManyMutationInput, "status" | "paymentSettlementStatus" | "supplierOrderId">
  },
): Promise<SupplierOrderRecordOutcome> {
  const { orderId, supplierOrderId } = input
  const moved = await db.order.updateMany({
    where: whereOrderMayRecordSupplierOrder(orderId),
    data: { ...input.facts, supplierOrderId, status: "fulfilling" },
  })
  if (moved.count > 0) return { kind: "fulfilling" }

  const kept = await db.order.updateMany({
    where: { id: orderId, OR: [{ supplierOrderId: null }, { supplierOrderId }] },
    data: { supplierOrderId },
  })
  const now = await db.order.findUnique({ where: { id: orderId }, select: { status: true, paymentSettlementStatus: true } })
  const blocked = now ? ordersBlockingSupplierPurchase([{ id: orderId, ...now }])[0] : undefined
  if (blocked) return { kind: "order_closed", reason: blocked.reason, supplierOrderIdKept: kept.count > 0 }
  return { kind: "status_kept", supplierOrderIdKept: kept.count > 0 }
}

/** Ops message when goods were bought for an order nobody pays for any more. */
export function supplierOrderOnClosedOrderAlert(path: string, orderId: string, supplierOrderId: string, reason: string): string {
  return (
    `⚠️ [${path}] supplier order ${supplierOrderId} placed for order ${orderId}, which is ${reason}: status NOT changed. ` +
    "Cancel it at the supplier (or recover the goods) — nothing else will."
  )
}
