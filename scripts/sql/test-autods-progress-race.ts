/**
 * AutoDS progress guard on a REAL PostgreSQL — two overlapping connections, session A's REAL writer.
 *
 *   PGHOST=/tmp PGPORT=55432 PGUSER=postgres npx tsx scripts/sql/test-autods-progress-race.ts
 *
 * LOCAL ONLY (refuses a non-local host). Creates and drops its own throwaway database.
 * What runs: `writeOrderShipment` (session A, #72/#73) with the guard AutoDS passes (`autodsProgressGuard`, this
 * branch). Each `order.updateMany({ where, data })` the writer issues is translated to SQL (same operator subset as
 * lib/orders/where-eval.ts; anything else throws) and executed on a real psql connection. Interleavings are FORCED: the
 * first event's statements run inside an open transaction on connection B (row lock held), the second event's first
 * statement is sent on connection A, the script waits until pg_stat_activity shows A blocked on the lock, then B
 * commits — PostgreSQL then re-evaluates A's WHERE against the committed row (READ COMMITTED).
 * Exit 0 = every check passed.
 */
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process"

import { autodsProgressGuard } from "../../lib/autods/progress-guard"
import { writeOrderShipment, type ShipmentWriteOutcome } from "../../lib/orders/guarded-shipment-write.server"

const host = process.env.PGHOST ?? ""
if (!/^(\/|localhost$|127\.0\.0\.1$)/.test(host)) {
  console.error("refused: PGHOST must be a local socket dir or localhost")
  process.exit(2)
}
const DB = `autods_race_${process.pid}`
const admin = (sql: string) => execFileSync("psql", ["-qAtX", "-d", "postgres", "-c", sql], { encoding: "utf8" })

