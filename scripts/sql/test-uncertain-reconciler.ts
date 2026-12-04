/**
 * Reconciler of uncertain supplier purchases (PROTOTYPE, lib/supplier-purchase/uncertain-reconciler.ts) on a REAL
 * PostgreSQL — local throwaway database only, created and dropped here. Two reconcilers race on real sessions.
 *
 *   PGHOST=/tmp PGPORT=55432 PGUSER=postgres npx tsx --tsconfig tsconfig.json scripts/sql/test-uncertain-reconciler.ts
 */
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"

import { SUPPLIER_PURCHASE_CLAIM_SQL as SQL, sqlClaimStore } from "../../lib/supplier-purchase/guard.server"
import { combineLookups, reconcileUncertainClaims, type LookupTarget, type SupplierLookup } from "../../lib/supplier-purchase/uncertain-reconciler"
import { PsqlSession } from "./lib/psql-session"

if (!/^(\/|localhost$|127\.0\.0\.1$)/.test(process.env.PGHOST ?? "")) {
  console.error("refused: PGHOST must be a local socket dir or localhost")
  process.exit(2)
}
const DB = `sprec_${Math.random().toString(36).slice(2, 8)}`
const admin = (sql: string, db = "postgres") =>
  execFileSync("psql", ["-qAtX", "-v", "ON_ERROR_STOP=1", "-d", db, "-c", sql], { encoding: "utf8" }).trim()
