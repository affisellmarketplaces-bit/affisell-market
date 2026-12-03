/**
 * Records the Stripe refunds that never reached Affisell (missed `charge.refunded` webhook), by running the EXACT
 * handler the webhook runs (`handleStripeChargeRefunded`) once per affected charge. Idempotent: a refund already in
 * `OrderStripeRefund` is skipped by the handler itself, so a second run changes nothing.
 *
 *   Dry run (default, READ-ONLY on both sides — the database session is server-side read-only):
 *     STRIPE_SECRET_KEY=sk_test_… DATABASE_URL='<url>' npx tsx scripts/backfill-stripe-refunds.ts [--days 120]
 *
 *   Apply (writes the database; refused unless the target endpoint is confirmed explicitly):
 *     AFFISELL_ALLOW_PRODUCTION_WRITES=<ep-id> STRIPE_SECRET_KEY=sk_test_… DATABASE_URL='<url>' \
 *       npx tsx scripts/backfill-stripe-refunds.ts --apply [--days 120]
 *
 * Refuses any Stripe key that is not a TEST key. Never prints a secret. Output: refund ids, order ids, amounts,
 * the order's status / settlement and its pending payout legs (no personal data).
 *
 * Why: the only active endpoint was subscribed to `payment_intent.succeeded` + `checkout.session.completed` only, so
 * every refund since launch was missed (payout preflight `stripe_refunds_recorded`: 37 of 37 unrecorded, 03/12/2026).
 * The payout job still held those legs (it reads refunds at Stripe before each transfer), but the orders stayed
 * "paid", their legs PENDING and payable amounts overstated. Subscribe the endpoint FIRST, then run this once.
 */
import Stripe from "stripe"

import { assertNotProductionByAccident } from "./lib/production-guard.mjs"
import { withReadOnlySession } from "./prisma-explicit-db.mjs"
import { gatherPayoutPreflight, stripeKeyMode, type PreflightStripe } from "../lib/finance/payout-preflight.server"

type Unrecorded = { refundId: string; orderId: string; amount: number }

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : undefined
}

export function groupByOrder(rows: Unrecorded[]): Map<string, Unrecorded[]> {
  const m = new Map<string, Unrecorded[]>()
  for (const r of rows) m.set(r.orderId, [...(m.get(r.orderId) ?? []), r])
  return m
}

async function main(): Promise<number> {
  const key = process.env.STRIPE_SECRET_KEY?.trim() ?? ""
  const url = process.env.DATABASE_URL?.trim() ?? ""
  const apply = process.argv.includes("--apply")
  // Same guard as every write tool, BEFORE any client exists: on a developer machine, --apply never writes to
  // production unless AFFISELL_ALLOW_PRODUCTION_WRITES names the endpoint. The dry run only opens read-only sessions.
  if (apply) assertNotProductionByAccident("backfill-stripe-refunds")
  const days = Number(arg("--days") ?? 120)
  if (stripeKeyMode(key) !== "test") {
    console.error("Refused: STRIPE_SECRET_KEY must be a Stripe TEST key.")
    return 2
  }
  if (!url) {
    console.error("Refused: DATABASE_URL must be passed explicitly (.env files are never read).")
    return 2
  }

  const before = await findUnrecorded(key, url, days)
  const byOrder = groupByOrder(before.rows)
  console.log(`Stripe refunds on our orders: ${before.checked}; unrecorded: ${before.rows.length} on ${byOrder.size} orders`)
  for (const [orderId, refunds] of byOrder) {
    const o = before.orders.find((x) => x.id === orderId)
    const pending = before.legs.filter((l) => l.orderId === orderId).map((l) => l.role)
    console.log(
      `  ${orderId}  status=${o?.status ?? "?"} settlement=${o?.settlement ?? "-"} pendingLegs=[${pending.join(",")}]  ` +
        refunds.map((r) => `${r.refundId}:${r.amount}`).join(" "),
    )
  }
  if (!apply) {
    console.log("\nDry run: nothing written. Re-run with --apply (and AFFISELL_ALLOW_PRODUCTION_WRITES=<ep-id>) to record them.")
    return before.rows.length === 0 ? 0 : 1
  }
  if (before.rows.length === 0) return 0

  const { handleStripeChargeRefunded } = await import("../lib/stripe-charge-refunded")
  const stripe = new Stripe(key, { maxNetworkRetries: 1, timeout: 20_000 })
  const charges = [...new Set(before.orders.map((o) => o.charge).filter((c): c is string => Boolean(c)))]
  let failed = 0
  for (const chargeId of charges) {
    try {
      const charge = await stripe.charges.retrieve(chargeId, { expand: ["refunds.data"] })
      const { processedOrderIds } = await handleStripeChargeRefunded(charge)
      console.log(`  applied ${chargeId} -> ${processedOrderIds.join(",") || "(no order)"}`)
    } catch (e) {
      failed++
      console.error(`  FAILED ${chargeId}: ${e instanceof Error ? e.name : "error"}`)
    }
  }
  const after = await findUnrecorded(key, url, days)
  console.log(`\nAfter: unrecorded ${after.rows.length} (was ${before.rows.length}); failed charges: ${failed}`)
  return after.rows.length === 0 && failed === 0 ? 0 : 2
}

async function findUnrecorded(key: string, url: string, days: number) {
  const stripe = new Stripe(key, { maxNetworkRetries: 1, timeout: 20_000 })
  const { PrismaClient } = await import("@prisma/client")
  const db = new PrismaClient({ datasources: { db: { url: withReadOnlySession(url) } }, log: [] })
  try {
    const input = await gatherPayoutPreflight({
      stripe: stripe as unknown as PreflightStripe,
      db,
      keyMode: stripeKeyMode(key),
      sinceDays: days,
    })
    if (!input.refunds) throw new Error("could not list refunds / recorded refunds (see preflight errors)")
    const rows = input.refunds.unrecorded as Unrecorded[]
    const orderIds = [...new Set(rows.map((r) => r.orderId))]
    const orders = orderIds.length
      ? await db.$queryRawUnsafe<Array<{ id: string; status: string; settlement: string | null; charge: string | null }>>(
          `SELECT "id", "status", "paymentSettlementStatus" AS "settlement", "stripeChargeId" AS "charge" FROM "Order" WHERE "id" = ANY($1::text[])`,
          orderIds,
        )
      : []
    const legs = orderIds.length
      ? await db.$queryRawUnsafe<Array<{ orderId: string; role: string; status: string }>>(
          `SELECT "orderId", "role", "status" FROM "TransferAttempt" WHERE "orderId" = ANY($1::text[]) AND "status" = 'PENDING'`,
          orderIds,
        )
      : []
    return { checked: input.refunds.checked, rows, orders, legs }
  } finally {
    await db.$disconnect()
  }
}

if (process.argv[1]?.endsWith("backfill-stripe-refunds.ts")) {
  main().then(
    (code) => process.exit(code),
    (e) => {
      console.error(`error: ${e instanceof Error ? e.name : "unknown"}`)
      process.exit(3)
    },
  )
}