function lit(v: unknown): string {
  if (v === null || v === undefined) return "NULL"
  if (v instanceof Date) return `'${v.toISOString()}'::timestamptz`
  if (typeof v === "number") return String(v)
  if (typeof v === "string") return `'${v.replace(/'/g, "''")}'`
  throw new Error(`unsupported literal ${String(v)}`)
}
const col = (k: string) => `"${k}"`
function toSql(where: Record<string, unknown>): string {
  const parts: string[] = []
  for (const [k, c] of Object.entries(where)) {
    if (c === undefined) continue
    if (k === "AND") parts.push(...(Array.isArray(c) ? c : [c]).map((w) => `(${toSql(w as Record<string, unknown>)})`))
    else if (k === "OR") parts.push(`(${(c as Record<string, unknown>[]).map((w) => `(${toSql(w)})`).join(" OR ")})`)
    else if (k === "NOT") parts.push(...(Array.isArray(c) ? c : [c]).map((w) => `NOT (${toSql(w as Record<string, unknown>)})`))
    else if (c === null) parts.push(`${col(k)} IS NULL`)
    else if (typeof c === "string") parts.push(`${col(k)}::text = ${lit(c)}`)
    else {
      for (const [op, arg] of Object.entries(c as Record<string, unknown>)) {
        if (op === "in") parts.push((arg as unknown[]).length ? `${col(k)}::text IN (${(arg as unknown[]).map(lit).join(", ")})` : "FALSE")
        else if (op === "notIn") parts.push((arg as unknown[]).length ? `${col(k)}::text NOT IN (${(arg as unknown[]).map(lit).join(", ")})` : "TRUE")
        else throw new Error(`unsupported operator ${op}`)
      }
    }
  }
  return parts.join(" AND ") || "TRUE"
}
const toSet = (data: Record<string, unknown>) =>
  Object.entries(data)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${col(k)} = ${lit(v)}`)
    .join(", ")

class Conn {
  private p: ChildProcessWithoutNullStreams
  private out = ""
  private seq = 0
  pid = 0
  constructor() {
    this.p = spawn("psql", ["-qAtX", "-d", DB, "-v", "ON_ERROR_STOP=0"], { stdio: "pipe" })
    this.p.stdout.on("data", (d) => (this.out += d))
    this.p.stderr.on("data", (d) => (this.out += d))
  }
  run(sql: string): Promise<string> {
    const marker = `__END_${++this.seq}__`
    const start = this.out.length
    this.p.stdin.write(`${sql};\n\\echo ${marker}\n`)
    return new Promise((resolve, reject) => {
      const poll = () => {
        const i = this.out.indexOf(marker, start)
        if (i >= 0) {
          const body = this.out.slice(start, i).trim()
          return /ERROR:/.test(body) ? reject(new Error(body)) : resolve(body)
        }
        setTimeout(poll, 5)
      }
      poll()
    })
  }
  async init() {
    this.pid = Number(await this.run("SELECT pg_backend_pid()"))
    return this
  }
  /** The writer's Db, executing every statement on THIS connection. */
  db() {
    return {
      order: {
        updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
          const out = await this.run(`WITH r AS (UPDATE "AutodsRaceOrder" SET ${toSet(data)} WHERE ${toSql(where)} RETURNING 1) SELECT count(*) FROM r`)
          return { count: Number(out.split("\n").pop()) }
        },
        // Like the Prisma client: lets the writer's stale probe be a pure read (#73 6fb84b51d)
        count: async ({ where }: { where: Record<string, unknown> }) =>
          Number((await this.run(`SELECT count(*) FROM "AutodsRaceOrder" WHERE ${toSql(where)}`)).split("\n").pop()),
      },
    }
  }
  close() {
    this.p.stdin.end()
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function waitBlocked(observer: Conn, pid: number) {
  for (let i = 0; i < 400; i++) {
    const w = await observer.run(`SELECT wait_event_type FROM pg_stat_activity WHERE pid = ${pid}`)
    if (w === "Lock") return true
    await sleep(10)
  }
  return false
}

type Ev = "SHIPPED" | "DELIVERED" | "FAILED"
/** The writer input AutoDS builds for an event (facts / alwaysData / guard), from a snapshot. */
function inputFor(ev: Ev, snapshot: Record<string, unknown>, guard: boolean) {
  const isShipEvent = ev === "SHIPPED" || ev === "DELIVERED"
  return {
    orderId: "o1",
    snapshot: snapshot as never,
    isShipEvent,
    alwaysData: { autodsStatus: ev },
    facts: isShipEvent ? { fulfillmentStatus: ev === "DELIVERED" ? "DELIVERED" : "SHIPPED" } : { fulfillmentStatus: "MANUAL_REQUIRED" },
    firstShipmentData: ev === "SHIPPED" ? { autodsShippedEmailSentAt: new Date() } : undefined,
    tracking: { trackingNumber: null },
    progressGuard: guard ? autodsProgressGuard(ev) : undefined,
  } as Parameters<typeof writeOrderShipment>[1]
}

let failures = 0
const results: string[] = []
function check(name: string, ok: boolean, detail = "") {
  results.push(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`)
  if (!ok) failures++
}

async function reset(c: Conn, row: { status?: string; settlement?: string; fulfillment: string; shipped?: boolean }) {
  await c.run(`DELETE FROM "AutodsRaceOrder"`)
  await c.run(`INSERT INTO "AutodsRaceOrder" ("id","status","paymentSettlementStatus","fulfillmentStatus","shippedAt")
    VALUES ('o1', ${lit(row.status ?? "paid")}, ${lit(row.settlement ?? "PAID")}, ${lit(row.fulfillment)}, ${row.shipped ? "now()" : "NULL"})`)
}
const snapOf = async (c: Conn) =>
  JSON.parse(
    await c.run(`SELECT row_to_json(o)::text FROM (SELECT "status", "paymentSettlementStatus"::text AS "paymentSettlementStatus", "shippedAt", "trackingNumber" FROM "AutodsRaceOrder" WHERE id = 'o1') o`),
  ) as Record<string, unknown>
const stateOf = (c: Conn) =>
  c.run(`SELECT "status" || ',' || "fulfillmentStatus" || ',' || coalesce("autodsStatus", '-') || ',' || ("autodsShippedEmailSentAt" IS NOT NULL) FROM "AutodsRaceOrder" WHERE id = 'o1'`)

