/**
 * LOCAL PostgreSQL proof — guarded shipment clauses with TWO real psql sessions that overlap (step 3).
 *
 * Complements `lib/__tests__/order-shipment-race-db.test.ts` (which runs the real Prisma engine in CI) on a machine
 * that has PostgreSQL but no Prisma query engine. The WHERE clauses are generated from the REAL clause objects
 * (`whereOrderAccepts`) by a translator for exactly the operators they use; the table is a scratch copy with the same
 * column types (`paymentSettlementStatus` uses the real enum when it exists). Interleavings are forced: session B takes
 * the row lock in an open transaction, the script waits until pg_stat_activity shows session A blocked on it, then B
 * commits (or is killed).
 *
 *   PGHOST=/tmp PGPORT=55432 PGUSER=postgres PGDATABASE=affi npx tsx scripts/sql/test-order-shipment-race.ts
 *
 * Never point it at a shared database: it creates and drops its own scratch table only.
 */
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process"

import { whereOrderAccepts } from "../../lib/orders/order-write-guard"

const TABLE = `osr_race_${process.pid}`

function lit(v: unknown): string {
  if (v === null) return "NULL"
  if (typeof v === "string") return `'${v.replace(/'/g, "''")}'`
  throw new Error(`unsupported literal ${String(v)}`)
}
const col = (k: string) => `"${k}"`
/** Prisma-where subset → SQL (same subset as lib/orders/where-eval.ts; anything else throws). */
function toSql(where: Record<string, unknown>): string {
  const parts: string[] = []
  for (const [k, c] of Object.entries(where)) {
    if (k === "AND") parts.push(...(c as Record<string, unknown>[]).map((w) => `(${toSql(w)})`))
    else if (k === "NOT") parts.push(`NOT (${toSql(c as Record<string, unknown>)})`)
    else if (c === null) parts.push(`${col(k)} IS NULL`)
    else if (typeof c === "string") parts.push(`${col(k)}::text = ${lit(c)}`)
    else {
      for (const [op, arg] of Object.entries(c as Record<string, unknown>)) {
        const list = (arg as unknown[]).map(lit).join(", ")
        if (op === "in") parts.push(`${col(k)}::text IN (${list})`)
        else if (op === "notIn") parts.push(`${col(k)}::text NOT IN (${list})`)
        else throw new Error(`unsupported operator ${op}`)
      }
    }
  }
  return parts.join(" AND ") || "TRUE"
}

class Session {
  private out = ""
  private n = 0
  readonly proc: ChildProcessWithoutNullStreams
  constructor(readonly name: string) {
    this.proc = spawn("psql", ["-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=0"], { env: process.env })
    this.proc.stdout.on("data", (d) => (this.out += String(d)))
    this.proc.stderr.on("data", (d) => (this.out += String(d)))
  }
  /** Sends SQL; resolves with its output once psql has finished it (a statement blocked on a lock resolves later). */
  run(sql: string): Promise<string> {
    const marker = `__done_${this.name}_${++this.n}__`
    const start = this.out.length
    this.proc.stdin.write(`${sql}\n\\echo ${marker}\n`)
    return new Promise((resolve, reject) => {
      const t0 = Date.now()
      const tick = () => {
        const i = this.out.indexOf(marker, start)
        if (i >= 0) return resolve(this.out.slice(start, i).trim())
        if (Date.now() - t0 > 20_000) return reject(new Error(`${this.name}: timeout on ${sql}`))
        setTimeout(tick, 20)
      }
      tick()
    })
  }
  close() {
    this.proc.stdin.end()
  }
}

function q(sql: string): string {
  const r = spawnSync("psql", ["-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-c", sql], { env: process.env, encoding: "utf8" })
  if (r.status !== 0) throw new Error(r.stderr)
  return r.stdout.trim()
}

async function untilBlocked() {
  for (let i = 0; i < 200; i++) {
    const n = Number(q(`SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND state = 'active'`))
    if (n >= 1) return
    await new Promise((r) => setTimeout(r, 50))
  }
  throw new Error("session A never blocked on the row lock")
}

const results: Array<{ name: string; ok: boolean; detail: string }> = []
function check(name: string, ok: boolean, detail: string) {
  results.push({ name, ok, detail })
  console.log(`${ok ? "PASS" : "FAIL"}  ${name} — ${detail}`)
}

const rowState = (id: string) => q(`SELECT status || '/' || "paymentSettlementStatus" || '/' || COALESCE(to_char("shippedAt",'HH24:MI'),'∅') FROM ${TABLE} WHERE id = '${id}'`)
const upd = (id: string, kind: "shipped_status" | "shipment_facts", set: string, extra = "") =>
  `UPDATE ${TABLE} SET ${set} WHERE ${toSql(whereOrderAccepts(kind, id) as Record<string, unknown>)}${extra};`

