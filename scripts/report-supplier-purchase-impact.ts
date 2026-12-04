/**
 * READ-ONLY: what the default supplier-purchase lock stops (lib/supplier-purchase/impact.ts) — live products that only
 * ship if Affisell buys them, paid orders still waiting for that purchase, queued purchase work.
 *
 *   DATABASE_URL='<url>' npm run report:supplier-purchase-impact -- [--json]
 *   DATABASE_URL='<url>' npm run report:supplier-purchase-impact -- --exact [--open aliexpress,cj] [--days 30] [--json]
 *
 * --exact: every live product through the checkout gate's OWN decision (same lookup, same rules), with the env the
 * code would see in production by default (no channel open) — or with --open <channels> (each with an unlimited quota)
 * to see what opening them would make payable again. Adds the sales of the refused products over --days (default 30).
 *
 * Explicit URL only (.env files are never read), server-enforced read-only session. Run it on production BEFORE
 * deploying #35. Exit 0 · 3 error.
 */
import { IMPACT_SQL } from "../lib/supplier-purchase/impact"
import { withReadOnlySession } from "./prisma-explicit-db.mjs"

/** Every live product through the checkout gate's own decision. Read-only (SELECTs only, read-only session). */
async function exactCheckoutImpact(prisma: { $queryRawUnsafe<R>(sql: string, ...v: unknown[]): Promise<R> }) {
  const arg = (name: string) => {
    const i = process.argv.indexOf(name)
    return i >= 0 ? (process.argv[i + 1] ?? "") : null
  }
  const days = Math.min(365, Math.max(1, Number(arg("--days") ?? 30) || 30))
  const open = (arg("--open") ?? "")
    .split(",")
    .map((c) => c.trim())
    .filter(Boolean)
  const env = open.length
    ? {
        SUPPLIER_PURCHASES_ENABLED: "true",
        SUPPLIER_PURCHASE_CHANNELS: open.join(","),
        SUPPLIER_PURCHASE_DAILY_LIMITS: open.map((c) => `${c}=unlimited`).join(","),
      }
    : {} // what production sees by default after #35: no channel open
  const { loadPurchaseDependencies } = await import("../lib/checkout/deliverability.server")
  const { computeCheckoutImpact } = await import("../lib/supplier-purchase/checkout-impact")
  const ids = (
    await prisma.$queryRawUnsafe<Array<{ id: string }>>(`SELECT "id" FROM "Product" WHERE "active" ORDER BY "id"`)
  ).map((r) => r.id)
  const impact = await computeCheckoutImpact({
    productIds: ids,
    env,
    loadDependencies: loadPurchaseDependencies,
    salesOf: async (productIds) => {
      if (productIds.length === 0) return new Map()
      const rows = await prisma.$queryRawUnsafe<Array<{ productId: string; orders: number; cents: bigint }>>(
        `SELECT "productId", count(*)::int AS "orders", coalesce(sum("sellingPriceCents"), 0)::bigint AS "cents" FROM "Order"
         WHERE "productId" = ANY($1::text[]) AND "createdAt" > now() - ($2 || ' days')::interval
           AND "status" NOT IN ('refunded', 'cancelled', 'canceled') GROUP BY 1`,
        productIds,
        String(days),
      )
      return new Map(rows.map((r) => [r.productId, { orders: r.orders, cents: Number(r.cents) }]))
    },
  })
  return {
    ...impact,
    days,
    assumed: open.length
      ? `channels opened: ${open.join(", ")} (unlimited quota)`
      : "production default, no channel open",
  }
}

async function main(): Promise<number> {
  const url = process.env.DATABASE_URL?.trim()
  if (!url) {
    console.error("DATABASE_URL is not set. Pass it explicitly (this script never reads .env files).")
    return 3
  }
  // --exact reuses the checkout gate's lookup, which uses the app client (lib/prisma, reading DATABASE_URL): point it at
  // the SAME explicit database, in a server-enforced read-only session, BEFORE it is imported.
  process.env.DATABASE_URL = withReadOnlySession(url)
  const { PrismaClient } = await import("@prisma/client")
  const prisma = new PrismaClient({ datasources: { db: { url: withReadOnlySession(url) } }, log: [] })
  try {
    const products = await prisma.$queryRawUnsafe<Array<{ dependency: string; n: number }>>(
      IMPACT_SQL.liveProductsByDependency,
    )
    const [waiting] = await prisma.$queryRawUnsafe<Array<{ n: number; cents: bigint; oldest: Date | null }>>(
      IMPACT_SQL.paidOrdersWaiting,
    )
    const work = await prisma.$queryRawUnsafe<Array<{ what: string; n: number }>>(IMPACT_SQL.pendingWork)
    const out = {
      products,
      paidOrdersWaiting: { ...waiting, cents: Number(waiting?.cents ?? 0) },
      pendingWork: work,
      checkout: process.argv.includes("--exact") ? await exactCheckoutImpact(prisma) : undefined,
    }
    if (process.argv.includes("--json")) console.log(JSON.stringify(out, null, 2))
    else {
      console.log("[supplier-purchase-impact] live products that only ship if Affisell buys them:")
      for (const p of products) console.log(`  ${p.dependency.padEnd(32)} ${p.n}`)
      console.log(
        `[supplier-purchase-impact] paid orders (60 days) still waiting for that purchase: ${out.paidOrdersWaiting.n} (${(out.paidOrdersWaiting.cents / 100).toFixed(2)}), oldest ${waiting?.oldest ? new Date(waiting.oldest).toISOString() : "—"}`,
      )
      for (const w of work) console.log(`  queued: ${w.what.padEnd(30)} ${w.n}`)
      const c = out.checkout
      if (c) {
        const eur = (cents: number) => (cents / 100).toFixed(2)
        console.log(`[supplier-purchase-impact] EXACT checkout (gate's own decision, ${c.assumed}):`)
        console.log(
          `  live products scanned ${c.scanned} · payable ${c.deliverable} · REFUSED ${c.refused} (unknown/lookup failed: ${c.unknown.length})`,
        )
        console.log(
          `  sales of the refused products over ${c.days} days: ${c.refusedSales.orders} orders, ${eur(c.refusedSales.cents)}`,
        )
        for (const [channel, v] of Object.entries(c.byChannel))
          if (v.products)
            console.log(
              `  opening ONLY ${channel.padEnd(16)} → ${v.products} product(s) payable again (${v.sales.orders} orders, ${eur(v.sales.cents)})`,
            )
        for (const t of c.top)
          console.log(
            `  top refused: ${t.productId} [${t.closedChannels.join("+")}] ${t.sales.orders} orders, ${eur(t.sales.cents)}`,
          )
      }
    }
    return 0
  } finally {
    await prisma.$disconnect()
  }
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(`[supplier-purchase-impact] error: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(3)
  },
)