/** First event inside an open transaction on B; second event on A, forced to block; then B commits (or a refund lands). */
async function race(
  first: Ev | "REFUND",
  second: Ev,
  start: { fulfillment: string; shipped?: boolean },
  guard: boolean,
  expectBlock = true,
): Promise<{ second: ShipmentWriteOutcome; state: string; blocked: boolean }> {
  const [a, b, obs] = await Promise.all([new Conn().init(), new Conn().init(), new Conn().init()])
  await reset(obs, start)
  const snapshot = await snapOf(obs) // both events read the SAME snapshot (before either writes)
  await b.run("BEGIN")
  if (first === "REFUND") await b.run(`UPDATE "AutodsRaceOrder" SET "status" = 'refunded', "paymentSettlementStatus" = 'REFUNDED' WHERE id = 'o1'`)
  else await writeOrderShipment(b.db(), inputFor(first, snapshot, guard))
  const pending = writeOrderShipment(a.db(), inputFor(second, snapshot, guard))
  // When every one of A's statements is filtered out by its WHERE on the committed row version, PostgreSQL never
  // locks the row and the stale probe (#73 6fb84b51d) is a pure read: A legitimately does NOT wait for B.
  let blocked = expectBlock ? await waitBlocked(obs, a.pid) : false
  if (expectBlock && !blocked) throw new Error("connection A was not blocked on B's row lock: the interleaving was not forced")
  let out: ShipmentWriteOutcome
  if (expectBlock) {
    await b.run("COMMIT")
    out = await pending
  } else {
    // A must answer while B's refund is still uncommitted. If it does not within 5 s, it is waiting for B's lock
    // (the pre-6fb84b51d probe was an UPDATE): release B, record it as blocked — the check then FAILS cleanly.
    const early = await Promise.race([pending.then((o) => ({ o })), sleep(5_000).then(() => null)])
    if (early) {
      out = early.o
      await b.run("COMMIT")
    } else {
      blocked = true
      await b.run("COMMIT")
      out = await pending
    }
  }
  const state = await stateOf(obs)
  ;[a, b, obs].forEach((c) => c.close())
  return { second: out, state, blocked }
}

