/**
 * C7 (A's alert, 02/12): a SIGNED AutoDS event for an order with NO blocking claim must make the key non-purchasable.
 * REAL PostgreSQL (local throwaway DB), the REAL claim migration, the REAL SQL of guard.server.ts / reconcile.ts.
 *
 *   PGHOST=/tmp PGPORT=55432 PGUSER=postgres npx tsx --tsconfig tsconfig.json scripts/sql/test-autods-c7-block.ts
 */
import { readFileSync } from "node:fs"

import { SUPPLIER_PURCHASE_CLAIM_SQL as SQL } from "../../lib/supplier-purchase/guard.server"
import { ORDER_FENCE_SQL, orderFenceVerdict, type FencedOrderRow } from "../../lib/supplier-purchase/order-fence"
import { ATTACH_SUPPLIER_ORDER_SQL, BLOCK_KEY_FROM_SUPPLIER_EVENT_SQL, c7NewClaimStatus } from "../../lib/supplier-purchase/reconcile"
import type { PsqlSession } from "./lib/psql-session"
import { checks, forcedRace, withThrowawayDb } from "./lib/race-bench"

const { check, done } = checks()

async function main() {
  await withThrowawayDb("c7block", async ({ name, q }) => {
    q(readFileSync("prisma/migrations/20261127120000_supplier_purchase_claim/migration.sql", "utf8"))
    const row = (k: string) => q(`SELECT "status" || '|' || coalesce("supplierOrderId",'-') FROM "SupplierPurchaseClaim" WHERE "id" = '${k}'`)
    const lit = (v: string) => `'${v.replace(/'/g, "''")}'`
    const bind = (sql: string, ps: string[]) => sql.replace(/\$(\d+)/g, (_, n: string) => lit(ps[Number(n) - 1]!))
    const tryClaim = (k: string, tok: string) => Number(q(`WITH c AS (${bind(SQL.tryClaim, [k, "autods", "autods.submit", tok])}) SELECT count(*) FROM c`))
    q(`CREATE TABLE "Order" ("id" text PRIMARY KEY, "status" text NOT NULL, "paymentSettlementStatus" text NOT NULL, "autodsOrderId" text)`)
    /** The production decision: order rows read with the REAL fence SQL, verdict by the REAL state machine. */
    const decide = (k: string, id: string) => {
      const oid = k.slice("order:".length)
      const rows = JSON.parse(q(`SELECT coalesce(json_agg(r), '[]') FROM (${ORDER_FENCE_SQL.read.replace("$1::text[]", `ARRAY['${oid}']::text[]`)}) r`)) as FencedOrderRow[]
      const stored = q(`SELECT coalesce("autodsOrderId",'') FROM "Order" WHERE "id" = '${oid}'`) || null
      return c7NewClaimStatus({ orderFenceVerdict: orderFenceVerdict([oid], rows), storedSupplierOrderId: stored, eventSupplierOrderId: id })
    }
    const blockSql = (k: string, id: string) => {
      const d = decide(k, id)
      return `WITH b AS (${bind(BLOCK_KEY_FROM_SUPPLIER_EVENT_SQL, [k, "autods", id, d.status, d.reason])}) SELECT count(*) FROM b`
    }
    const block = (k: string, id: string) => Number(q(blockSql(k, id)))
    for (const [id, st, set] of [["none", "paid", "PAID"], ["ctrl", "paid", "PAID"], ["rej", "paid", "PAID"], ["race", "paid", "PAID"], ["race2", "paid", "PAID"], ["dup", "paid", "PAID"], ["refunded", "refunded", "REFUNDED"], ["disputed", "disputed", "PAID"]])
      q(`INSERT INTO "Order" VALUES ('${id}', '${st}', '${set}', NULL)`)
    for (const st of ["claimed", "uncertain", "placed"]) q(`INSERT INTO "Order" VALUES ('${st}', 'paid', 'PAID', NULL)`)
    const insert = (k: string, status: string) =>
      q(`INSERT INTO "SupplierPurchaseClaim" ("id","channel","path","status","attempts","token","supplierOrderId","createdAt","updatedAt")
         VALUES ('${k}','autods','t','${status}',1,${status === "claimed" ? "'tok'" : "NULL"},${status === "placed" ? "'S0'" : "NULL"},now(),now())`)

    // 1. no claim at all → blocked; a new purchase can no longer claim the key
    check("no claim → C7 creates a blocking claim (placed + AutoDS id)", block("order:none", "ADS-1") === 1 && row("order:none") === "placed|ADS-1")
    check("…and guardSupplierPurchase's claim is REFUSED afterwards (no second purchase)", tryClaim("order:none", "t1") === 0)

    // CONTROL: without the block, the same key IS claimable — the double purchase A described
    check("CONTROL: without C7, a key with no claim is claimable → a second purchase would start", tryClaim("order:ctrl", "t0") === 1)

    // 2. rejected claim (resolved 'absent' by hand) → blocked; was re-claimable before
    insert("order:rej", "rejected")
    check("rejected → C7 turns it into UNCERTAIN (blocking, human) — never promoted to placed", block("order:rej", "ADS-2") === 1 && row("order:rej") === "uncertain|ADS-2")
    check("A's test 2: no claim + REFUNDED order → uncertain, never placed", block("order:refunded", "ADS-F") === 1 && row("order:refunded") === "uncertain|ADS-F")
    check("…same for a disputed order", block("order:disputed", "ADS-D") === 1 && row("order:disputed") === "uncertain|ADS-D")
    check("…and both are no longer claimable", tryClaim("order:refunded", "tf") === 0 && tryClaim("order:disputed", "td") === 0)
    check("…and it is no longer claimable", tryClaim("order:rej", "t2") === 0)

    // 3. in-flight / uncertain / placed claims are NOT touched by the block (ATTACH or ops handle them)
    for (const st of ["claimed", "uncertain", "placed"]) insert(`order:${st}`, st)
    check("claimed / uncertain / placed claims are never touched by the block", ["claimed", "uncertain", "placed"].every((st) => block(`order:${st}`, "ADS-X") === 0 && row(`order:${st}`).startsWith(`${st}|`)))
    check("uncertain is still handled by ATTACH (unchanged path)", Number(q(`WITH a AS (${bind(ATTACH_SUPPLIER_ORDER_SQL, ["order:uncertain", "autods", "ADS-3"])} RETURNING 1) SELECT count(*) FROM a`)) === 1)

    // 4. idempotent: a second delivery of the same event changes nothing
    check("second delivery → no change (idempotent)", block("order:none", "ADS-1") === 0 && row("order:none") === "placed|ADS-1")

    // 5. RACE: a new purchase claim and the C7 block on the same key, two real sessions, forced interleaving
    const claimSide = {
      read: async () => null,
      write: (s: PsqlSession) => s.exec(`WITH c AS (${bind(SQL.tryClaim, ["order:race", "autods", "autods.submit", "tr"])}) SELECT count(*) FROM c`),
    }
    const blockSide = {
      read: async () => null,
      write: (s: PsqlSession) => s.exec(blockSql("order:race", "ADS-R")),
    }
    const r1 = await forcedRace(name, claimSide, blockSide)
    check("race claim-first: block waits, then leaves the in-flight claim alone (ATTACH will place it)", r1.bWaited && String(r1.aOut).trim() === "1" && String(r1.bOut).trim() === "0" && row("order:race") === "claimed|-", `${String(r1.aOut).trim()}/${String(r1.bOut).trim()} ${row("order:race")}`)
    const r2 = await forcedRace(name, { ...blockSide, write: (s: PsqlSession) => s.exec(blockSql("order:race2", "ADS-R2")) }, { ...claimSide, write: (s: PsqlSession) => s.exec(`WITH c AS (${bind(SQL.tryClaim, ["order:race2", "autods", "autods.submit", "tr2"])}) SELECT count(*) FROM c`) })
    check("race block-first: the purchase claim waits, then is REFUSED — never both", r2.bWaited && String(r2.aOut).trim() === "1" && String(r2.bOut).trim() === "0" && row("order:race2") === "placed|ADS-R2", `${String(r2.aOut).trim()}/${String(r2.bOut).trim()} ${row("order:race2")}`)

    // A's test 3: two identical signed events concurrently → ONE claim, no error
    const dupSide = { read: async () => null, write: (s: PsqlSession) => s.exec(blockSql("order:dup", "ADS-DUP")) }
    const r3 = await forcedRace(name, dupSide, dupSide)
    const n = Number(q(`SELECT count(*) FROM "SupplierPurchaseClaim" WHERE "id" = 'order:dup'`))
    check("A's test 3: two identical events concurrently → one claim, the second is a no-op, no error", r3.bWaited && String(r3.aOut).trim() === "1" && String(r3.bOut).trim() === "0" && n === 1 && row("order:dup") === "placed|ADS-DUP", `${String(r3.aOut).trim()}/${JSON.stringify(r3.bOut)}`)
  })
  done()
}
main().catch((e) => {
  console.error(e)
  process.exit(3)
})
