/**
 * STEP 4 PREPARATION — LOCAL PostgreSQL scenarios for the order-status writers NOT migrated yet (session A).
 *
 * Each scenario runs the SAME interleaving twice on a scratch table:
 *   CURRENT  — the write exactly as the writer does it today (file:line in the label, at base 69f71eb2f; `UPDATE … WHERE id = …`);
 *   GUARDED  — the conditional write step 4 will use, generated from the REAL `whereOrderAccepts` objects.
 * Two psql sessions overlap: B commits a money event (refund / cancellation) while A's write waits on the row lock
 * (confirmed in pg_stat_activity), or the money event is already there (no race needed). The table of results is the
 * step-4 risk evidence: a CURRENT row that re-opens / regresses an order is a defect the migration must close.
 *
 *   PGHOST=/tmp PGPORT=55432 PGUSER=postgres PGDATABASE=affi npx tsx scripts/sql/test-step4-writers-race.ts
 *
 * Scratch table only (created and dropped here). Never point it at a shared database. No writer code is changed.
 */
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process"

import { whereOrderAccepts } from "../../lib/orders/order-write-guard"

const TABLE = `s4_race_${process.pid}`

function lit(v: unknown): string {
  if (v === null) return "NULL"
  if (typeof v === "string") return `'${v.replace(/'/g, "''")}'`
  throw new Error(`unsupported literal ${String(v)}`)
}
const col = (k: string) => `"${k}"`
function toSql(where: Record<string, unknown>): string {
  const parts: string[] = []
  for (const [k, c] of Object.entries(where)) {
    if (k === "AND") parts.push(...(c as Record<string, unknown>[]).map((w) => `(${toSql(w) || "TRUE"})`))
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
  return parts.join(" AND ")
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
  run(sql: string): Promise<string> {
    const marker = `__done_${this.name}_${++this.n}__`
    const start = this.out.length
    this.proc.stdin.write(`${sql.trim().endsWith(";") ? sql : `${sql};`}\n\\echo ${marker}\n`)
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
  if (r.status !== 0) throw new Error(`psql failed (status ${r.status}, signal ${r.signal}, ${r.error ?? ""}): ${r.stderr} :: ${sql.slice(0, 160)}`)
  return r.stdout.trim()
}
async function untilBlocked() {
  for (let i = 0; i < 60; i++) {
    if (Number(q(`SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND state = 'active'`)) >= 1) return
    await new Promise((r) => setTimeout(r, 50))
  }
  throw new Error("the write never blocked on the row lock")
}

type Row = { status: string; settlement: string; payoutStatus?: string }
const row = (id: string) =>
  q(`SELECT status || '/' || "paymentSettlementStatus" || '/' || "payoutStatus" || '/' || COALESCE(to_char("shippedAt",'HH24:MI'),'∅') FROM ${TABLE} WHERE id = '${id}'`)
const seed = (id: string, r: Row) =>
  q(`INSERT INTO ${TABLE} (id, status, "paymentSettlementStatus", "payoutStatus") VALUES ('${id}', '${r.status}', '${r.settlement}', '${r.payoutStatus ?? "PENDING"}')`)
const guard = (kind: Parameters<typeof whereOrderAccepts>[0], id: string) => toSql(whereOrderAccepts(kind, id) as Record<string, unknown>)
/** Money condition step 4 adds to a payout claim (the machine's isClosed, as for shipment facts). */
const notClosed = (id: string) => guard("shipment_facts", id)

type Scenario = {
  id: string
  writer: string
  start: Row
  /** money event committed by B while A's write waits; null = already in `start` (no race needed) */
  race: string | null
  current: (id: string) => string
  guarded: (id: string) => string
  /** true if the CURRENT write leaves the order in a state the machine forbids (the defect to close) */
  defect: (final: string) => boolean
}

const SCENARIOS: Scenario[] = [
  {
    id: "s1",
    writer: "app/api/supplier/orders/[orderId]/route.ts:168 — supplier 'ship' (read status, validate tracking over the network, then UPDATE)",
    start: { status: "paid", settlement: "PAID" },
    race: `UPDATE ${"{T}"} SET status = 'refunded' WHERE id = '{id}'`,
    current: (id) => `UPDATE ${TABLE} SET status = 'shipped', "shippedAt" = now() WHERE id = '${id}' RETURNING 'written'`,
    guarded: (id) => `UPDATE ${TABLE} SET status = 'shipped', "shippedAt" = now() WHERE ${guard("shipped_status", id)} RETURNING 'written'`,
    defect: (f) => f.startsWith("shipped/"),
  },
  {
    id: "s2",
    writer: "app/api/supplier/orders/[orderId]/route.ts:99 — supplier 'mark_preparing' (checks status only, never the settlement)",
    start: { status: "paid", settlement: "REFUNDED" },
    race: null,
    current: (id) => `UPDATE ${TABLE} SET status = 'preparing' WHERE id = '${id}' RETURNING 'written'`,
    guarded: (id) => `UPDATE ${TABLE} SET status = 'preparing' WHERE ${guard("preparing_status", id)} RETURNING 'written'`,
    defect: (f) => f.startsWith("preparing/"),
  },
  {
    id: "s3",
    writer: "lib/aliexpress-fulfill-order.ts:99 — replay branch (autoBuyLog.aeOrderId): writes 'fulfilling' with NO money check, before the purchase lock",
    start: { status: "refunded", settlement: "REFUNDED" },
    race: null,
    current: (id) => `UPDATE ${TABLE} SET status = 'fulfilling' WHERE id = '${id}' RETURNING 'written'`,
    guarded: (id) => `UPDATE ${TABLE} SET status = 'fulfilling' WHERE ${guard("preparing_status", id)} RETURNING 'written'`,
    defect: (f) => f.startsWith("fulfilling/"),
  },
  {
    id: "s4",
    writer: "lib/aliexpress-fulfill-order.ts:175 / lib/fulfillment/auto-buy.ts:449 — after the AliExpress call: 'fulfilling' over a cancellation that landed during the call",
    start: { status: "paid", settlement: "PAID" },
    race: `UPDATE ${"{T}"} SET status = 'refunded' WHERE id = '{id}'`,
    current: (id) => `UPDATE ${TABLE} SET status = 'fulfilling' WHERE id = '${id}' RETURNING 'written'`,
    guarded: (id) => `UPDATE ${TABLE} SET status = 'fulfilling' WHERE ${guard("preparing_status", id)} RETURNING 'written'`,
    defect: (f) => f.startsWith("fulfilling/"),
  },
  {
    id: "s5",
    writer: "lib/fulfillment/auto-buy.ts:601 — AliExpress tracking poll: 'shipped' on an order refunded after it was bought",
    start: { status: "refunded", settlement: "REFUND_PENDING_CLAWBACK" },
    race: null,
    current: (id) => `UPDATE ${TABLE} SET status = 'shipped', "shippedAt" = now() WHERE id = '${id}' RETURNING 'written'`,
    guarded: (id) => `UPDATE ${TABLE} SET status = 'shipped', "shippedAt" = now() WHERE ${guard("shipped_status", id)} RETURNING 'written'`,
    defect: (f) => f.startsWith("shipped/"),
  },
  {
    id: "s6",
    writer: "lib/stripe-lightning.ts:272 — payout claim PENDING→PROCESSING after a refund landed (claim has no money condition; Lightning is LOCKED today)",
    start: { status: "shipped", settlement: "PAID" },
    race: `UPDATE ${"{T}"} SET "paymentSettlementStatus" = 'REFUNDED', status = 'refunded' WHERE id = '{id}'`,
    current: (id) => `UPDATE ${TABLE} SET "payoutStatus" = 'PROCESSING' WHERE id = '${id}' AND "payoutStatus" = 'PENDING' RETURNING 'claimed'`,
    guarded: (id) => `UPDATE ${TABLE} SET "payoutStatus" = 'PROCESSING' WHERE ${notClosed(id)} AND "payoutStatus" = 'PENDING' RETURNING 'claimed'`,
    defect: (f) => f.includes("/PROCESSING/"),
  },
  {
    id: "s7",
    writer: "lib/stripe-lightning.ts:363 — 'SETTLED' written over a refund settlement (G3) after the Lightning transfer",
    start: { status: "refunded", settlement: "REFUNDED", payoutStatus: "PROCESSING" },
    race: null,
    current: (id) => `UPDATE ${TABLE} SET "payoutStatus" = 'PAID', "paymentSettlementStatus" = 'SETTLED' WHERE id = '${id}' RETURNING 'written'`,
    // step 4: payout facts always recorded (money DID move); the settlement only where the machine allows it
    guarded: (id) => `UPDATE ${TABLE} SET "paymentSettlementStatus" = 'SETTLED' WHERE ${notClosed(id)} RETURNING 'written'`,
    defect: (f) => f.includes("/SETTLED/"),
  },
  {
    id: "s8",
    writer: "app/api/orders/[id]/mark-shipped/route.ts:119 — manual ship after its isOrderClosedForPayout READ (cancellation lands in between)",
    start: { status: "paid", settlement: "PAID" },
    race: `UPDATE ${"{T}"} SET status = 'cancelled', "paymentSettlementStatus" = 'CANCELLED' WHERE id = '{id}'`,
    current: (id) => `UPDATE ${TABLE} SET status = 'shipped', "shippedAt" = now() WHERE id = '${id}' RETURNING 'written'`,
    guarded: (id) => `UPDATE ${TABLE} SET status = 'shipped', "shippedAt" = now() WHERE ${guard("shipped_status", id)} RETURNING 'written'`,
    defect: (f) => f.startsWith("shipped/"),
  },
]

async function play(s: Scenario, mode: "current" | "guarded"): Promise<{ out: string; final: string }> {
  const id = `${s.id}_${mode}`
  seed(id, s.start)
  const write = mode === "current" ? s.current(id) : s.guarded(id)
  if (!s.race) {
    const out = q(write)
    return { out, final: row(id) }
  }
  const A = new Session("A")
  const B = new Session("B")
  try {
    await B.run(`BEGIN; ${s.race.replace("{T}", TABLE).replace("{id}", id)};`)
    const pending = A.run(write)
    try {
      await untilBlocked()
    } catch (e) {
      console.log("debug A/B out:", JSON.stringify((A as unknown as { out: string }).out), JSON.stringify((B as unknown as { out: string }).out))
      console.log(q(`SELECT pid, state, wait_event_type, left(query, 90) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()`))
      throw e
    }
    await B.run("COMMIT;")
    return { out: await pending, final: row(id) }
  } finally {
    A.close()
    B.close()
  }
}

async function main() {
  const hasEnum = q(`SELECT count(*) FROM pg_type WHERE typname = 'OrderPaymentSettlementStatus'`) === "1"
  q(`DROP TABLE IF EXISTS ${TABLE}`)
  q(
    `CREATE TABLE ${TABLE} (id text PRIMARY KEY, status text NOT NULL, "paymentSettlementStatus" ${hasEnum ? `"OrderPaymentSettlementStatus"` : "text"} NOT NULL, "payoutStatus" text NOT NULL, "shippedAt" timestamptz)`,
  )
  console.log(`scratch table ${TABLE} (settlement: ${hasEnum ? "real enum" : "text"}), isolation ${q("SHOW transaction_isolation")}\n`)
  let failures = 0
  try {
    for (const s of SCENARIOS) {
      if (process.env.S4_DEBUG) console.log(`… ${s.id}`)
      const cur = await play(s, "current")
      const grd = await play(s, "guarded")
      const curDefect = s.defect(cur.final)
      const grdDefect = s.defect(grd.final)
      // Expected evidence: the CURRENT write shows the defect, the GUARDED one does not.
      const ok = curDefect && !grdDefect
      if (!ok) failures++
      console.log(`${ok ? "PASS" : "FAIL"}  ${s.id}  ${s.writer}`)
      console.log(`      start ${s.start.status}/${s.start.settlement}${s.race ? " + concurrent money event" : ""}`)
      console.log(`      CURRENT → ${cur.final}  ${curDefect ? "← DEFECT" : ""}`)
      console.log(`      GUARDED → ${grd.final}  (${grd.out || "0 rows"})\n`)
    }
  } finally {
    q(`DROP TABLE IF EXISTS ${TABLE}`)
  }
  console.log(`${SCENARIOS.length - failures}/${SCENARIOS.length} scenarios: current write defective AND guarded write safe`)
  process.exit(failures === 0 ? 0 : 1)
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
