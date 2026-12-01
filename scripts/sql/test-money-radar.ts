/**
 * Money radar on a REAL PostgreSQL (local throwaway database only): seeds scenario orders, runs `runMoneyRadar` (the
 * report's exact SQL) and checks the diagnoses. Cleans up its own rows.
 *
 *   PGHOST=/tmp PGPORT=55432 PGUSER=postgres PGDATABASE=affi npx tsx --conditions=react-server scripts/sql/test-money-radar.ts
 *
 * Needs every repo migration applied. Uses psql (no Prisma engine needed). Refuses any non-local host.
 */
import { execFileSync } from "node:child_process"

import type { RawQueryable } from "../../lib/finance/money-invariants.server"
import { runMoneyRadar } from "../../lib/finance/money-radar.server"

const host = process.env.PGHOST ?? ""
if (!/^(\/|localhost$|127\.0\.0\.1$)/.test(host)) {
  console.error("refused: PGHOST must be a local socket dir or localhost")
  process.exit(2)
}

function psql(sql: string): string {
  return execFileSync("psql", ["-qAtX", "-v", "ON_ERROR_STOP=1", "-c", sql], { encoding: "utf8" }).trim()
}

function literal(v: unknown): string {
  if (v instanceof Date) return `'${v.toISOString()}'::timestamptz`
  if (Array.isArray(v)) return `ARRAY[${v.map(literal).join(",")}]::text[]`
  if (typeof v === "number") return String(v)
  return `'${String(v).replace(/'/g, "''")}'`
}

/** Runs the loader's own SQL through psql, returning rows as JSON (what Prisma's $queryRawUnsafe returns). */
const db: RawQueryable = {
  async $queryRawUnsafe<T>(query: string, ...values: unknown[]): Promise<T> {
    const bound = query.replace(/\$(\d+)/g, (_, n: string) => literal(values[Number(n) - 1]))
    return JSON.parse(psql(`SELECT coalesce(json_agg(q), '[]'::json) FROM (${bound}) q`)) as T
  },
}

const P = `mr${Date.now().toString(36)}`
const ago = (days: number) => `now() - interval '${days} days'`

function seed() {
  psql(`
INSERT INTO "User"("id","email","referralCode") VALUES ('${P}_sup','${P}_sup@t.test','${P}_r1'),('${P}_aff','${P}_aff@t.test','${P}_r2');
INSERT INTO "Product"("id","supplierId","name","description","basePriceCents","commissionRate") VALUES ('${P}_p','${P}_sup','p','d',7000,10);
INSERT INTO "AffiliateProduct"("id","affiliateId","productId","sellingPriceCents") VALUES ('${P}_ap','${P}_aff','${P}_p',10000);`)
  const order = (id: string, extra: { status?: string; settlement?: string; createdDaysAgo?: number } = {}) =>
    psql(`INSERT INTO "Order"("id","productId","affiliateProductId","supplierId","affiliateId","customerEmail","shippingAddress",
      "basePriceCents","sellingPriceCents","commissionCents","marginCents","affiliatePayoutCents","stripeSessionId","updatedAt",
      "totalCents","subtotalCents","status","paymentSettlementStatus","createdAt")
      VALUES ('${P}_${id}','${P}_p','${P}_ap','${P}_sup','${P}_aff','b@t.test','{}'::jsonb,7000,10000,2000,1000,2000,'cs_${P}_${id}',now(),
      10000,10000,'${extra.status ?? "delivered"}','${extra.settlement ?? "PAID"}'::"OrderPaymentSettlementStatus",${ago(extra.createdDaysAgo ?? 1)})`)
  const attempt = (o: string, role: string, amount: number, tr: string | null, status = "SUCCESS") =>
    psql(`INSERT INTO "TransferAttempt"("id","orderId","role","amountCents","destination","status","stripeTransferId")
      VALUES ('${P}_${o}_${role}','${P}_${o}','${role}'::"TransferRole",${amount},'acct_x','${status}'::"TransferStatus",${tr ? `'${tr}'` : "NULL"})`)
  let k = 0
  const ledger = (
    o: string,
    role: string,
    amount: number,
    tr: string | null,
    rail: string,
    minutesAfter = 0,
    type = "PAYOUT",
  ) =>
    psql(`INSERT INTO "MerchantPayoutLedger"("id","orderId","userId","beneficiaryRole","entryType","amountCents","idempotencyKey","stripeTransferId","payoutRail","createdAt")
      VALUES ('${P}_l${++k}','${P}_${o}','${role === "SUPPLIER" ? `${P}_sup` : `${P}_aff`}','${role}','${type}',${amount},'${P}_k${k}',${tr ? `'${tr}'` : "NULL"},'${rail}',now() + interval '${minutesAfter} minutes')`)

  // healthy
  order("ok")
  attempt("ok", "SUPPLIER", 7000, `tr_${P}_1`)
  attempt("ok", "AFFILIATE", 2000, `tr_${P}_2`)
  ledger("ok", "SUPPLIER", 7000, `tr_${P}_1`, "connect")
  ledger("ok", "AFFILIATE", 2000, `tr_${P}_2`, "connect")
  // full refund, payouts never clawed back: Affisell funded 90 €
  order("loss", { status: "refunded", settlement: "REFUNDED" })
  attempt("loss", "SUPPLIER", 7000, `tr_${P}_3`)
  attempt("loss", "AFFILIATE", 2000, `tr_${P}_4`)
  ledger("loss", "SUPPLIER", 7000, `tr_${P}_3`, "connect")
  ledger("loss", "AFFILIATE", 2000, `tr_${P}_4`, "connect")
  psql(`INSERT INTO "OrderStripeRefund"("id","orderId","stripeRefundId","amountCents","commissionReturnedCents") VALUES ('${P}_rf1','${P}_loss','re_${P}_1',10000,0)`)
  // Légion sponsor paid, order fully refunded, the two legs clawed back: only the 2 € override is exposed
  order("legion", { status: "refunded", settlement: "REFUNDED" })
  attempt("legion", "SUPPLIER", 7000, `tr_${P}_5`)
  attempt("legion", "AFFILIATE", 1800, `tr_${P}_6`)
  ledger("legion", "SUPPLIER", 7000, `tr_${P}_5`, "connect")
  ledger("legion", "AFFILIATE", 1800, `tr_${P}_6`, "connect")
  ledger("legion", "LEGION_SPONSOR", 200, `tr_${P}_7`, "connect", 1, "LEGION_OVERRIDE")
  ledger("legion", "SUPPLIER", 7000, `trr_${P}_5`, "connect", 2, "CLAWBACK")
  ledger("legion", "AFFILIATE", 1800, `trr_${P}_6`, "connect", 2, "CLAWBACK")
  psql(`INSERT INTO "OrderStripeRefund"("id","orderId","stripeRefundId","amountCents","commissionReturnedCents") VALUES ('${P}_rf2','${P}_legion','re_${P}_2',10000,0)`)
  // refunded, both legs clawed back, but the parcel left: goods shipped on a closed order
  order("shippedclosed", { status: "refunded", settlement: "REFUNDED" })
  attempt("shippedclosed", "SUPPLIER", 7000, `tr_${P}_8`)
  ledger("shippedclosed", "SUPPLIER", 7000, `tr_${P}_8`, "connect")
  ledger("shippedclosed", "SUPPLIER", 7000, `trr_${P}_8`, "connect", 2, "CLAWBACK")
  psql(`INSERT INTO "OrderStripeRefund"("id","orderId","stripeRefundId","amountCents","commissionReturnedCents") VALUES ('${P}_rf3','${P}_shippedclosed','re_${P}_3',10000,0)`)
  psql(`UPDATE "Order" SET "shippedAt" = now() - interval '1 day', "trackingNumber" = 'TRK_${P}' WHERE "id" = '${P}_shippedclosed'`)
  // held leg: Stripe already shows a transfer for the supplier
  order("held")
  attempt("held", "SUPPLIER", 7000, null, "PENDING")
  psql(`UPDATE "TransferAttempt" SET "errorCode" = 'EXISTING_TRANSFERS_SEVERAL', "attempts" = 1 WHERE "id" = '${P}_held_SUPPLIER'`)
}

