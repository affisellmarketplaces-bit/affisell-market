/**
 * ORDER MONEY FENCE of the supplier-purchase claim on a REAL PostgreSQL (local throwaway database only): the app's real
 * claim store (`sqlClaimStore`) and guard (`guardSupplierPurchase`) run through real psql sessions racing a refund.
 *
 *   PGHOST=/tmp PGPORT=55432 PGUSER=postgres npx tsx --tsconfig tsconfig.json scripts/sql/test-supplier-purchase-order-fence.ts
 *
 * It creates its own database (`spfence_<random>`), the claim table from the #35 migration, a minimal provider table
 * and a SCRATCH copy of the order columns the fence reads ("SpFenceOrder" — the store's SQL is rewritten from "Order"
 * to it, so no statement of this file ever writes the real table name). The database is dropped at the end.
 * Interleavings are FORCED: the second session is seen waiting in pg_stat_activity before the first one commits.
 */
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"

import {
  guardSupplierPurchase,
  sqlClaimStore,
  SUPPLIER_PURCHASE_CLAIM_SQL as SQL,
} from "../../lib/supplier-purchase/guard.server"
import {
  CLOSED_ORDER_PURCHASE_SQL,
  classifyClosedOrderPurchase,
  ORDER_FENCE_SQL,
  type ClosedOrderPurchaseRow,
} from "../../lib/supplier-purchase/order-fence"
import { ATTACH_SUPPLIER_ORDER_SQL } from "../../lib/supplier-purchase/reconcile"
import { PsqlSession } from "./lib/psql-session"

const host = process.env.PGHOST ?? ""
if (!/^(\/|localhost$|127\.0\.0\.1$)/.test(host)) {
  console.error("refused: PGHOST must be a local socket dir or localhost")
  process.exit(2)
}
const DB = `spfence_${Math.random().toString(36).slice(2, 8)}`
const admin = (sql: string, db = "postgres") =>
  execFileSync("psql", ["-qAtX", "-v", "ON_ERROR_STOP=1", "-d", db, "-c", sql], { encoding: "utf8" }).trim()
const T = `"SpFenceOrder"`
const rw = (sql: string) => sql.replaceAll(`"Order"`, T)

