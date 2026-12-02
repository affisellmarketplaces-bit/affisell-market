/**
 * Replay of A's simulation v1.1 scenario CLASS ("supplier order without reservation → the guard re-claims and buys
 * again") against B's real SQL, on a REAL PostgreSQL (local throwaway DB). A's own lab (commit d0969740a) is local to
 * A and not reachable here: this is an independent re-implementation of the scenario, not A's code.
 *
 *   PGHOST=/tmp PGPORT=55432 PGUSER=postgres npx tsx --tsconfig tsconfig.json scripts/sql/sim-autods-double-purchase.ts [seeds=200] [orders=40]
 *
 * Per seed, 40 orders; each step sequence is drawn by a seeded PRNG and replayed IDENTICALLY in two modes:
 *   - adversarial start (25 %): the order is bought at AutoDS through a path WITHOUT a claim (legacy feed, manual buy);
 *     AutoDS later sends a SIGNED event carrying our id;
 *   - the engine tries to buy every order 1–2 times (REAL tryClaim SQL: a purchase happens only if the claim is taken);
 *   - some orders get refunded (15 %) at a random point;
 *   - event delivery: mode OLD = ATTACH only (pre-C7 #76); mode C7 = ATTACH, then BLOCK_KEY_FROM_SUPPLIER_EVENT_SQL.
 * Counted: double purchases (two supplier orders for one order), purchases on refunded orders, healthy orders bought
 * exactly once (positive control: C7 must not block a legitimate purchase).
 */
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"

import { SUPPLIER_PURCHASE_CLAIM_SQL as SQL } from "../../lib/supplier-purchase/guard.server"
import { ATTACH_SUPPLIER_ORDER_SQL, BLOCK_KEY_FROM_SUPPLIER_EVENT_SQL } from "../../lib/supplier-purchase/reconcile"
import { assertLocalPg, withThrowawayDb } from "./lib/race-bench"

assertLocalPg()
const SEEDS = Number(process.argv[2] ?? 200)
const ORDERS = Number(process.argv[3] ?? 40)
const lit = (v: string) => `'${v.replace(/'/g, "''")}'`
const bind = (sql: string, ps: string[]) => sql.replace(/\$(\d+)/g, (_, n: string) => ps[Number(n) - 1]!)
function prng(seed: number) {
  let a = seed >>> 0
  return () => ((a = (a * 1664525 + 1013904223) >>> 0) / 2 ** 32)
}

type Step = { kind: "legacy_buy" | "engine_buy" | "event" | "refund"; order: string }
type Mode = "old" | "c7" | "c7_precall_no_adapter" | "c7_precall_adapter" | "c7_precall_adapter_manual_reserved"
/** Orders created before the end of the feed / manual era (only those can have been bought without a claim). */
const legacyOf = new Map<string, boolean>()
function draw(seed: number): Step[] {
  const r = prng(seed)
  const steps: Step[] = []
  for (let i = 0; i < ORDERS; i++) {
    const o = `s${seed}_o${i}`
    const legacy = r() < 0.5
    legacyOf.set(o, legacy)
    if (legacy && r() < 0.5) steps.push({ kind: "legacy_buy", order: o }, { kind: "event", order: o })
    steps.push({ kind: "engine_buy", order: o })
    if (r() < 0.5) steps.push({ kind: "engine_buy", order: o })
    if (r() < 0.15) steps.push({ kind: "refund", order: o })
  }
  // shuffle, keeping each order's "event" after its "legacy_buy"
  for (let i = steps.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1))
    ;[steps[i], steps[j]] = [steps[j]!, steps[i]!]
  }
  const seen = new Set<string>()
  const ordered: Step[] = []
  const deferred: Step[] = []
  for (const s of steps) {
    if (s.kind === "event" && !seen.has(s.order)) deferred.push(s)
    else ordered.push(s)
    if (s.kind === "legacy_buy") {
      seen.add(s.order)
      const d = deferred.findIndex((x) => x.order === s.order)
      if (d >= 0) ordered.push(...deferred.splice(d, 1))
    }
  }
  return ordered
}