async function main() {
  admin(`CREATE DATABASE ${DB}`)
  try {
    const setup = `
CREATE TYPE "FulfillmentStatus" AS ENUM ('PENDING','PROCESSING','PARTIAL','ORDERED','SHIPPED','DELIVERED','FAILED','MANUAL_REQUIRED');
CREATE TYPE "OrderPaymentSettlementStatus" AS ENUM ('PENDING','PAID','SETTLED','PARTIALLY_REFUNDED','REFUNDED','REFUND_PENDING_CLAWBACK','CANCELLED');
CREATE TABLE "AutodsRaceOrder" (
  "id" text PRIMARY KEY, "status" text NOT NULL, "paymentSettlementStatus" "OrderPaymentSettlementStatus" NOT NULL,
  "fulfillmentStatus" "FulfillmentStatus" NOT NULL DEFAULT 'PENDING', "shippedAt" timestamptz, "fulfilledAt" timestamptz,
  "trackingNumber" text, "trackingCarrier" text, "autodsStatus" text, "autodsShippedEmailSentAt" timestamptz
);`
    execFileSync("psql", ["-qAtX", "-v", "ON_ERROR_STOP=1", "-d", DB, "-c", setup])

    // 1. DELIVERED commits while a late SHIPPED (same snapshot: ORDERED) waits on the row → stale, stays DELIVERED
    let r = await race("DELIVERED", "SHIPPED", { fulfillment: "ORDERED" }, true)
    check("DELIVERED then concurrent late SHIPPED → SHIPPED is 'stale', fulfilment stays DELIVERED", r.second.kind === "stale" && r.state.startsWith("shipped,DELIVERED,"), `${r.second.kind} → ${r.state}`)
    check("…a stale event writes NOTHING: autodsStatus stays DELIVERED (no mirror regression, #73 6fb84b51d)", r.state === "shipped,DELIVERED,DELIVERED,false", r.state)
    check("…and the late SHIPPED did not claim the shipped e-mail", r.state.endsWith(",false"), r.state)

    // 2. reverse: SHIPPED commits while DELIVERED waits → DELIVERED applies (no guard on the top stage)
    r = await race("SHIPPED", "DELIVERED", { fulfillment: "ORDERED" }, true)
    check("SHIPPED then concurrent DELIVERED → DELIVERED applies", r.state.startsWith("shipped,DELIVERED,"), `${r.second.kind} → ${r.state}`)
    check("…exactly one e-mail claim (by SHIPPED, the first shipment)", r.state.endsWith(",true"), r.state)

    // 3. SHIPPED commits while a late FAILED waits → stale, never back to MANUAL_REQUIRED
    r = await race("SHIPPED", "FAILED", { fulfillment: "ORDERED" }, true)
    check("SHIPPED then concurrent late FAILED → FAILED is 'stale', stays SHIPPED (no MANUAL_REQUIRED, no re-purchase queue)", r.second.kind === "stale" && r.state.startsWith("shipped,SHIPPED,"), `${r.second.kind} → ${r.state}`)
    check("…and autodsStatus is not set back to FAILED (a shipped order never shown as failed to ops)", r.state === "shipped,SHIPPED,SHIPPED,true", r.state)

    // 4. two identical SHIPPED at the same time → one first-shipment claim
    r = await race("SHIPPED", "SHIPPED", { fulfillment: "ORDERED" }, true)
    check("two identical SHIPPED at once → the second is not 'first' (one e-mail)", r.second.kind !== "stale" && !("first" in r.second && r.second.first), JSON.stringify(r.second))

    // 5. a refund commits while SHIPPED waits → closed_meanwhile (NOT stale): the money side wins and is reported as such
    r = await race("REFUND", "SHIPPED", { fulfillment: "ORDERED" }, true)
    check("refund commits while SHIPPED waits → 'refused / closed_meanwhile', not 'stale'", r.second.kind === "refused" && (r.second as { reason: string }).reason === "closed_meanwhile", JSON.stringify(r.second))
    check("…the refunded order is not moved to shipped", r.state.startsWith("refunded,ORDERED,"), r.state)

    // 6. a late SHIPPED on an already DELIVERED order whose refund lands concurrently → closed_meanwhile wins over stale
    // 6. a late SHIPPED on an already DELIVERED order while a refund is in flight (uncommitted): A's statements are all
    //    filtered out on the committed row (DELIVERED fails the guard) → no lock wait; the stale probe is a read →
    //    A answers without waiting and WRITES NOTHING. Its label (stale vs closed_meanwhile) depends on whether the
    //    refund was committed when A read: either is correct, what matters is that nothing is written.
    r = await race("REFUND", "SHIPPED", { fulfillment: "DELIVERED", shipped: true }, true, false)
    check("late SHIPPED on a DELIVERED order during an uncommitted refund → A does not wait (pure-read probe)", !r.blocked)
    check("…outcome is stale or refused, and A wrote NOTHING (status refunded by B, autodsStatus untouched)", (r.second.kind === "stale" || r.second.kind === "refused") && r.state.startsWith("refunded,DELIVERED,-,"), `${r.second.kind} → ${r.state}`)

    // MUTATION: the same interleaving as 1 WITHOUT the guard → the late SHIPPED moves the order backwards
    r = await race("DELIVERED", "SHIPPED", { fulfillment: "ORDERED" }, false)
    check("MUTATION guard removed → the late SHIPPED wins: fulfilment goes back to SHIPPED (the guard is load-bearing)", r.state.startsWith("shipped,SHIPPED,"), `${r.second.kind} → ${r.state}`)
    r = await race("SHIPPED", "FAILED", { fulfillment: "ORDERED" }, false)
    check("MUTATION guard removed → the late FAILED puts the order back to MANUAL_REQUIRED", r.state.startsWith("shipped,MANUAL_REQUIRED,"), r.state)
  } finally {
    admin(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`)
  }
  console.log(results.join("\n"))
  console.log(failures === 0 ? `\nALL ${results.length} CHECKS PASSED` : `\n${failures} FAILED`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error(e)
  try {
    admin(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`)
  } catch {
    /* ignore */
  }
  process.exit(3)
})
