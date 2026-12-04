/**
 * READ-ONLY report of the payouts waiting in the transfer queue (TransferAttempt PENDING), before anything makes the
 * payout job run more often (founder dossier, F2).
 *
 *   DATABASE_URL='<url>' npm run report:pending-payouts -- [--json] [--top 20]
 *
 * Database: SELECT only, in a server-enforced read-only session (default_transaction_read_only=on); the URL is passed
 * explicitly (.env files are never read). No Stripe call, no secret printed. Output: counts and amounts per role,
 * currency, order state, last error code and age, and beneficiaries as Stripe account ids (acct_…) — no personal data.
 * Exit: 0 report printed · 3 usage / connection error.
 */
import { buildPendingPayoutsReport, formatPendingPayoutsReport, type PendingPayoutRow } from "../lib/finance/pending-payouts-report"
import { withReadOnlySession } from "./prisma-explicit-db.mjs"

async function main(): Promise<number> {
  const argv = process.argv.slice(2)
  const url = process.env.DATABASE_URL?.trim()
  if (!url) {
    console.error("[report:pending-payouts] DATABASE_URL is required (pass it explicitly; .env files are not read).")
    return 3
  }
  const topIdx = argv.indexOf("--top")
  const top = topIdx >= 0 ? Number(argv[topIdx + 1]) : 20
  const { PrismaClient } = await import("@prisma/client")
  const client = new PrismaClient({ datasources: { db: { url: withReadOnlySession(url) } }, log: [] })
  try {
    const rows = await client.$queryRaw<
      Array<
        Omit<PendingPayoutRow, "amountCents" | "reversedAmountCents" | "attempts" | "gate"> & {
          amountCents: number | bigint
          reversedAmountCents: number | bigint
          attempts: number | bigint
          usesAffisellAutoBuy: boolean | null
          shippedAt: Date | null
          trackingNumber: string | null
          deliveredAt: Date | null
          deliveryConfirmedAt: Date | null
          deliveryConfirmedBy: string | null
          payoutEligibleAt: Date | null
          fulfillmentStatus: string
          autoBuyLogStatus: string | null
          supplierJobStatuses: string[] | null
          returnStatuses: string[] | null
        }
      >
    >`
      SELECT ta."role"::text AS "role", ta."amountCents", ta."reversedAmountCents", ta."destination", ta."attempts",
             ta."errorCode", ta."createdAt", o."status" AS "orderStatus", o."paymentSettlementStatus"::text AS "settlement",
             o."payoutStatus", o."currency",
             o."usesAffisellAutoBuy", o."shippedAt", o."trackingNumber", o."deliveredAt", o."deliveryConfirmedAt",
             o."deliveryConfirmedBy", o."payoutEligibleAt", o."fulfillmentStatus"::text AS "fulfillmentStatus",
             (SELECT fl."status"::text FROM "FulfillmentLog" fl WHERE fl."orderId" = o."id") AS "autoBuyLogStatus",
             COALESCE((SELECT array_agg(sfo."status"::text) FROM "SupplierFulfillmentOrderLine" l
                       JOIN "SupplierFulfillmentOrder" sfo ON sfo."id" = l."supplierFulfillmentOrderId"
                       WHERE l."orderId" = o."id"), ARRAY[]::text[]) AS "supplierJobStatuses",
             COALESCE((SELECT array_agg(r."status") FROM "OrderReturn" r WHERE r."orderId" = o."id"), ARRAY[]::text[]) AS "returnStatuses"
      FROM "TransferAttempt" ta
      JOIN "Order" o ON o."id" = ta."orderId"
      WHERE ta."status" = 'PENDING'`
    const report = buildPendingPayoutsReport(
      rows.map((r) => ({
        ...r,
        amountCents: Number(r.amountCents),
        reversedAmountCents: Number(r.reversedAmountCents),
        attempts: Number(r.attempts),
        gate: {
          usesAffisellAutoBuy: Boolean(r.usesAffisellAutoBuy),
          shippedAt: r.shippedAt,
          trackingNumber: r.trackingNumber,
          deliveredAt: r.deliveredAt,
          deliveryConfirmedAt: r.deliveryConfirmedAt,
          deliveryConfirmedBy: r.deliveryConfirmedBy,
          payoutEligibleAt: r.payoutEligibleAt,
          fulfillmentStatus: r.fulfillmentStatus,
          autoBuyLogStatus: r.autoBuyLogStatus,
          supplierJobStatuses: r.supplierJobStatuses ?? [],
          returnStatuses: r.returnStatuses ?? [],
        },
      })),
      new Date(),
      Number.isFinite(top) && top > 0 ? top : 20,
    )
    console.log(argv.includes("--json") ? JSON.stringify(report, null, 2) : formatPendingPayoutsReport(report))
    return 0
  } finally {
    await client.$disconnect()
  }
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(`[report:pending-payouts] error: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`)
    process.exit(3)
  },
)