function sqlFor(s: Step, mode: Mode): string {
  const key = lit(`order:${s.order}`)
  const oid = lit(s.order)
  if (s.kind === "refund") return `UPDATE "Ord" SET "status" = 'refunded', "settlement" = 'REFUNDED' WHERE "id" = ${oid};`
  if (s.kind === "legacy_buy") {
    if (mode !== "c7_precall_adapter_manual_reserved") return `INSERT INTO "SupplierOrder" ("orderId", "via") VALUES (${oid}, 'no_claim');`
    // Hypothesis H (to be confirmed by D/A): the historical feed only bought at order creation, i.e. before the engine
    // ever touched the order (no claim yet) and it is retired by #76. A claimless buy AFTER a claim exists is therefore
    // a PERSON, who now goes through lib/supplier-purchase/manual-reservation.ts: the REAL tryClaim SQL, buys only if
    // the claim is taken and the order is still paid, then settles `placed`.
    const take = bind(SQL.tryClaim, [key, "'autods'", "'manual.ops'", lit(`man_${s.order}_${Math.random().toString(36).slice(2, 7)}`)])
    return `DO $sim$ BEGIN
IF NOT EXISTS (SELECT 1 FROM "SupplierPurchaseClaim" WHERE "id" = ${key}) THEN
  INSERT INTO "SupplierOrder" ("orderId", "via") VALUES (${oid}, 'no_claim');
ELSE
  WITH c AS (${take})
  INSERT INTO "SupplierOrder" ("orderId", "via") SELECT ${oid}, 'manual' FROM c, "Ord" o WHERE o."id" = ${oid} AND o."status" = 'paid';
  UPDATE "SupplierPurchaseClaim" SET "status" = 'placed', "supplierOrderId" = 'MAN-' || "id", "token" = NULL WHERE "id" = ${key} AND "status" = 'claimed' AND "path" = 'manual.ops';
END IF;
END $sim$;`
  }
  const mark = s.kind === "event" ? `INSERT INTO "EventSeen" ("orderId") VALUES (${oid});\n` : ""
  if (s.kind === "engine_buy") {
    // PRE-CALL protection (lib/autods/pre-call-check.ts), evaluated under the claim:
    //   no adapter → a legacy-era order is never sent (goes to ops);
    //   adapter → an order that already exists at AutoDS (bought without claim) is attached, not re-bought.
    const legacy = legacyOf.get(s.order) === true
    if (mode === "c7_precall_no_adapter" && legacy) return `INSERT INTO "ManualQueue" ("orderId") VALUES (${oid}) ON CONFLICT DO NOTHING;`
    const lookupGuard =
      mode === "c7_precall_adapter" || mode === "c7_precall_adapter_manual_reserved"
        ? ` AND NOT EXISTS (SELECT 1 FROM "SupplierOrder" x WHERE x."orderId" = ${oid} AND x."via" = 'no_claim')`
        : ""
    // the engine's order money fence + the REAL claim: buys only an open order whose claim it takes
    return `WITH c AS (${bind(SQL.tryClaim, [key, "'autods'", "'autods.submit'", lit(`tok_${s.order}_${Math.random().toString(36).slice(2, 7)}`)])})
INSERT INTO "SupplierOrder" ("orderId", "via") SELECT ${oid}, 'engine' FROM c, "Ord" o WHERE o."id" = ${oid} AND o."status" = 'paid'${lookupGuard};
UPDATE "SupplierPurchaseClaim" SET "status" = 'placed', "supplierOrderId" = 'ENG-' || "id", "token" = NULL WHERE "id" = ${key} AND "status" = 'claimed';`
  }
  // signed AutoDS event carrying our id
  const attach = `${mark}UPDATE "SupplierPurchaseClaim" SET "status" = 'placed', "supplierOrderId" = 'ADS-' || ${oid} WHERE ${bind(ATTACH_SUPPLIER_ORDER_SQL.split("WHERE")[1]!, [key, "'autods'"])};`
  if (mode === "old") return attach
  const status = `(SELECT CASE WHEN "status" = 'paid' THEN 'placed' ELSE 'uncertain' END FROM "Ord" WHERE "id" = ${oid})`
  return `${attach}
${bind(BLOCK_KEY_FROM_SUPPLIER_EVENT_SQL, [key, "'autods'", `'ADS-' || ${oid}`, status, "'sim'"])};`
}