const db = (sql: string) => admin(sql, DB)
let failures = 0
let passes = 0
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) passes += 1
  else failures += 1
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`)
}
const row = (id: string) =>
  db(`SELECT "status" || '|' || coalesce("supplierOrderId", '-') || '|' || coalesce(split_part("error", ' | ', 1), '-') FROM "SupplierPurchaseClaim" WHERE "id" = '${id}'`)
/** A claim in a given state, last touched `minutesAgo` minutes ago. */
const claim = (id: string, status: string, minutesAgo: number, extra = "") =>
  db(`INSERT INTO "SupplierPurchaseClaim" ("id","channel","path","status","attempts","token","supplierOrderId","error","updatedAt")
      VALUES ('${id}','autods','t','${status}',1,${status === "claimed" ? "'tok'" : "NULL"},${status === "placed" ? "'S0'" : "NULL"},'autods_http_408${extra}', now() - interval '${minutesAgo} minutes')`)

async function main() {
  admin(`CREATE DATABASE ${DB}`)
  process.env.PGDATABASE = DB
  db(readFileSync("prisma/migrations/20261127120000_supplier_purchase_claim/migration.sql", "utf8"))
  db(readFileSync("prisma/migrations/20261203090000_supplier_purchase_sent_reference/migration.sql", "utf8"))
  db(`CREATE TABLE "SupplierFulfillmentOrder" ("id" text PRIMARY KEY, "batchId" text NOT NULL)`)
  db(`CREATE TABLE "SupplierFulfillmentOrderLine" ("id" text PRIMARY KEY, "supplierFulfillmentOrderId" text NOT NULL, "orderId" text NOT NULL)`)
  const A = new PsqlSession()
  const B = new PsqlSession()
  const base = new Date()
  const at = (minutes: number) => new Date(base.getTime() + minutes * 60_000)
  const run = (s: PsqlSession, lookup: (id: string) => Promise<SupplierLookup>, now = base) =>
    reconcileUncertainClaims({ db: s, channel: "autods", lookup: (t: LookupTarget) => lookup(t.claimId), now })
  const table: Record<string, SupplierLookup | "throw"> = {}
  const lookup = async (id: string): Promise<SupplierLookup> => {
    const t = table[id] ?? { kind: "absent" }
    if (t === "throw") throw new Error("autods_get_order_http_503")
    return t
  }
  try {
    claim("order:recent", "uncertain", 2)
    claim("order:found", "uncertain", 20)
    claim("order:absent", "uncertain", 20)
    claim("order:late", "uncertain", 20)
    claim("order:err", "uncertain", 20)
    claim("order:old", "uncertain", 180)
    claim("order:inflight", "claimed", 60)
    claim("order:rej", "rejected", 60)
    claim("order:done", "placed", 60)
    table["order:found"] = { kind: "found", supplierOrderId: "ADS-F" }
    table["order:err"] = "throw"
    table["order:old"] = { kind: "found", supplierOrderId: "ADS-O" }

    const r1 = await run(A, lookup)
    check("too recent (< 10 min) → the supplier is not concluded on, unchanged", row("order:recent") === "uncertain|-|autods_http_408")
    check("found → placed with the supplier's id", row("order:found") === "placed|ADS-F|reconciled_found: autods_http_408", row("order:found"))
    check("first absence is only NOTED (still uncertain)", row("order:absent").startsWith("uncertain|-|reconcile:absent_1@"), row("order:absent"))
    check("lookup error → nothing changes", row("order:err") === "uncertain|-|autods_http_408")
    check("ops alert for an uncertain claim older than 2 h", r1.opsAlerts.includes("order:old") && !r1.opsAlerts.includes("order:found"))
    check("claimed (in flight) / rejected / placed claims are never touched",
      row("order:inflight") === "claimed|-|autods_http_408" && row("order:rej") === "rejected|-|autods_http_408" && row("order:done") === "placed|S0|autods_http_408")

    await run(A, lookup, at(5))
    check("second absence too soon (< 30 min) → still only noted", row("order:absent").startsWith("uncertain|-|reconcile:absent_1@"))
    const r3 = await run(A, lookup, at(31))
    check("second absence ≥ 30 min later → confirmed_absent, but STILL uncertain (no automatic new purchase)",
      row("order:absent").startsWith("uncertain|-|reconcile:confirmed_absent@") && r3.confirmedAbsent.includes("order:absent"), row("order:absent"))
    const reclaim = Number(db(`WITH q AS (${SQL.tryClaim.replace("$1", "'order:absent'").replace("$2", "'autods'").replace("$3", "'t'").replace("$4", "'new'")}) SELECT count(*) FROM q`))
    check("…and the purchase cannot be claimed again (only a human resolution can)", reclaim === 0)
    await run(A, lookup, at(60))
    check("re-running after the conclusion changes nothing (idempotent)", row("order:absent").startsWith("uncertain|-|reconcile:confirmed_absent@"))

    // late appearance: absent once, then the supplier's search finds it → placed
    table["order:late"] = { kind: "found", supplierOrderId: "ADS-L" }
    await run(A, lookup, at(31))
    check("absent (even confirmed absent), then found → placed (an absence never outweighs proof)", row("order:late").startsWith("placed|ADS-L|"), row("order:late"))

    // two reconcilers racing on the same claims (real sessions)
    for (let i = 0; i < 5; i++) claim(`order:race${i}`, "uncertain", 20)
    for (let i = 0; i < 5; i++) table[`order:race${i}`] = { kind: "found", supplierOrderId: `ADS-R${i}` }
    const slow = async (id: string) => {
      await new Promise((r) => setTimeout(r, 30))
      return lookup(id)
    }
    const [ra, rb] = await Promise.all([run(A, slow), run(B, slow)])
    const won = ra.found.filter((f) => f.id.startsWith("order:race")).length + rb.found.filter((f) => f.id.startsWith("order:race")).length
    const lost = ra.lostRace.length + rb.lostRace.length
    check("two concurrent reconcilers → each claim concluded exactly ONCE (the other matches no row)", won === 5 && lost === 5, `won ${won}, lost ${lost}`)
    check("…every raced claim placed once with its id", [0, 1, 2, 3, 4].every((i) => row(`order:race${i}`).startsWith(`placed|ADS-R${i}|reconciled_found`)))

    // W7 — the batch engine sent `afb-<batch>-<SFO.id>`, not the order id; a retry in another batch sent a 2nd reference
    claim("order:grp", "uncertain", 20)
    claim("order:grp2", "uncertain", 20)
    claim("order:grp3", "uncertain", 20)
    claim("order:retry", "uncertain", 20)
    db(`INSERT INTO "SupplierFulfillmentOrder" VALUES ('s1','b1'),('s2','b2'),('s3','b3'),('s4','b4'),('s5','b5')`)
    db(`INSERT INTO "SupplierFulfillmentOrderLine" VALUES ('l1','s1','grp'),('l1b','s1','grp2'),('l2','s2','grp3'),('l3','s3','retry'),('l4','s4','retry')`)
    const supplier: Record<string, string> = { "afb-b1-s1": "CJ-1", "afb-b4-s4": "CJ-4" } // reference → supplier order id
    const searched: string[] = []
    const byReference = async (t: LookupTarget): Promise<SupplierLookup> => {
      searched.push(`${t.claimId}=${t.sentReferences.join(",")}`)
      return combineLookups(t.sentReferences.map((ref) => (supplier[ref] ? { kind: "found" as const, supplierOrderId: supplier[ref]! } : { kind: "absent" as const })))
    }
    const rW = await reconcileUncertainClaims({ db: A, channel: "autods", lookup: byReference, now: base })
    check("W7: the reference actually sent (afb-b1-s1) is searched, not only the claim key → found, placed", row("order:grp").startsWith("placed|CJ-1|"), row("order:grp"))
    check("W7: two lines bought in ONE supplier order both resolve to it", row("order:grp2").startsWith("placed|CJ-1|"), row("order:grp2"))
    check("W7: a line retried in a later batch is found under its SECOND reference", row("order:retry").startsWith("placed|CJ-4|"), row("order:retry"))
    check("W7: every candidate absent → only then a (first) absence", row("order:grp3").startsWith("uncertain|-|reconcile:absent_1@"), row("order:grp3"))
    check("W7: the lookup received the order id AND every engine reference, sorted", searched.includes("order:retry=afb-b3-s3,afb-b4-s4,retry"), searched.filter((x) => x.startsWith("order:retry")).join())
    void rW
    // two DIFFERENT supplier orders for one line → never marked from a guess
    claim("order:two", "uncertain", 20)
    db(`INSERT INTO "SupplierFulfillmentOrder" VALUES ('s6','b6'),('s7','b7')`)
    db(`INSERT INTO "SupplierFulfillmentOrderLine" VALUES ('l6','s6','two'),('l7','s7','two')`)
    supplier["afb-b6-s6"] = "CJ-6"
    supplier["afb-b7-s7"] = "CJ-7"
    await reconcileUncertainClaims({ db: A, channel: "autods", lookup: byReference, now: base })
    check("W7: two different supplier orders for one line → lookup error, claim unchanged (a human decides)", row("order:two") === "uncertain|-|autods_http_408", row("order:two"))
    // DIV-5 — a reference recorded at send time (any path, e.g. blind `bd-…`) is searched too
    claim("blind:o9:s1", "uncertain", 20)
    db(`INSERT INTO "SupplierPurchaseSentReference" ("claimId","channel","reference") VALUES ('blind:o9:s1','partner_rest','bd-o9')`)
    supplier["bd-o9"] = "P-9"
    await reconcileUncertainClaims({ db: A, channel: "autods", lookup: byReference, now: base })
    check("DIV-5: a blind claim is found under the reference recorded at send time (bd-o9)", row("blind:o9:s1").startsWith("placed|P-9|"), row("blind:o9:s1"))
    // the REAL store method (sqlClaimStore) writes them: idempotent, one row per (claim, reference)
    const store = sqlClaimStore(A as never)
    await store.recordSentReferences!(["order:rec1", "order:rec2"], "cj", ["afb-x-1", "afb-x-1", " "].filter((r) => r.trim()))
    await store.recordSentReferences!(["order:rec1", "order:rec2"], "cj", ["afb-x-1"])
    check("DIV-5: sqlClaimStore.recordSentReferences → one row per key × reference, a resend adds nothing", db(`SELECT count(*) FROM "SupplierPurchaseSentReference" WHERE "reference" = 'afb-x-1'`) === "2")

    // recorded-reference table unreadable → nothing concluded either
    claim("order:norec", "uncertain", 20)
    db(`ALTER TABLE "SupplierPurchaseSentReference" RENAME TO "SPSR_gone"`)
    await reconcileUncertainClaims({ db: A, channel: "autods", lookup: byReference, now: base })
    check("DIV-5: recorded references unreadable → lookup error, nothing noted", row("order:norec") === "uncertain|-|autods_http_408", row("order:norec"))
    db(`ALTER TABLE "SPSR_gone" RENAME TO "SupplierPurchaseSentReference"`)

    // reference table unreadable → nothing concluded (never a false absence from fewer references)
    claim("order:noref", "uncertain", 20)
    db(`ALTER TABLE "SupplierFulfillmentOrderLine" RENAME TO "SFOL_gone"`)
    await reconcileUncertainClaims({ db: A, channel: "autods", lookup: byReference, now: base })
    check("W7: references unreadable → lookup error, nothing noted (no false absence)", row("order:noref") === "uncertain|-|autods_http_408", row("order:noref"))
    db(`ALTER TABLE "SFOL_gone" RENAME TO "SupplierFulfillmentOrderLine"`)
  } finally {
    await A.close().catch(() => undefined)
    await B.close().catch(() => undefined)
    admin(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`)
  }
  console.log(failures === 0 ? `ALL ${passes} CHECKS PASSED` : `${failures} FAILED, ${passes} passed`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error(e)
  try {
    admin(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`)
  } catch {}
  process.exit(3)
})
