/**
 * Step-5 CONTRACT proof (session B → A) on a REAL PostgreSQL — local throwaway database only.
 *
 *   PGHOST=/tmp PGPORT=55432 PGUSER=postgres npx tsx --tsconfig tsconfig.json scripts/sql/test-transition-contract.ts
 *
 * The journal table is a STAND-IN (A owns the real one and its migration): one row per transition key, unique. The
 * outbox is the REAL #75 table (migration applied) written with the REAL `enqueueSql`. Keys come from the REAL
 * contract module (`transitionKey`, `outboxEntryFor`, `effectsAllowed`). Proves, in ONE transaction per transition:
 *   unique legitimate transitions · two refunds from two Stripe events are two facts · a repeated event is a no-op ·
 *   a refusal is journaled with no effect · a rolled-back business write leaves neither journal nor outbox row.
 */
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"

import { enqueueSql } from "../../lib/reliability/outbox-sql"
import { effectsAllowed, outboxEntryFor, transitionKey, type TransitionInput } from "../../lib/reliability/transition-journal-contract"

if (!/^(\/|localhost$|127\.0\.0\.1$)/.test(process.env.PGHOST ?? "")) {
  console.error("refused: PGHOST must be a local socket dir or localhost")
  process.exit(2)
}
const DB = `trcontract_${process.pid}`
const psql = (sql: string, db = DB) => execFileSync("psql", ["-qAtX", "-v", "ON_ERROR_STOP=1", "-d", db, "-c", sql], { encoding: "utf8" }).trim()
const lit = (v: unknown) => (v === null || v === undefined ? "NULL" : typeof v === "number" ? String(v) : `'${String(v).replace(/'/g, "''")}'`)
const bind = (sql: string, ps: unknown[]) => sql.replace(/\$(\d+)/g, (_, n: string) => lit(ps[Number(n) - 1]))
let passes = 0
let failures = 0
const check = (name: string, ok: boolean, d = "") => {
  if (ok) passes++
  else failures++
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${d ? `  (${d})` : ""}`)
}

/**
 * One transition, the contract's way, as ONE SQL transaction: guarded business write (conditional) → journal row
 * (unique key; `created` = inserted) → outbox rows only if effectsAllowed. `failAfterJournal` simulates a crash /
 * error after the journal write: the whole transaction must roll back.
 */
function record(input: TransitionInput, opts: { businessWhere: string; businessSet: string; effects: string[]; failAfterJournal?: boolean }) {
  const key = transitionKey(input)
  const apply = input.outcome === "apply"
  // The business write runs only for an applied transition; its condition is the machine's (from-state).
  const outbox = opts.effects
    .map((kind) => {
      const e = outboxEntryFor({ key, orderId: input.orderId, event: input.event, created: true, outcome: input.outcome }, { kind, payload: {} })
      const q = enqueueSql({ kind: e.kind, dedupeKey: e.dedupeKey, payload: e.payload, aggregateKey: e.aggregateKey })
      return bind(q.sql.replace(/RETURNING[\s\S]*$/, ""), q.params)
    })
  const sql = `
BEGIN;
CREATE TEMP TABLE _t ON COMMIT DROP AS SELECT 1 AS ok WHERE ${apply ? "false" : "true"};
WITH w AS (UPDATE "OrderStandIn" SET ${opts.businessSet} WHERE "id" = ${lit(input.orderId)} AND ${opts.businessWhere} ${apply ? "" : "AND false"} RETURNING 1)
INSERT INTO _t SELECT 1 FROM w;
DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM _t) THEN RAISE EXCEPTION 'business_write_refused'; END IF; END $$;
CREATE TEMP TABLE _j ON COMMIT DROP AS WITH j AS (INSERT INTO "TransitionJournalStandIn" ("key","orderId","outcome") VALUES (${lit(key)}, ${lit(input.orderId)}, ${lit(input.outcome)}) ON CONFLICT ("key") DO NOTHING RETURNING 1) SELECT count(*) AS created FROM j;
${opts.failAfterJournal ? "SELECT 1/0;" : ""}
${outbox.map((o) => `DO $$ BEGIN IF (SELECT created FROM _j) = 1 AND ${effectsAllowed({ outcome: input.outcome, created: true })} THEN ${o.replace(/\$\$/g, "")}; END IF; END $$;`).join("\n")}
COMMIT;`
  try {
    psql(sql)
    return { key, ok: true }
  } catch (e) {
    return { key, ok: false, error: String((e as { stderr?: string }).stderr ?? e).split("\n")[0] }
  }
}

const count = (t: string, where = "true") => Number(psql(`SELECT count(*) FROM "${t}" WHERE ${where}`))

async function main() {
  psql(`CREATE DATABASE ${DB}`, "postgres")
  try {
    psql(`CREATE TABLE "OrderStandIn" ("id" text PRIMARY KEY, "status" text NOT NULL, "settlement" text NOT NULL, "refundedCents" int NOT NULL DEFAULT 0)`)
    psql(readFileSync("prisma/migrations/20261202090000_webhook_inbox_outbox/migration.sql", "utf8"))
    psql(`CREATE TABLE "TransitionJournalStandIn" ("key" text PRIMARY KEY, "orderId" text NOT NULL, "outcome" text NOT NULL)`)
    psql(`INSERT INTO "OrderStandIn" VALUES ('o1','paid','PAID',0), ('o2','refunded','REFUNDED',5000)`)

    const ship = (eventId: string): TransitionInput => ({
      orderId: "o1", event: "shipment_recorded", fromState: { status: "paid", settlement: "PAID" }, toState: { status: "shipped", settlement: "PAID" },
      reason: "autods_webhook", source: { provider: "autods", eventId }, outcome: "apply",
    })
    const r1 = record(ship("evt_1"), { businessWhere: `"status" = 'paid'`, businessSet: `"status" = 'shipped'`, effects: ["email.order_shipped"] })
    check("applied transition: business write + journal + outbox row in ONE transaction", r1.ok && count("TransitionJournalStandIn") === 1 && count("Outbox", `"dedupeKey" = '${r1.key}:email.order_shipped'`) === 1, r1.error)

    const r1b = record(ship("evt_1"), { businessWhere: `"status" IN ('paid','shipped')`, businessSet: `"status" = 'shipped'`, effects: ["email.order_shipped"] })
    check("same source event delivered again → journal unchanged, NO second outbox row (idempotent)", r1b.ok && count("TransitionJournalStandIn") === 1 && count("Outbox") === 1)

    // two LEGITIMATE partial refunds from two different Stripe events, same from→to states
    psql(`UPDATE "OrderStandIn" SET "status" = 'paid', "settlement" = 'PAID' WHERE "id" = 'o1'`)
    const refund = (eventId: string): TransitionInput => ({
      orderId: "o1", event: "refund_partial", fromState: { status: "paid", settlement: "PAID" }, toState: { status: "paid", settlement: "PAID" },
      reason: "stripe_charge_refunded", source: { provider: "stripe", eventId }, outcome: "apply",
    })
    const ra = record(refund("evt_ref_A"), { businessWhere: "true", businessSet: `"refundedCents" = "refundedCents" + 1000`, effects: ["email.refund"] })
    const rb = record(refund("evt_ref_B"), { businessWhere: "true", businessSet: `"refundedCents" = "refundedCents" + 1000`, effects: ["email.refund"] })
    check("two partial refunds from two Stripe events = TWO facts (two keys, two e-mails) — B's old key merged them", ra.ok && rb.ok && ra.key !== rb.key && count("Outbox", `"kind" = 'email.refund'`) === 2)

    // a refusal: shipped on a refunded order → journaled, no business change, no effect
    const refuse: TransitionInput = {
      orderId: "o2", event: "shipment_recorded", fromState: { status: "refunded", settlement: "REFUNDED" }, toState: { status: "refunded", settlement: "REFUNDED" },
      reason: "autods_webhook", source: { provider: "autods", eventId: "evt_9" }, outcome: "refuse",
    }
    const rr = record(refuse, { businessWhere: "true", businessSet: `"status" = 'shipped'`, effects: ["email.order_shipped"] })
    check("refusal → journaled (outcome refuse), order untouched, NO outbox effect", rr.ok && count("TransitionJournalStandIn", `"outcome" = 'refuse'`) === 1 && psql(`SELECT "status" FROM "OrderStandIn" WHERE "id"='o2'`) === "refunded" && count("Outbox", `"dedupeKey" LIKE '${rr.key}%'`) === 0, rr.error)

    // failure after the journal write → everything rolled back
    const before = [count("TransitionJournalStandIn"), count("Outbox")]
    const rf = record(ship("evt_crash"), { businessWhere: `"status" = 'paid'`, businessSet: `"status" = 'shipped'`, effects: ["email.order_shipped"], failAfterJournal: true })
    check("error after the journal write → business write, journal and outbox ALL rolled back", !rf.ok && count("TransitionJournalStandIn") === before[0] && count("Outbox") === before[1] && psql(`SELECT "status" FROM "OrderStandIn" WHERE "id"='o1'`) === "paid")

    // business write refused by the machine condition → nothing journaled as applied, no effect
    const rx = record(ship("evt_2"), { businessWhere: `"status" = 'delivered'`, businessSet: `"status" = 'shipped'`, effects: ["email.order_shipped"] })
    check("guarded write matched no row → transaction aborted: no 'apply' journal row, no effect (A records it as a refusal instead)", !rx.ok && count("TransitionJournalStandIn", `"key" = '${rx.key}'`) === 0)

    check("every outbox row of the order carries aggregateKey order:o1 (ordered delivery per order)", count("Outbox", `"aggregateKey" <> 'order:o1'`) === 0 && count("Outbox") > 0)
  } finally {
    psql(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`, "postgres")
  }
  console.log(failures === 0 ? `ALL ${passes} CHECKS PASSED` : `${failures} FAILED, ${passes} passed`)
  process.exit(failures === 0 ? 0 : 1)
}
main().catch((e) => {
  console.error(e)
  process.exit(3)
})