async function main() {
  await withThrowawayDb("autodssim", async ({ q }) => {
    q(readFileSync("prisma/migrations/20261127120000_supplier_purchase_claim/migration.sql", "utf8"))
    q(`CREATE TABLE "Ord" ("id" text PRIMARY KEY, "status" text NOT NULL, "settlement" text NOT NULL, "adversarial" boolean NOT NULL)`)
    q(`CREATE SEQUENCE "step_seq"`)
    q(`CREATE TABLE "ManualQueue" ("orderId" text PRIMARY KEY)`)
    q(`CREATE TABLE "SupplierOrder" ("id" serial PRIMARY KEY, "orderId" text NOT NULL, "via" text NOT NULL, "seq" bigint NOT NULL DEFAULT nextval('step_seq'))`)
    q(`CREATE TABLE "EventSeen" ("id" serial PRIMARY KEY, "orderId" text NOT NULL, "seq" bigint NOT NULL DEFAULT nextval('step_seq'))`)
    const result: Record<string, Record<string, number>> = {}
    for (const mode of ["old", "c7", "c7_precall_no_adapter", "c7_precall_adapter", "c7_precall_adapter_manual_reserved"] as const) {
      q(`TRUNCATE "Ord", "SupplierOrder", "SupplierPurchaseClaim", "EventSeen", "ManualQueue"`)
      for (let seed = 1; seed <= SEEDS; seed++) {
        const steps = draw(seed)
        const adv = new Set(steps.filter((s) => s.kind === "legacy_buy").map((s) => s.order))
        const orders = [...new Set(steps.map((s) => s.order))]
        const script = [
          `INSERT INTO "Ord" VALUES ${orders.map((o) => `(${lit(o)}, 'paid', 'PAID', ${adv.has(o)})`).join(",")};`,
          ...steps.map((s) => sqlFor(s, mode)),
        ].join("\n")
        execFileSync("psql", ["-qAtX", "-v", "ON_ERROR_STOP=1", "-d", process.env.PGDATABASE!], { input: script, encoding: "utf8" })
      }
      const n = (sql: string) => Number(q(sql))
      result[mode] = {
        orders: n(`SELECT count(*) FROM "Ord"`),
        adversarial: n(`SELECT count(*) FROM "Ord" WHERE "adversarial"`),
        double_purchases: n(`SELECT count(*) FROM (SELECT "orderId" FROM "SupplierOrder" GROUP BY 1 HAVING count(*) > 1) d`),
        // the decisive split: the engine bought AFTER the signed event was delivered (C7 can and must prevent it)
        // vs BEFORE any event (nothing on our side knew the order existed: detection only, no prevention possible)
        double_after_event: n(`SELECT count(DISTINCT s."orderId") FROM "SupplierOrder" s WHERE s."via" = 'engine' AND EXISTS (SELECT 1 FROM "SupplierOrder" x WHERE x."orderId" = s."orderId" AND x."via" = 'no_claim') AND EXISTS (SELECT 1 FROM "EventSeen" e WHERE e."orderId" = s."orderId" AND e."seq" < s."seq")`),
        double_without_reservation: n(`SELECT count(DISTINCT s."orderId") FROM "SupplierOrder" s WHERE s."via" = 'engine' AND EXISTS (SELECT 1 FROM "SupplierOrder" x WHERE x."orderId" = s."orderId" AND x."via" = 'no_claim')`),
        healthy_bought_once: n(`SELECT count(*) FROM "Ord" o WHERE NOT o."adversarial" AND o."status" = 'paid' AND (SELECT count(*) FROM "SupplierOrder" s WHERE s."orderId" = o."id") = 1`),
        healthy_paid: n(`SELECT count(*) FROM "Ord" o WHERE NOT o."adversarial" AND o."status" = 'paid'`),
        // who bought FIRST: the claimless buy (feed / manual) then the engine = preventable by a pre-call check;
        // the engine first then a claimless buy = a human / the legacy feed re-buying what we bought: not our call
        double_claimless_first: n(`SELECT count(DISTINCT e."orderId") FROM "SupplierOrder" e JOIN "SupplierOrder" x ON x."orderId" = e."orderId" AND x."via" = 'no_claim' WHERE e."via" = 'engine' AND x."seq" < e."seq"`),
        double_engine_first: n(`SELECT count(DISTINCT e."orderId") FROM "SupplierOrder" e JOIN "SupplierOrder" x ON x."orderId" = e."orderId" AND x."via" = 'no_claim' WHERE e."via" = 'engine' AND x."seq" > e."seq"`),
        sent_to_ops_instead: n(`SELECT count(*) FROM "ManualQueue"`),
        manual_reserved_buys: n(`SELECT count(*) FROM "SupplierOrder" WHERE "via" = 'manual'`),
        healthy_paid_unbought: n(`SELECT count(*) FROM "Ord" o WHERE NOT o."adversarial" AND o."status" = 'paid' AND NOT EXISTS (SELECT 1 FROM "SupplierOrder" s WHERE s."orderId" = o."id")`),
      }
    }
    console.log(JSON.stringify(result, null, 2))
    const ok =
      result.old!.double_after_event > 0 && // the simulation SEES the bug on the old clause
      result.c7!.double_after_event === 0 && // C7 prevents every double purchase it CAN see
      result.c7_precall_no_adapter!.double_purchases === 0 && // pre-call: none left, even before any signal
      result.c7_precall_adapter!.double_claimless_first === 0 && // the engine never re-buys what exists at AutoDS
      result.c7_precall_adapter!.double_purchases === result.c7_precall_adapter!.double_engine_first &&
      result.c7_precall_adapter!.healthy_bought_once === result.old!.healthy_bought_once && // with a lookup: no cost
      result.c7!.healthy_bought_once === result.old!.healthy_bought_once &&
      result.c7_precall_adapter_manual_reserved!.double_purchases === 0 && // a person goes through the reservation
      result.c7_precall_adapter_manual_reserved!.healthy_bought_once === result.old!.healthy_bought_once
    console.log(ok ? "SIMULATION: PASS" : "SIMULATION: FAIL")
    process.exit(ok ? 0 : 1)
  })
}
main().catch((e) => {
  console.error(e)
  process.exit(3)
})
