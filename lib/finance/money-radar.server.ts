import { diagnoseOrderMoney, type OrderMoneyDiagnosis } from "@/lib/finance/order-money-diagnosis"
import { loadOrderMoneySnapshots, type RawQueryable } from "@/lib/finance/money-invariants.server"

/** PENDING transfer legs' extra facts (error code, age, tries) for the diagnosis. READ-ONLY. */
export const MONEY_RADAR_PENDING_SQL = `SELECT "orderId", "role"::text AS "role", "errorCode", "createdAt", "attempts"
  FROM "TransferAttempt" WHERE "status" = 'PENDING' AND "orderId" = ANY($1::text[])`

/** Fulfilment facts for the "goods shipped on a closed order" rule. READ-ONLY. */
export const MONEY_RADAR_SHIPMENT_SQL = `SELECT "id" AS "orderId", "shippedAt", "trackingNumber"
  FROM "Order" WHERE "id" = ANY($1::text[]) AND ("shippedAt" IS NOT NULL OR "trackingNumber" IS NOT NULL)`

/**
 * Loads every order that touched money since `since` (same loader and SQL as the money-invariants report) and returns
 * one diagnosis per order. READ-ONLY: only SELECTs, run it on a read-only session (the report script does).
 */
export async function runMoneyRadar(
  db: RawQueryable,
  args: { since: Date; now: Date; onlyOrderId?: string; pageSize?: number },
): Promise<OrderMoneyDiagnosis[]> {
  const out: OrderMoneyDiagnosis[] = []
  let afterId: string | undefined
  for (;;) {
    const page = await loadOrderMoneySnapshots(db, { since: args.since, afterId, limit: args.pageSize ?? 500 })
    const ids = page.snapshots.map((s) => s.orderId)
    const details = ids.length
      ? await db.$queryRawUnsafe<
          Array<{ orderId: string; role: string; errorCode: string | null; createdAt: Date | string; attempts: number }>
        >(MONEY_RADAR_PENDING_SQL, ids)
      : []
    const shipments = ids.length
      ? await db.$queryRawUnsafe<Array<{ orderId: string; shippedAt: Date | string | null; trackingNumber: string | null }>>(
          MONEY_RADAR_SHIPMENT_SQL,
          ids,
        )
      : []
    for (const s of page.snapshots) {
      if (args.onlyOrderId && s.orderId !== args.onlyOrderId) continue
      const attemptDetails = details
        .filter((d) => d.orderId === s.orderId)
        .map((d) => ({ role: d.role, errorCode: d.errorCode, createdAt: new Date(d.createdAt), attempts: Number(d.attempts) }))
      const sh = shipments.find((x) => x.orderId === s.orderId)
      const shipment = sh
        ? { shippedAt: sh.shippedAt ? new Date(sh.shippedAt) : null, trackingNumber: sh.trackingNumber }
        : undefined
      out.push(diagnoseOrderMoney({ ...s, attemptDetails, shipment, now: args.now }))
    }
    if (!page.nextAfterId) break
    afterId = page.nextAfterId
  }
  return out
}
