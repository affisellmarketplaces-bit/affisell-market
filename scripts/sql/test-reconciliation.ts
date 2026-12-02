/**
 * Read-only reconciliation engine (lib/reliability/reconcile) on a REAL PostgreSQL — LOCAL throwaway database only.
 *
 *   PGHOST=/tmp PGPORT=55432 PGUSER=postgres npx tsx scripts/sql/test-reconciliation.ts
 *
 * Seeds one order per scenario in minimal copies of the business tables (only the columns the engine reads) plus the
 * REAL inbox / outbox migration, then runs the engine's exact SQL through psql in a SERVER-ENFORCED read-only session
 * (`default_transaction_read_only = on`): any write attempted by the engine would fail the run.
 */
import { execFileSync } from "node:child_process"

import { reconcileExitCode, type ReconcileFinding } from "../../lib/reliability/reconcile/checks"
import { runReconciliation } from "../../lib/reliability/reconcile/engine.server"
import type { RawSqlClient } from "../../lib/reliability/reliability.server"

if (!/^(\/|localhost$|127\.0\.0\.1$)/.test(process.env.PGHOST ?? "")) {
  console.error("refused: PGHOST must be a local socket dir or localhost")
  process.exit(2)
}
const DB = `reconcile_${process.pid}`
const psql = (db: string, ...cmds: string[]) =>
  execFileSync("psql", ["-qAtX", "-v", "ON_ERROR_STOP=1", "-d", db, ...cmds.flatMap((c) => ["-c", c])], { encoding: "utf8" }).trim()
const lit = (v: unknown): string =>
  v === null || v === undefined
    ? "NULL"
    : typeof v === "number"
      ? String(v)
      : v instanceof Date
        ? `'${v.toISOString()}'`
        : Array.isArray(v)
          ? `ARRAY[${v.map(lit).join(",")}]::text[]`
          : `'${String(v).replace(/'/g, "''")}'`
const bind = (sql: string, values: unknown[]) => sql.replace(/\$(\d+)/g, (_, n: string) => lit(values[Number(n) - 1]))

let statements = 0
/** Every engine query runs in a read-only session: a write would raise "cannot execute … in a read-only transaction". */
const readOnly: RawSqlClient = {
  async $queryRawUnsafe<T>(q: string, ...v: unknown[]) {
    statements++
    const out = psql(DB, "SET default_transaction_read_only = on", `WITH r AS (${bind(q, v)}) SELECT coalesce(jsonb_agg(r), '[]'::jsonb)::text FROM r`)
    return JSON.parse(out.split("\n").pop() || "[]") as T
  },
  async $executeRawUnsafe() {
    throw new Error("the reconciliation engine must never execute a write")
  },
}