type Raw = {
  $queryRawUnsafe<R = unknown>(sql: string, ...v: unknown[]): Promise<R>
  $executeRawUnsafe(sql: string, ...v: unknown[]): Promise<number>
}
/** The app's raw client, pointed at the scratch order table. */
function scoped(s: PsqlSession): Raw & { $transaction<R>(fn: (tx: Raw) => Promise<R>): Promise<R> } {
  const wrap = (x: Raw): Raw => ({
    $queryRawUnsafe: (sql, ...v) => x.$queryRawUnsafe(rw(sql), ...v),
    $executeRawUnsafe: (sql, ...v) => x.$executeRawUnsafe(rw(sql), ...v),
  })
  return { ...wrap(s), $transaction: (fn) => s.$transaction((tx) => fn(wrap(tx))) }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
let failures = 0
let passes = 0
function check(name: string, ok: boolean, detail = "") {
  if (ok) passes += 1
  else failures += 1
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`)
}
const db = (sql: string) => admin(sql, DB)
const claimRow = (key: string) =>
  db(`SELECT coalesce(string_agg("status" || '/' || coalesce("paidCents"::text, '-'), ','), 'none') FROM "SupplierPurchaseClaim" WHERE "id" = '${key}'`)
const wallet = () => Number(db(`SELECT "walletBalanceCents" FROM "FulfillmentProvider" WHERE "id" = 'prov'`))
const order = (id: string, status: string, settlement: string) =>
  db(`INSERT INTO ${T} ("id", "status", "paymentSettlementStatus") VALUES ('${id}', '${status}', '${settlement}')`)

async function pidOf(s: PsqlSession): Promise<number> {
  const [r] = await s.$queryRawUnsafe<Array<{ pid: number }>>("SELECT pg_backend_pid() AS pid")
  return r!.pid
}
async function waitsOnLock(pid: number): Promise<boolean> {
  for (let i = 0; i < 100; i++) {
    if (db(`SELECT wait_event_type FROM pg_stat_activity WHERE pid = ${pid}`) === "Lock") return true
    await sleep(50)
  }
  return false
}

/** Session B opens a refund (UPDATE, uncommitted), runs `during`, then commits (or rolls back). */
async function withRefundInFlight<R>(
  b: PsqlSession,
  id: string,
  during: () => Promise<R>,
  outcome: "commit" | "rollback" = "commit",
): Promise<R> {
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
  let opened!: () => void
  const isOpen = new Promise<void>((r) => (opened = r))
  const tx = b
    .$transaction(async (tx) => {
      await tx.$executeRawUnsafe(
        `UPDATE ${T} SET "status" = 'refunded', "paymentSettlementStatus" = 'REFUNDED' WHERE "id" = '${id}'`,
      )
      opened()
      await gate
      if (outcome === "rollback") throw new Error("refund rolled back")
    })
    .catch(() => undefined)
  await isOpen
  const r = await during()
  release()
  await tx
  return r
}

const ENV = {
  SUPPLIER_PURCHASES_ENABLED: "true",
  SUPPLIER_PURCHASE_CHANNELS: "cj,supplier_payment",
  SUPPLIER_PURCHASE_DAILY_LIMITS: "cj=unlimited,supplier_payment=unlimited",
}

async function main() {
  admin(`CREATE DATABASE ${DB}`)
  process.env.PGDATABASE = DB
  db(readFileSync("prisma/migrations/20261127120000_supplier_purchase_claim/migration.sql", "utf8"))
  db(`CREATE TABLE "FulfillmentProvider" ("id" text PRIMARY KEY, "walletBalanceCents" int NOT NULL)`)
  db(`CREATE TABLE ${T} ("id" text PRIMARY KEY, "status" text NOT NULL, "paymentSettlementStatus" text NOT NULL, "autodsOrderId" text UNIQUE, "autodsStatus" text)`)
  db(`INSERT INTO "FulfillmentProvider" VALUES ('prov', 10000)`)

  const A = new PsqlSession()
  const B = new PsqlSession()
  const storeA = sqlClaimStore(scoped(A))
  const storeB = sqlClaimStore(scoped(B))
  try {
    // 1 CONTROL — #35's claim statement alone has no order condition: a refunded order is claimed.
    order("o_ctrl", "refunded", "REFUNDED")
    const ctrl = Number(db(`WITH q AS (${SQL.tryClaim.replace("$1", "'order:o_ctrl'").replace("$2", "'cj'").replace("$3", "'ctrl'").replace("$4", "'t0'")}) SELECT count(*) FROM q`))
    check("CONTROL: #35's claim statement alone claims a REFUNDED order (the gap this fixes)", ctrl === 1, claimRow("order:o_ctrl"))

    // 2 refund committed before the claim
    order("o_ref", "refunded", "REFUNDED")
    const r2 = await storeA.tryClaimAll(["order:o_ref"], "cj", "t", "t2")
    check("refunded order → claim refused order_closed, nothing claimed", typeof r2 === "object" && r2.orderNotPurchasable === "order_closed:o_ref" && claimRow("order:o_ref") === "none", JSON.stringify(r2))

    // 3 refund IN FLIGHT: the claim waits for it, then sees the refunded row
    order("o_fly", "paid", "PAID")
    const pidA = await pidOf(A)
    const r3 = await withRefundInFlight(B, "o_fly", async () => {
      const p = storeA.tryClaimAll(["order:o_fly"], "cj", "t", "t3")
      const waited = await waitsOnLock(pidA)
      return { waited, p }
    })
    const r3v = await r3.p
    check("refund in flight → the claim WAITS for it (seen in pg_stat_activity)", r3.waited)
    check("…then is refused order_closed, nothing claimed", typeof r3v === "object" && claimRow("order:o_fly") === "none", JSON.stringify(r3v))

    // 4 refund rolled back → the claim goes through
    order("o_rb", "paid", "PAID")
    const r4 = await withRefundInFlight(B, "o_rb", async () => {
      const p = storeA.tryClaimAll(["order:o_rb"], "cj", "t", "t4")
      return { waited: await waitsOnLock(pidA), p }
    }, "rollback")
    const r4v = await r4.p
    check("refund rolled back → the waiting claim goes through (no false refusal)", r4.waited && r4v === true && claimRow("order:o_rb") === "claimed/-", String(r4v))

    // 5 dispute / unpaid / missing / further in the pipeline
    order("o_disp", "disputed", "PAID")
    order("o_unpaid", "pending_payment", "PENDING")
    order("o_prep", "preparing", "PAID")
    order("o_cancel", "cancelled", "CANCELLED")
    const r5 = await storeA.tryClaimAll(["order:o_disp"], "cj", "t", "t5")
    check("disputed order → refused dispute_open", typeof r5 === "object" && r5.orderNotPurchasable === "dispute_open:o_disp", JSON.stringify(r5))
    const r5b = await storeA.tryClaimAll(["order:o_unpaid"], "cj", "t", "t5b")
    check("never-paid order → refused order_unpaid", typeof r5b === "object" && r5b.orderNotPurchasable === "order_unpaid:o_unpaid", JSON.stringify(r5b))
    const r5c = await storeA.tryClaimAll(["order:o_missing"], "cj", "t", "t5c")
    check("missing order row → refused (fail-closed)", typeof r5c === "object" && r5c.orderNotPurchasable === "order_missing:o_missing", JSON.stringify(r5c))
    const r5d = await storeA.tryClaimAll(["order:o_prep"], "cj", "t", "t5d")
    check("order already 'preparing' (not a money reason) → claimed", r5d === true, String(r5d))
    order("o_ok1", "paid", "PAID")
    const r5f = await storeA.tryClaimAll(["order:o_ok1", "order:o_cancel"], "cj", "t", "t5f")
    check("multi-line purchase with ONE cancelled line → whole purchase refused, no key claimed", typeof r5f === "object" && claimRow("order:o_ok1") === "none", `${JSON.stringify(r5f)}`)
    const r5g = await storeA.tryClaimAll(["blind:x:sup"], "cj", "t", "t5g")
    check("non-order key (blind:) → not fenced, claimed as before", r5g === true)

    // 6 two concurrent claims on one paid order: FOR SHARE locks do not block each other, the claim still has ONE winner
    order("o_dup", "paid", "PAID")
    const [c1, c2] = await Promise.all([
      storeA.tryClaimAll(["order:o_dup"], "cj", "t", "t6a"),
      storeB.tryClaimAll(["order:o_dup"], "cj", "t", "t6b"),
    ])
    check("two concurrent claims on a paid order → exactly one winner", [c1, c2].filter((x) => x === true).length === 1, `${String(c1)} / ${String(c2)}`)

    // 7 wallet debit: refund committed between the claim and the payment → nothing debited
    order("o_pay", "paid", "PAID")
    check("claim on a paid order", (await storeA.tryClaimAll(["order:o_pay"], "supplier_payment", "t", "t7")) === true)
    db(`UPDATE ${T} SET "status" = 'refunded', "paymentSettlementStatus" = 'REFUNDED' WHERE "id" = 'o_pay'`)
    const w0 = wallet()
    const d7 = await storeA.debitWalletForClaim(["order:o_pay"], "t7", "prov", 2500)
    check("refund after the claim, before the payment → debit refused, wallet untouched, claim unpaid", d7 === "order_not_purchasable" && wallet() === w0 && claimRow("order:o_pay") === "claimed/-", `${d7}, wallet ${wallet()}`)

    // 8 wallet debit with a refund IN FLIGHT: waits, then refused
    order("o_pay2", "paid", "PAID")
    await storeA.tryClaimAll(["order:o_pay2"], "supplier_payment", "t", "t8")
    const w1 = wallet()
    const r8 = await withRefundInFlight(B, "o_pay2", async () => {
      const p = storeA.debitWalletForClaim(["order:o_pay2"], "t8", "prov", 2500)
      return { waited: await waitsOnLock(pidA), p }
    })
    const d8 = await r8.p
    check("refund in flight during the wallet debit → debit waits, then refused, wallet untouched", r8.waited && d8 === "order_not_purchasable" && wallet() === w1, `${d8}, waited ${r8.waited}`)

    // 9 the fence never REFUSES a refund: a refund arriving while a claim holds the row only waits for its commit
    order("o_hold", "paid", "PAID")
    const pidB = await pidOf(B)
    let releaseA!: () => void
    const gateA = new Promise<void>((r) => (releaseA = r))
    let heldA!: () => void
    const isHeld = new Promise<void>((r) => (heldA = r))
    const txA = A.$transaction(async (tx) => {
      await tx.$queryRawUnsafe(rw(ORDER_FENCE_SQL.lock), ["o_hold"])
      heldA()
      await gateA
    })
    await isHeld
    const refundB = B.$executeRawUnsafe(
      `UPDATE ${T} SET "status" = 'refunded', "paymentSettlementStatus" = 'REFUNDED' WHERE "id" = 'o_hold'`,
    )
    const refundWaited = await waitsOnLock(pidB)
    releaseA()
    await txA
    const n9 = await refundB
    check("a refund during a claim transaction is only DELAYED (waits for the commit), then applied", refundWaited && n9 === 1 && db(`SELECT "status" FROM ${T} WHERE "id" = 'o_hold'`) === "refunded", `waited ${refundWaited}, rows ${n9}`)

    // 10 a HELD claim continued later (worker) after a refund → blocked before the supplier call; a paid claim → uncertain
    order("o_held", "paid", "PAID")
    await storeA.tryClaimAll(["order:o_held"], "supplier_payment", "t", "t10")
    check("held claim paid from the wallet", (await storeA.debitWalletForClaim(["order:o_held"], "t10", "prov", 1000)) === "debited")
    db(`UPDATE ${T} SET "status" = 'refunded', "paymentSettlementStatus" = 'REFUNDED' WHERE "id" = 'o_held'`)
    let sent = 0
    const g10 = await guardSupplierPurchase(
      { channel: "cj", path: "worker", keys: ["order:o_held"], heldToken: "t10", env: ENV, store: storeA },
      async () => {
        sent += 1
        return { kind: "placed", supplierOrderId: "SUP-1", value: null }
      },
    )
    check("held claim after a refund → supplier NOT called, blocked order_not_purchasable", sent === 0 && g10.kind === "blocked" && g10.decision.reason === "order_not_purchasable", JSON.stringify(g10))
    check("…the PAID claim is now 'uncertain' (money to recover, visible in the report)", claimRow("order:o_held") === "uncertain/1000", claimRow("order:o_held"))

    // 11 the guard end to end on a paid order still places (no regression)
    order("o_e2e", "paid", "PAID")
    const g11 = await guardSupplierPurchase({ channel: "cj", path: "e2e", keys: ["order:o_e2e"], env: ENV, store: storeA }, async () => ({
      kind: "placed",
      supplierOrderId: "SUP-2",
      value: null,
    }))
    check("paid order end to end → placed (no regression)", g11.kind === "sent" && claimRow("order:o_e2e") === "placed/-", JSON.stringify(g11))

    // 12 refund AFTER placement (the buyer's right) → reported, never silent
    db(`UPDATE ${T} SET "status" = 'refunded', "paymentSettlementStatus" = 'REFUNDED' WHERE "id" = 'o_e2e'`)
    const rows = await scoped(A).$queryRawUnsafe<ClosedOrderPurchaseRow[]>(CLOSED_ORDER_PURCHASE_SQL)
    const found = rows.map(classifyClosedOrderPurchase).filter((x) => x !== null)
    const kinds = Object.fromEntries(found.map((f) => [f!.orderId, f!.kind]))
    check("report: placed then refunded → placed_on_closed_order", kinds["o_e2e"] === "placed_on_closed_order", JSON.stringify(kinds))
    check("report: paid claim on a refunded order → paid_on_closed_order", kinds["o_held"] === "paid_on_closed_order")
    check("report: claims on paid / preparing orders are NOT reported", !("o_rb" in kinds) && !("o_prep" in kinds) && !("o_dup" in kinds))
    check("report: the CONTROL claim (refunded, in flight) is reported", kinds["o_ctrl"] === "in_flight_on_closed_order")

    // 13 orphan supplier event (A's review D2): attach an UNCERTAIN claim to the supplier's id — idempotent, narrow
    order("o_orph", "paid", "PAID")
    await storeA.tryClaimAll(["order:o_orph"], "autods", "t", "t13")
    await storeA.settleAll(["order:o_orph"], "t13", "uncertain", null, "autods_http_408")
    const att = (key: string, ch: string, id: string) => A.$executeRawUnsafe(ATTACH_SUPPLIER_ORDER_SQL, key, ch, id)
    check("orphan event: another channel never attaches", (await att("order:o_orph", "cj", "ADS-X")) === 0)
    check("orphan event: uncertain claim → placed with the supplier id", (await att("order:o_orph", "autods", "ADS-X")) === 1 && db(`SELECT "status" || '/' || "supplierOrderId" FROM "SupplierPurchaseClaim" WHERE "id" = 'order:o_orph'`) === "placed/ADS-X")
    check("orphan event: a second delivery changes nothing", (await att("order:o_orph", "autods", "ADS-Y")) === 0 && db(`SELECT "supplierOrderId" FROM "SupplierPurchaseClaim" WHERE "id" = 'order:o_orph'`) === "ADS-X")
    order("o_rej", "paid", "PAID")
    await storeA.tryClaimAll(["order:o_rej"], "autods", "t", "t14")
    await storeA.settleAll(["order:o_rej"], "t14", "rejected", null, "autods_http_400")
    check("orphan event: a REFUSED purchase is never attached (stays re-claimable only through a new claim)", (await att("order:o_rej", "autods", "ADS-Z")) === 0 && claimRow("order:o_rej") === "rejected/-")

    // 15 R1 / R4 on real sessions: a signed webhook ATTACHES the AutoDS id (claim + order, one transaction, held open)
    // while our create call answers. The conditional writes of submit-paid-order.ts, as SQL (Prisma `where` with
    // `autodsOrderId: null` / `OR [null, same id]`): they must wait for the attachment and then touch nothing.
    order("o_r1", "paid", "PAID")
    db(`UPDATE ${T} SET "autodsStatus" = 'PENDING' WHERE "id" = 'o_r1'`)
    await storeA.tryClaimAll(["order:o_r1"], "autods", "t", "t15")
    const pidA15 = await pidOf(A)
    let releaseB!: () => void
    const gateB = new Promise<void>((r) => (releaseB = r))
    let attachedOpen!: () => void
    const isAttachedOpen = new Promise<void>((r) => (attachedOpen = r))
    const attachTx = B.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(ATTACH_SUPPLIER_ORDER_SQL, "order:o_r1", "autods", "ADS-W")
      await tx.$executeRawUnsafe(
        `UPDATE ${T} SET "autodsOrderId" = 'ADS-W', "autodsStatus" = 'PROCESSING' WHERE "id" = 'o_r1' AND "autodsOrderId" IS NULL AND "autodsStatus" IN ('UNCERTAIN', 'PENDING')`,
      )
      attachedOpen()
      await gateB
    })
    await isAttachedOpen
    const markUncertain = A.$executeRawUnsafe(
      `UPDATE ${T} SET "autodsStatus" = 'UNCERTAIN' WHERE "id" = 'o_r1' AND "autodsOrderId" IS NULL`,
    )
    const waited15 = await waitsOnLock(pidA15)
    releaseB()
    await attachTx
    const n15 = await markUncertain
    check("R1 (real PG): markUncertain WAITS for an in-flight attachment, then writes nothing", waited15 && n15 === 0,
      `waited ${waited15}, rows ${n15}`)
    check("…PROCESSING and the real id are kept; claim placed",
      db(`SELECT "autodsOrderId" || '/' || "autodsStatus" FROM ${T} WHERE "id" = 'o_r1'`) === "ADS-W/PROCESSING" && claimRow("order:o_r1") === "placed/-")
    const n15b = await A.$executeRawUnsafe(
      `UPDATE ${T} SET "autodsOrderId" = 'ADS-Y', "autodsStatus" = 'PROCESSING' WHERE "id" = 'o_r1' AND ("autodsOrderId" IS NULL OR "autodsOrderId" = 'ADS-Y')`,
    )
    check("R4 (real PG): a different id answered later never replaces the attached one", n15b === 0 && db(`SELECT "autodsOrderId" FROM ${T} WHERE "id" = 'o_r1'`) === "ADS-W")
    const n15c = await A.$executeRawUnsafe(
      `UPDATE ${T} SET "autodsOrderId" = 'ADS-W', "autodsStatus" = 'PROCESSING' WHERE "id" = 'o_r1' AND ("autodsOrderId" IS NULL OR "autodsOrderId" = 'ADS-W')`,
    )
    check("R4 (real PG): the SAME id answered is an idempotent replay (1 row, unchanged value)", n15c === 1)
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