function cleanup() {
  psql(`DELETE FROM "ProcessedWebhook" WHERE "orderId" LIKE '${P}_%';
DELETE FROM "OrderStripeRefund" WHERE "orderId" LIKE '${P}_%';
DELETE FROM "MerchantPayoutLedger" WHERE "orderId" LIKE '${P}_%';
DELETE FROM "TransferAttempt" WHERE "orderId" LIKE '${P}_%';
DELETE FROM "Order" WHERE "id" LIKE '${P}_%';
DELETE FROM "AffiliateProduct" WHERE "id" LIKE '${P}_%';
DELETE FROM "Product" WHERE "id" LIKE '${P}_%';
DELETE FROM "User" WHERE "id" LIKE '${P}_%';`)
}

async function main(): Promise<number> {
  try {
    seed()
    const diagnoses = await runMoneyRadar(db, {
      since: new Date(Date.now() - 120 * 86_400_000),
      now: new Date(),
      pageSize: 2, // small pages: pagination is exercised
    })
    const got = new Map(
      diagnoses
        .filter((d) => d.orderId.startsWith(P))
        .map((d) => [d.orderId.slice(P.length + 1), d] as const),
    )
    let failures = 0
    const check = (name: string, ok: boolean, detail: string) => {
      console.log(`${ok ? "ok  " : "FAIL"} ${name} ${detail}`)
      if (!ok) failures += 1
    }
    const show = (n: string) => {
      const d = got.get(n)
      return d ? `${d.verdict} ${d.atRiskCents} [${d.findings.map((f) => f.code).join(", ")}]` : "missing"
    }
    check("ok", got.get("ok")?.verdict === "healthy", show("ok"))
    const loss = got.get("loss")
    check(
      "loss",
      loss?.verdict === "loss_detected" && loss.flows.platformKeptCents === -9000 && loss.atRiskCents === 9000,
      show("loss"),
    )
    const legion = got.get("legion")
    check(
      "legion",
      !!legion?.findings.some((f) => f.code === "legion_override_not_reclaimed" && f.atRiskCents === 200) &&
        legion.flows.netOutByRole.LEGION_SPONSOR === 200,
      show("legion"),
    )
    check(
      "shippedclosed",
      !!got.get("shippedclosed")?.findings.some((f) => f.code === "goods_shipped_on_closed_order"),
      show("shippedclosed"),
    )
    check(
      "held",
      got.get("held")?.findings[0]?.code === "held_leg:EXISTING_TRANSFERS_SEVERAL",
      show("held"),
    )
    return failures === 0 ? 0 : 1
  } finally {
    cleanup()
  }
}

main().then(
  (c) => process.exit(c),
  (e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e))
    process.exit(3)
  },
)