let failures = 0
let passes = 0
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) passes++
  else failures++
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`)
}
const byOrder = (fs: ReconcileFinding[], code: string) => fs.filter((f) => f.code === code).map((f) => f.refs.orderId ?? f.refs.claimId ?? f.refs.webhookId).sort()

async function main() {
  psql("postgres", `CREATE DATABASE ${DB}`)
  try {
    const q = (sql: string) => psql(DB, sql)
    q(`CREATE TABLE "Order" ("id" text PRIMARY KEY, "status" text NOT NULL, "paymentSettlementStatus" text NOT NULL,
        "payoutStatus" text, "totalCents" int, "subtotalCents" int, "taxCents" int, "sellingPriceCents" int NOT NULL DEFAULT 1000,
        "createdAt" timestamptz NOT NULL DEFAULT now(), "updatedAt" timestamptz NOT NULL DEFAULT now())`)
    q(`CREATE TABLE "TransferAttempt" ("orderId" text, "role" text, "amountCents" int, "status" text, "stripeTransferId" text)`)
    q(`CREATE TABLE "MerchantPayoutLedger" ("orderId" text, "beneficiaryRole" text, "entryType" text, "amountCents" int, "stripeTransferId" text, "payoutRail" text, "createdAt" timestamptz DEFAULT now())`)
    q(`CREATE TABLE "OrderStripeRefund" ("orderId" text, "amountCents" int)`)
    q(`CREATE TABLE "ProcessedWebhook" ("id" text PRIMARY KEY, "orderId" text, "status" text, "createdAt" timestamptz DEFAULT now())`)
    execFileSync("psql", ["-qAtX", "-v", "ON_ERROR_STOP=1", "-d", DB, "-f", "prisma/migrations/20261202090000_webhook_inbox_outbox/migration.sql"])

    const H = (h: number) => `now() - interval '${h} hours'`
    const o = (id: string, status: string, settlement: string, total: number | null, updatedHoursAgo = 0) =>
      q(`INSERT INTO "Order" ("id","status","paymentSettlementStatus","totalCents","updatedAt") VALUES ('${id}','${status}','${settlement}',${total ?? "NULL"},${H(updatedHoursAgo)})`)
    o("ok_paid", "paid", "PAID", 5000)
    o("ok_refunded", "refunded", "REFUNDED", 5000)
    q(`INSERT INTO "OrderStripeRefund" VALUES ('ok_refunded', 5000)`)
    o("closed_open_old", "refunded", "PAID", 5000, 3) //           status closed 3 h ago, money still held
    o("closed_open_fresh", "cancelled", "PAID", 5000, 0) //        same, but inside the 1 h webhook lag → not yet
    o("settled_refund_active", "shipped", "REFUNDED", 5000) //     money back, order still moving
    q(`INSERT INTO "OrderStripeRefund" VALUES ('settled_refund_active', 5000)`)
    o("refunded_no_record", "refunded", "REFUNDED", 5000)
    o("full_refund_open", "paid", "PARTIALLY_REFUNDED", 5000)
    q(`INSERT INTO "OrderStripeRefund" VALUES ('full_refund_open', 3000), ('full_refund_open', 2000)`)
    o("partial_ok", "paid", "PARTIALLY_REFUNDED", 5000)
    q(`INSERT INTO "OrderStripeRefund" VALUES ('partial_ok', 1000)`)
    // money source (REUSED from lib/finance): a payout on a refunded order
    o("money_bad", "refunded", "REFUNDED", 5000)
    q(`INSERT INTO "OrderStripeRefund" VALUES ('money_bad', 5000)`)
    q(`INSERT INTO "TransferAttempt" VALUES ('money_bad','SUPPLIER',4000,'SUCCESS','tr_1')`)
    q(`INSERT INTO "MerchantPayoutLedger" VALUES ('money_bad','SUPPLIER','PAYOUT',4000,'tr_1','connect',now())`)
    // Stripe webhooks: failed 4 days ago (Stripe gave up) vs failed 1 h ago (Stripe still retries) vs processed
    q(`INSERT INTO "ProcessedWebhook" VALUES ('evt_old_failed','ok_paid','failed', now() - interval '4 days'),
        ('evt_recent_failed',NULL,'failed', now() - interval '1 hour'), ('evt_ok',NULL,'processed', now() - interval '5 days')`)
    // delivery: one dead outbox row
    q(`INSERT INTO "Outbox" ("kind","dedupeKey","payload","status","attempts","maxAttempts","deadAt","lastErrorCode") VALUES ('email.x','dead:1','{}','dead',3,3,now(),'ProviderRejected')`)

    const since = new Date(Date.now() - 30 * 86_400_000)
    // 1. claim table absent → the claim check is skipped (nothing can have been bought through it), not "unavailable"
    const f1 = await runReconciliation(readOnly, { since })
    check("no claim table → no claim finding and no check_unavailable", !f1.some((f) => f.domain === "supplier_purchase" || f.code === "check_unavailable"), f1.filter((f) => f.code === "check_unavailable").map((f) => f.observed).join())
    check("status closed, settlement open for > 1 h → found; inside the webhook lag → not yet", JSON.stringify(byOrder(f1, "status_closed_settlement_open")) === '["closed_open_old"]', JSON.stringify(byOrder(f1, "status_closed_settlement_open")))
    check("settlement refunded but order still shipped → high", JSON.stringify(byOrder(f1, "settlement_closed_status_open")) === '["settled_refund_active"]' && f1.find((f) => f.code === "settlement_closed_status_open")?.severity === "high")
    check("settlement REFUNDED without any refund record → found", JSON.stringify(byOrder(f1, "refunded_without_refund_record")) === '["refunded_no_record"]', JSON.stringify(byOrder(f1, "refunded_without_refund_record")))
    check("refund records covering the charge, settlement still open → high; a partial refund is not flagged", JSON.stringify(byOrder(f1, "fully_refunded_settlement_open")) === '["full_refund_open"]')
    check("Stripe webhook failed 4 days ago (Stripe gave up) → found; failed 1 h ago (still retried) and processed → not", JSON.stringify(f1.filter((f) => f.code === "stripe_webhook_failed_unretried").map((f) => f.refs.webhookId)) === '["evt_old_failed"]')
    check("money invariants REUSED (lib/finance): payout on a refunded order surfaces as money.*", f1.some((f) => f.code.startsWith("money.") && f.refs.orderId === "money_bad"), f1.filter((f) => f.code.startsWith("money.")).map((f) => f.code).join())
    check("delivery health REUSED (diagnose.ts): the dead outbox row surfaces as delivery.outbox_dead", f1.some((f) => f.code === "delivery.outbox_dead"))
    check("healthy orders produce nothing", !f1.some((f) => ["ok_paid", "ok_refunded", "partial_ok"].includes(f.refs.orderId ?? "") && f.code !== "stripe_webhook_failed_unretried"))
    check("every finding carries explanation, observed, expected, a proposed action and who authorises it", f1.every((f) => f.explanation && f.observed && f.expected && f.proposedAction && (f.authorization === "owner" || f.authorization === "ops")))
    check("most severe first", f1.every((f, i) => i === 0 || ["critical", "high", "medium", "low", "info"].indexOf(f1[i - 1]!.severity) <= ["critical", "high", "medium", "low", "info"].indexOf(f.severity)))
    check("exit code 2 (critical / high present)", reconcileExitCode(f1) === 2)

    // 2. claim table present (#35 / #76): purchases on closed orders + uncertain ones
    q(`CREATE TABLE "SupplierPurchaseClaim" ("id" text PRIMARY KEY, "channel" text, "status" text, "supplierOrderId" text, "paidCents" int, "error" text, "updatedAt" timestamptz DEFAULT now())`)
    q(`INSERT INTO "SupplierPurchaseClaim" VALUES
        ('order:ok_refunded','autods','placed','ADS-1',NULL,NULL, now()),
        ('order:refunded_no_record','cj','uncertain',NULL,2500,'timeout', now() - interval '3 hours'),
        ('order:ok_paid','autods','uncertain',NULL,NULL,'autods_http_408', now() - interval '3 hours'),
        ('order:partial_ok','autods','uncertain',NULL,NULL,'autods_http_408', now() - interval '10 minutes'),
        ('order:closed_open_fresh','autods','rejected',NULL,NULL,'autods_http_400', now())`)
    const f2 = await runReconciliation(readOnly, { since, checks: ["supplier_claims"] })
    check("supplier order PLACED on a refunded order → high", f2.some((f) => f.code === "supplier_order_on_closed_order" && f.refs.orderId === "ok_refunded" && f.severity === "high"))
    check("supplier PAID on a refunded order → critical, owner authorisation", f2.some((f) => f.code === "supplier_paid_on_closed_order" && f.severity === "critical" && f.authorization === "owner"))
    check("a REJECTED unpaid claim on a closed order is not a problem", !f2.some((f) => f.refs.claimId === "order:closed_open_fresh"))
    check("uncertain > 2 h → listed; uncertain 10 min → not yet", f2.some((f) => f.code === "supplier_purchase_uncertain" && f.refs.claimId === "order:ok_paid") && !f2.some((f) => f.refs.claimId === "order:partial_ok"))

    // 3. a check that cannot run is reported, never silently skipped
    q(`DROP TABLE "ProcessedWebhook"`)
    const f3 = await runReconciliation(readOnly, { since, checks: ["stripe_webhooks", "status_vs_settlement"] })
    check("missing table → check_unavailable (no data ≠ no problem); the other checks still run", f3.some((f) => f.code === "check_unavailable" && f.refs.check === "stripe_webhooks") && f3.some((f) => f.code === "status_closed_settlement_open"))
    check(`read-only: ${statements} engine statements, all in a server-enforced read-only session, no write attempted`, statements > 10)
  } finally {
    psql("postgres", `DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`)
  }
  console.log(failures === 0 ? `ALL ${passes} CHECKS PASSED` : `${failures} FAILED, ${passes} passed`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error(e)
  try {
    psql("postgres", `DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`)
  } catch {}
  process.exit(3)
})