async function main() {
  const hasEnum = q(`SELECT count(*) FROM pg_type WHERE typname = 'OrderPaymentSettlementStatus'`) === "1"
  q(`DROP TABLE IF EXISTS ${TABLE}`)
  q(`CREATE TABLE ${TABLE} (id text PRIMARY KEY, status text NOT NULL, "paymentSettlementStatus" ${hasEnum ? `"OrderPaymentSettlementStatus"` : "text"} NOT NULL, "shippedAt" timestamptz, "trackingNumber" text)`)
  const seed = (id: string, status = "paid", settlement = "PAID") => q(`INSERT INTO ${TABLE} VALUES ('${id}', '${status}', '${settlement}', NULL, NULL)`)
  console.log(`scratch table ${TABLE} (settlement column: ${hasEnum ? "real enum" : "text"}), isolation ${q("SHOW transaction_isolation")}`)

  try {
    // 1. refund vs shipment
    {
      seed("r1")
      const A = new Session("A")
      const B = new Session("B")
      await B.run(`BEGIN; UPDATE ${TABLE} SET status = 'refunded' WHERE id = 'r1';`)
      const pending = A.run(upd("r1", "shipped_status", `status = 'shipped', "shippedAt" = now()`, ` AND "shippedAt" IS NULL RETURNING 'shipped'`))
      await untilBlocked()
      await B.run("COMMIT;")
      const a = await pending
      check("1 refund vs shipment", a === "" && rowState("r1").startsWith("refunded/PAID/∅"), `A after the lock: "${a || "UPDATE 0"}", row ${rowState("r1")}`)
      A.close()
      B.close()
    }
    // 2. dispute vs shipment: status write refused, facts write accepted
    {
      seed("d1")
      const A = new Session("A")
      const B = new Session("B")
      await B.run(`BEGIN; UPDATE ${TABLE} SET status = 'disputed' WHERE id = 'd1';`)
      const pending = A.run(upd("d1", "shipped_status", `status = 'shipped', "shippedAt" = now()`, ` AND "shippedAt" IS NULL RETURNING 'status_written'`))
      await untilBlocked()
      await B.run("COMMIT;")
      const a1 = await pending
      const a2 = await A.run(upd("d1", "shipment_facts", `"shippedAt" = now(), "trackingNumber" = 'TRK'`, ` AND "shippedAt" IS NULL RETURNING 'facts_written'`))
      check("2 dispute vs shipment", a1 === "" && a2 === "facts_written" && rowState("d1").startsWith("disputed/PAID/"), `status write "${a1 || "UPDATE 0"}", facts "${a2}", row ${rowState("d1")}`)
      A.close()
      B.close()
    }
    // 3. two first-shipment claims
    {
      seed("c1")
      const A = new Session("A")
      const B = new Session("B")
      const claim = upd("c1", "shipped_status", `status = 'shipped', "shippedAt" = now()`, ` AND "shippedAt" IS NULL RETURNING 'claimed'`)
      const b = await B.run(`BEGIN; ${claim}`)
      const pending = A.run(claim)
      await untilBlocked()
      await B.run("COMMIT;")
      const a = await pending
      check("3 two first-shipment claims", b === "claimed" && a === "", `B "${b}", A "${a || "UPDATE 0"}" — one winner`)
      A.close()
      B.close()
    }
    // 4. cancel vs preparing
    {
      seed("p1")
      const A = new Session("A")
      const B = new Session("B")
      await B.run(`BEGIN; UPDATE ${TABLE} SET status = 'cancelled', "paymentSettlementStatus" = 'CANCELLED' WHERE id = 'p1';`)
      const prep = `UPDATE ${TABLE} SET status = 'preparing' WHERE ${toSql(whereOrderAccepts("preparing_status", ["p1"]) as Record<string, unknown>)} RETURNING 'preparing';`
      const pending = A.run(prep)
      await untilBlocked()
      await B.run("COMMIT;")
      const a = await pending
      check("4 cancel vs preparing", a === "" && rowState("p1").startsWith("cancelled/CANCELLED"), `A "${a || "UPDATE 0"}", row ${rowState("p1")}`)
      A.close()
      B.close()
    }
    // 5. the refund's session is killed while holding the lock: its write rolls back, the shipment proceeds
    {
      seed("k1")
      const A = new Session("A")
      const B = new Session("B")
      const pid = await B.run(`BEGIN; UPDATE ${TABLE} SET status = 'refunded' WHERE id = 'k1'; SELECT pg_backend_pid();`)
      const pending = A.run(upd("k1", "shipped_status", `status = 'shipped', "shippedAt" = now()`, ` AND "shippedAt" IS NULL RETURNING 'shipped'`))
      await untilBlocked()
      q(`SELECT pg_terminate_backend(${Number(pid)})`)
      const a = await pending
      check("5 refund session killed mid-transaction", a === "shipped" && rowState("k1").startsWith("shipped/PAID/"), `A "${a}", row ${rowState("k1")} (refund never committed)`)
      A.close()
      B.close()
    }
    // 6. CONTROL — the pre-#68 unconditional write in the same interleaving re-opens the order (the harness is sensitive).
    {
      seed("x1")
      const A = new Session("A")
      const B = new Session("B")
      await B.run(`BEGIN; UPDATE ${TABLE} SET status = 'refunded' WHERE id = 'x1';`)
      const pending = A.run(`UPDATE ${TABLE} SET status = 'shipped', "shippedAt" = now() WHERE id = 'x1' RETURNING 'shipped';`)
      await untilBlocked()
      await B.run("COMMIT;")
      const a = await pending
      check("6 CONTROL: unguarded write re-opens the refunded order", a === "shipped" && rowState("x1").startsWith("shipped/"), `A "${a}", row ${rowState("x1")}`)
      A.close()
      B.close()
    }
  } finally {
    q(`DROP TABLE IF EXISTS ${TABLE}`)
  }
  const failed = results.filter((r) => !r.ok).length
  console.log(`\n${results.length - failed}/${results.length} scenarios passed`)
  process.exit(failed === 0 ? 0 : 1)
}

void main().catch((e) => {
  console.error(e)
  try {
    q(`DROP TABLE IF EXISTS ${TABLE}`)
  } catch {
    /* ignore */
  }
  process.exit(2)
})
