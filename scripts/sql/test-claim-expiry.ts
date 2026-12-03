/**
 * K6 — claim expiry on a REAL PostgreSQL (local throwaway DB), real migration + real guard SQL.
 *
 *   PGHOST=/tmp PGPORT=55432 PGUSER=postgres npx tsx --tsconfig tsconfig.json scripts/sql/test-claim-expiry.ts
 */
import { readFileSync } from "node:fs"

import { EXPIRE_STALE_CLAIMS_SQL } from "../../lib/supplier-purchase/claim-expiry"
import { SUPPLIER_PURCHASE_CLAIM_SQL as SQL } from "../../lib/supplier-purchase/guard.server"
import { ATTACH_SUPPLIER_ORDER_SQL } from "../../lib/supplier-purchase/reconcile"
import type { PsqlSession } from "./lib/psql-session"
import { checks, forcedRace, withThrowawayDb } from "./lib/race-bench"

const { check, done } = checks()
const lit = (v: string) => `'${v.replace(/'/g, "''")}'`
const bind = (sql: string, ps: string[]) => sql.replace(/\$(\d+)/g, (_, n: string) => ps[Number(n) - 1]!)

async function main() {
  await withThrowawayDb("claimexpiry", async ({ name, q }) => {
    q(readFileSync("prisma/migrations/20261127120000_supplier_purchase_claim/migration.sql", "utf8"))
    const row = (k: string) => q(`SELECT "status" || '|' || coalesce("token",'-') FROM "SupplierPurchaseClaim" WHERE "id" = '${k}'`)
    const claimAt = (k: string, minutesAgo: number) =>
      q(`INSERT INTO "SupplierPurchaseClaim" ("id","channel","path","status","attempts","token","createdAt","updatedAt")
         VALUES ('${k}','cj','t','claimed',1,'tok_${k.replace(/\W/g, "")}',now(),now() - interval '${minutesAgo} minutes')`)
    const expire = (ms = 30 * 60_000) => q(`WITH e AS (${bind(EXPIRE_STALE_CLAIMS_SQL, [String(ms)])}) SELECT count(*) FROM e`)
    const settle = (k: string, tok: string) =>
      Number(q(`WITH s AS (${bind(SQL.settleAll, [`ARRAY[${lit(k)}]::text[]`, lit(tok), "'placed'", "'CJ-1'", "NULL"])} RETURNING 1) SELECT count(*) FROM s`))
    const tryClaim = (k: string) => Number(q(`WITH c AS (${bind(SQL.tryClaim, [lit(k), "'cj'", "'t'", "'new'"])}) SELECT count(*) FROM c`))

    claimAt("order:stale", 45)
    claimAt("order:fresh", 5)
    for (const st of ["placed", "rejected", "uncertain"])
      q(`INSERT INTO "SupplierPurchaseClaim" ("id","channel","path","status","attempts","supplierOrderId","updatedAt") VALUES ('order:${st}','cj','t','${st}',1,${st === "placed" ? "'X'" : "NULL"},now() - interval '2 hours')`)
    check("one sweep: only the claimed row past the deadline expires", expire() === "1")
    check("expired → uncertain, token cleared (C2: never released)", row("order:stale") === "uncertain|-", row("order:stale"))
    check("a fresh in-flight claim is untouched", row("order:fresh").startsWith("claimed|tok_"))
    check("placed / rejected / uncertain rows are untouched", row("order:placed").startsWith("placed") && row("order:rejected").startsWith("rejected") && row("order:uncertain").startsWith("uncertain"))
    check("the expired key cannot be claimed again (no second purchase)", tryClaim("order:stale") === 0)
    check("the late holder can no longer settle it (its token is gone)", settle("order:stale", "tok_orderstale") === 0 && row("order:stale") === "uncertain|-")
    check("its late supplier answer is attached as a LATE answer (uncertain → placed)", Number(q(`WITH a AS (${bind(ATTACH_SUPPLIER_ORDER_SQL, [lit("order:stale"), "'cj'", "'CJ-LATE'"])} RETURNING 1) SELECT count(*) FROM a`)) === 1)
    check("idempotent: a second sweep expires nothing", expire() === "0")

    // RACE: the holder settles while the sweep expires the same claim — exactly one wins, never both
    claimAt("order:race", 45)
    const settleSide = { read: async () => null, write: (s: PsqlSession) => s.exec(`WITH x AS (${bind(SQL.settleAll, [`ARRAY['order:race']::text[]`, "'tok_orderrace'", "'placed'", "'CJ-R'", "NULL"])} RETURNING 1) SELECT count(*) FROM x`) }
    const expireSide = { read: async () => null, write: (s: PsqlSession) => s.exec(`WITH e AS (${bind(EXPIRE_STALE_CLAIMS_SQL, [String(30 * 60_000)])}) SELECT count(*) FROM e`) }
    const r1 = await forcedRace(name, settleSide, expireSide)
    check("race settle-first: the sweep waits, then sees placed and expires nothing", r1.bWaited && String(r1.aOut).trim() === "1" && String(r1.bOut).trim() === "0" && q(`SELECT "status" FROM "SupplierPurchaseClaim" WHERE "id"='order:race'`) === "placed")
    claimAt("order:race2", 45)
    const r2 = await forcedRace(name, { ...expireSide }, { ...settleSide, write: (s: PsqlSession) => s.exec(`WITH x AS (${bind(SQL.settleAll, [`ARRAY['order:race2']::text[]`, "'tok_orderrace2'", "'placed'", "'CJ-R2'", "NULL"])} RETURNING 1) SELECT count(*) FROM x`) })
    check("race expire-first: the late settle waits, then changes nothing (uncertain kept)", r2.bWaited && String(r2.bOut).trim() === "0" && q(`SELECT "status" FROM "SupplierPurchaseClaim" WHERE "id"='order:race2'`) === "uncertain")
  })
  done()
}
main().catch((e) => {
  console.error(e)
  process.exit(3)
})
