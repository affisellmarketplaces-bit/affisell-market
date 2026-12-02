/**
 * Durable inbox + transactional outbox on a REAL PostgreSQL — crash, concurrency, lease and mutation proofs.
 *
 *   PGHOST=/tmp PGPORT=55432 PGUSER=postgres npx tsx scripts/sql/test-inbox-outbox.ts
 *
 * LOCAL ONLY (refuses any non-local host). Creates a throwaway database, applies the migration file, runs the
 * library's OWN functions (lib/reliability/*) through persistent psql sessions — each session is a real connection,
 * so BEGIN / COMMIT are real transactions and killing a session is a real client crash (the server rolls back).
 * Exit 0 = every check passed.
 */
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process"

import { claimSql, completeSql, type BuiltSql } from "../../lib/reliability/inbox-sql"
import { claimDueSql, enqueueSql } from "../../lib/reliability/outbox-sql"
import { diagnoseReliability } from "../../lib/reliability/diagnose"
import {
  advanceResourceVersion,
  claimInboxEvent,
  completeInboxEventInTx,
  drainOutbox,
  enqueueOutboxInTx,
  failInboxEvent,
  InboxLeaseLostError,
  listStuckInboxEvents,
  readReliabilityHealth,
  replayDeadOutbox,
  type InboxClaim,
  type RawSqlClient,
} from "../../lib/reliability/reliability.server"

const host = process.env.PGHOST ?? ""
if (!/^(\/|localhost$|127\.0\.0\.1$)/.test(host)) {
  console.error("refused: PGHOST must be a local socket dir or localhost")
  process.exit(2)
}
const DB = `inbox_outbox_${process.pid}`
const admin = (sql: string) => execFileSync("psql", ["-qAtX", "-d", "postgres", "-c", sql], { encoding: "utf8" })

function literal(v: unknown): string {
  if (v === null || v === undefined) return "NULL"
  if (typeof v === "number") return String(v)
  if (v instanceof Date) return `'${v.toISOString()}'`
  return `'${String(v).replace(/'/g, "''")}'`
}
const bind = (sql: string, values: unknown[]) => sql.replace(/\$(\d+)/g, (_, n: string) => literal(values[Number(n) - 1]))

/** A real connection, usable as the library's RawSqlClient. */
class Session implements RawSqlClient {
  private p: ChildProcessWithoutNullStreams
  private out = ""
  private err = ""
  private seq = 0
  dead = false
  constructor() {
    this.p = spawn("psql", ["-qAtX", "-d", DB, "-v", "ON_ERROR_STOP=0"], { stdio: "pipe" })
    this.p.stdout.on("data", (d) => (this.out += d))
    this.p.stderr.on("data", (d) => (this.err += d))
    this.p.on("exit", () => (this.dead = true))
  }
  run(sql: string): Promise<string> {
    const marker = `__END_${++this.seq}__`
    this.out = ""
    this.err = ""
    this.p.stdin.write(`${sql};\n\\echo ${marker}\n`)
    return new Promise((resolve, reject) => {
      const t0 = Date.now()
      const poll = () => {
        if (this.out.includes(marker)) {
          const body = this.out.slice(0, this.out.indexOf(marker)).trim()
          if (/ERROR:/.test(this.err)) return reject(new Error(this.err.trim()))
          return resolve(body)
        }
        if (this.dead) return reject(new Error("session dead"))
        if (Date.now() - t0 > 20_000) return reject(new Error(`timeout: ${sql.slice(0, 80)}`))
        setTimeout(poll, 5)
      }
      poll()
    })
  }
  async $queryRawUnsafe<T>(query: string, ...values: unknown[]): Promise<T> {
    const out = await this.run(`WITH r AS (${bind(query, values)}) SELECT coalesce(jsonb_agg(r), '[]'::jsonb)::text FROM r`)
    return JSON.parse(out.split("\n").pop() || "[]") as T
  }
  async $executeRawUnsafe(query: string, ...values: unknown[]): Promise<number> {
    const out = await this.run(`WITH r AS (${bind(query, values)} RETURNING 1) SELECT count(*) FROM r`)
    return Number(out.split("\n").pop())
  }
  /** Run a BUILT statement with a mutation applied (guard removed), returning rows. */
  mutated(b: BuiltSql, from: string | RegExp, to: string) {
    let sql = b.sql.replace(from, to)
    if (sql === b.sql) throw new Error(`mutation did not apply: ${String(from)}`)
    if (!/RETURNING/i.test(sql)) sql += " RETURNING 1"
    return this.$queryRawUnsafe<unknown[]>(sql, ...b.params)
  }
  crash() {
    this.p.kill("SIGKILL") // client dies without COMMIT: the server rolls the open transaction back
  }
  close() {
    if (!this.dead) this.p.stdin.end()
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
let failures = 0
const results: string[] = []
function check(name: string, ok: boolean, detail = "") {
  results.push(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`)
  if (!ok) failures++
}

async function bizCount(s: Session, key: string) {
  return Number(await s.run(`SELECT count(*) FROM "BizEffect" WHERE "eventKey" = ${literal(key)}`))
}

async function main() {
  admin(`CREATE DATABASE ${DB}`)
  try {
    execFileSync("psql", ["-qAtX", "-v", "ON_ERROR_STOP=1", "-d", DB, "-f", "prisma/migrations/20261202090000_webhook_inbox_outbox/migration.sql"])
    // A stand-in business table WITHOUT any unique constraint: a duplicated effect would show as 2 rows.
    execFileSync("psql", ["-qAtX", "-d", DB, "-c", `CREATE TABLE "BizEffect" ("eventKey" text NOT NULL, "at" timestamptz DEFAULT now())`])

    // ---- 1. reception + claim: three workers claim the same event at the same time ----------------------------
    {
      const ws = [new Session(), new Session(), new Session()]
      const got = await Promise.all(ws.map((w) => claimInboxEvent(w, { provider: "shopify", eventKey: "e1", leaseMs: 30_000 })))
      check("1 claim: 3 concurrent workers → exactly one lease", got.filter((g) => g.kind === "claimed").length === 1, got.map((g) => g.kind).join(","))
      check("1 claim: the others see 'busy' (live lease), not 'done'", got.filter((g) => g.kind === "busy").length === 2)
      ws.forEach((w) => w.close())
    }

    // ---- 2/3/5. claim → crash inside the business transaction → rollback → recovery --------------------------
    {
      const a = new Session()
      const c = (await claimInboxEvent(a, { provider: "autods", eventKey: "e2", leaseMs: 1_000, payload: { orderId: "o2" } })) as InboxClaim
      await a.run("BEGIN")
      await completeInboxEventInTx(a, c, "applied")
      await a.run(`INSERT INTO "BizEffect" ("eventKey") VALUES ('e2')`)
      a.crash() // dies after the business write, before COMMIT
      await sleep(300)
      const s = new Session()
      check("3 crash before commit: business effect rolled back", (await bizCount(s, "e2")) === 0)
      const st = await s.run(`SELECT "status" || ',' || ("payload" IS NOT NULL) FROM "WebhookInbox" WHERE "eventKey" = 'e2'`)
      check("3 crash before commit: event NOT marked done, payload kept for recovery", st === "processing,true", st)
      check("10 lease still live → a second worker is told 'busy'", (await claimInboxEvent(s, { provider: "autods", eventKey: "e2", leaseMs: 1_000 })).kind === "busy")
      await sleep(1_100)
      const stuck = await listStuckInboxEvents(s)
      check("10 lease expired → listed as stuck (recovery job input)", stuck.some((r) => r.eventKey === "e2" && r.hasPayload))
      const c2 = (await claimInboxEvent(s, { provider: "autods", eventKey: "e2", leaseMs: 30_000 })) as InboxClaim
      check("9 restart: lease expired → taken over with a NEW fencing token", c2.kind === "claimed" && c2.token !== c.token && c2.attempts === 2)
      await s.run("BEGIN")
      await completeInboxEventInTx(s, c2, "applied")
      await s.run(`INSERT INTO "BizEffect" ("eventKey") VALUES ('e2')`)
      await s.run("COMMIT")
      check("5 commit: business effect applied exactly once overall", (await bizCount(s, "e2")) === 1)
      check("8 retry of a done event → 'done' (duplicate), nothing re-applied", (await claimInboxEvent(s, { provider: "autods", eventKey: "e2" })).kind === "done")
      const pl = await s.run(`SELECT ("payload" IS NULL)::text FROM "WebhookInbox" WHERE "eventKey" = 'e2'`)
      check("done rows keep no payload (personal data minimised)", pl === "true")
      s.close()
    }

    // ---- 10. lease expires DURING processing: the old worker is fenced out -----------------------------------
    {
      const old = new Session()
      const nw = new Session()
      const c1 = (await claimInboxEvent(old, { provider: "shopify", eventKey: "e3", leaseMs: 1_000 })) as InboxClaim
      await sleep(1_100) // old worker is slow
      const c2 = (await claimInboxEvent(nw, { provider: "shopify", eventKey: "e3", leaseMs: 30_000 })) as InboxClaim
      await nw.run("BEGIN")
      await completeInboxEventInTx(nw, c2, "applied")
      await nw.run(`INSERT INTO "BizEffect" ("eventKey") VALUES ('e3')`)
      await nw.run("COMMIT")
      await old.run("BEGIN")
      let fenced = false
      try {
        await completeInboxEventInTx(old, c1, "applied")
      } catch (e) {
        fenced = e instanceof InboxLeaseLostError
      }
      if (!fenced) await old.run(`INSERT INTO "BizEffect" ("eventKey") VALUES ('e3')`)
      await old.run(fenced ? "ROLLBACK" : "COMMIT")
      check("10 fencing: a worker whose lease expired cannot complete (InboxLeaseLostError)", fenced)
      check("10 fencing: the business effect exists once, not twice", (await bizCount(nw, "e3")) === 1)
      check("failInboxEvent by the fenced worker is refused too", (await failInboxEvent(old, c1, "late")) === false)

      // mutation: drop the token from the completion → the stale worker WOULD complete
      const m = await old.mutated(completeSql(c1.id, c1.token, "x"), `AND "leaseToken" = $2::uuid AND "status" = 'processing'`, `AND $2::uuid IS NOT NULL`)
      check("MUTATION token guard removed → the stale worker's completion is accepted (guard is load-bearing)", (m as unknown[]).length === 1)
      old.close()
      nw.close()
    }

    // ---- failure → claimable again, never 'done' after a failed business operation ---------------------------
    {
      const s = new Session()
      const c = (await claimInboxEvent(s, { provider: "supplier", eventKey: "e4" })) as InboxClaim
      await s.run("BEGIN")
      await completeInboxEventInTx(s, c, "applied")
      await s.run("ROLLBACK") // business operation failed → nothing committed, including 'done'
      await failInboxEvent(s, c, "PartnerApiError")
      const again = await claimInboxEvent(s, { provider: "supplier", eventKey: "e4" })
      check("failed business op → event is 'failed', then claimable again by the retry", again.kind === "claimed")
      const code = await s.run(`SELECT coalesce("lastErrorCode", '') FROM "WebhookInbox" WHERE "eventKey" = 'e4'`)
      check("error code stored as a short token (no personal data)", code === "PartnerApiError", code)
      await failInboxEvent(s, again as InboxClaim, "failed for jane@example.com")
      const redacted = await s.run(`SELECT "lastErrorCode" FROM "WebhookInbox" WHERE "eventKey" = 'e4'`)
      check("an error message carrying an e-mail is redacted", redacted === "error_redacted", redacted)
      s.close()
    }

    // ---- mutation: claim without the ON CONFLICT guard → two live leases ---------------------------------------
    {
      const s = new Session()
      await claimInboxEvent(s, { provider: "shopify", eventKey: "e5", leaseMs: 30_000 })
      const b = claimSql({ provider: "shopify", eventKey: "e5", leaseMs: 30_000 })
      const rows = (await s.mutated(b, /WHERE "WebhookInbox"\."status" = 'failed'[\s\S]*?< now\(\)\)\n/, "")) as unknown[]
      check("MUTATION claim guard removed → a live lease is stolen (guard is load-bearing)", rows.length === 1)
      s.close()
    }

    // ---- ordering: resource versions --------------------------------------------------------------------------
    {
      const s = new Session()
      const v = (value: string, kind = "timestamp_ms") => advanceResourceVersion(s, "shopify", "product:42", { kind, value })
      const seq = [await v("1000"), await v("3000"), await v("2000"), await v("3000"), await v("4", "sequence"), await v("5000")]
      check("versions: newer applied, older/equal/other-kind refused", JSON.stringify(seq) === "[true,true,false,false,false,true]", JSON.stringify(seq))
      const a = new Session()
      const b = new Session()
      await a.run("BEGIN")
      await b.run("BEGIN")
      const pa = advanceResourceVersion(a, "shopify", "product:7", { kind: "timestamp_ms", value: "7000" })
      await sleep(50)
      const pb = advanceResourceVersion(b, "shopify", "product:7", { kind: "timestamp_ms", value: "5000" }) // blocks on a
      const ra = await pa
      await a.run("COMMIT")
      const rb = await pb
      await b.run("COMMIT")
      const final = await s.run(`SELECT "version"::text FROM "WebhookResourceVersion" WHERE "resourceKey" = 'product:7'`)
      check("versions under concurrency: the older one, arriving second, is refused; final = newest", ra && !rb && final === "7000", `${ra},${rb},${final}`)
      ;[s, a, b].forEach((x) => x.close())
    }

    // ---- outbox 4/5: inserted with the business transaction only ---------------------------------------------
    {
      const s = new Session()
      await s.run("BEGIN")
      await enqueueOutboxInTx(s, { kind: "email.order_shipped", dedupeKey: "ship:o1", payload: { orderId: "o1", trackingNumber: "T1" } })
      await s.run("ROLLBACK")
      check("4 outbox row rolled back with its business transaction", (await s.run(`SELECT count(*) FROM "Outbox"`)) === "0")
      await s.run("BEGIN")
      const first = await enqueueOutboxInTx(s, { kind: "email.order_shipped", dedupeKey: "ship:o1", payload: { orderId: "o1" }, templateVersion: "v3" })
      await s.run("COMMIT")
      const second = await enqueueOutboxInTx(s, { kind: "email.order_shipped", dedupeKey: "ship:o1", payload: { orderId: "o1" } })
      check("5 commit → one row; deciding again with the same dedupeKey is a no-op", first.created && !second.created)
      s.close()
    }

    // ---- outbox: concurrent workers with SKIP LOCKED ------------------------------------------------------------
    {
      const s = new Session()
      for (let i = 0; i < 10; i++) await enqueueOutboxInTx(s, { kind: "email.test", dedupeKey: `bulk:${i}`, payload: { i } })
      const a = new Session()
      const b = new Session()
      await a.run("BEGIN")
      await b.run("BEGIN")
      const ra = await a.$queryRawUnsafe<Array<{ id: string }>>(claimDueSql(6).sql, ...claimDueSql(6).params)
      const rb = await b.$queryRawUnsafe<Array<{ id: string }>>(claimDueSql(6).sql, ...claimDueSql(6).params) // a still holds its locks
      await a.run("COMMIT")
      await b.run("COMMIT")
      const ids = [...ra, ...rb].map((r) => r.id).filter((id) => id)
      const outboxIds = Number(await s.run(`SELECT count(*) FROM "Outbox"`)) // every due row, other scenarios' included
      check("SKIP LOCKED: two concurrent workers get disjoint rows", new Set(ids).size === ids.length && ids.length >= 1, `${ra.length}+${rb.length}`)
      check("SKIP LOCKED: the second worker did not wait for the first and the two cover all due rows", rb.length >= 1 && ids.length === outboxIds, `${ids.length}/${outboxIds}`)
      await s.run(`UPDATE "Outbox" SET "status" = 'pending', "attempts" = 0, "leaseToken" = NULL, "leaseUntil" = NULL WHERE "dedupeKey" LIKE 'bulk:%'`)

      // mutation: without FOR UPDATE SKIP LOCKED, the second worker waits then re-claims rows the first committed
      const c = new Session()
      const d = new Session()
      await c.run("BEGIN")
      await d.run("BEGIN")
      const b6 = claimDueSql(6)
      const rc = (await c.mutated(b6, "FOR UPDATE OF c SKIP LOCKED", "")) as Array<{ id: string }>
      const pd = d.mutated(b6, "FOR UPDATE OF c SKIP LOCKED", "") as Promise<Array<{ id: string }>>
      await sleep(100)
      await c.run("COMMIT")
      const rd = await pd
      await d.run("COMMIT")
      const both = [...rc, ...rd].map((r) => r.id)
      const twice = Number(await s.run(`SELECT count(*) FROM "Outbox" WHERE "dedupeKey" LIKE 'bulk:%' AND "attempts" >= 2`))
      check(
        "MUTATION SKIP LOCKED removed → rows claimed twice or the 2nd worker blocked (guard is load-bearing)",
        twice > 0 || new Set(both).size < both.length || rd.length === 0,
        `dup=${both.length - new Set(both).size}, attempts>=2: ${twice}, second=${rd.length}`,
      )
      await s.run(`DELETE FROM "Outbox" WHERE "dedupeKey" LIKE 'bulk:%'`)
      ;[s, a, b, c, d].forEach((x) => x.close())
    }

    // ---- outbox 6/7/9: provider accepted, worker crashed before 'sent' → resent with the SAME idempotency key ------
    {
      const providerLog: string[] = []
      const s = new Session()
      await enqueueOutboxInTx(s, { kind: "email.order_shipped", dedupeKey: "ship:o9", payload: { orderId: "o9" } })
      const w = new Session()
      const [item] = await w.$queryRawUnsafe<Array<{ id: string; token: string }>>(claimDueSql(1, 1_000).sql, ...claimDueSql(1, 1_000).params)
      providerLog.push(item!.id) // 6: provider accepted the message (idempotency key = outbox id)
      w.crash() // 7: dies before recording 'sent'
      await sleep(1_100)
      const r = await drainOutbox(s, { "email.order_shipped": async (it, ctx) => (providerLog.push(ctx.idempotencyKey), { providerMessageId: "pm_1" }) })
      const row = await s.run(`SELECT "status" || ',' || "attempts" FROM "Outbox" WHERE "dedupeKey" = 'ship:o9'`)
      check("9 restart: an expired 'sending' row is recovered and completed", r.sent === 1 && row === "sent,2", row)
      check(
        "7 HONEST LIMIT: sent twice to the provider, with the SAME idempotency key (at-least-once, not exactly-once)",
        providerLog.length === 2 && providerLog[0] === providerLog[1],
      )
      s.close()
    }

    // ---- outbox 8: bounded retries with backoff → dead → explained ops finding --------------------------------
    {
      const s = new Session()
      await enqueueOutboxInTx(s, { kind: "email.bounce", dedupeKey: "bounce:1", payload: {}, maxAttempts: 3 })
      const fail = { "email.bounce": async () => Promise.reject(Object.assign(new Error("x"), { name: "ProviderRejected" })) }
      const r1 = await drainOutbox(s, fail)
      const gap = Number(await s.run(`SELECT EXTRACT(EPOCH FROM ("nextAttemptAt" - now()))::int FROM "Outbox" WHERE "dedupeKey" = 'bounce:1'`))
      check("8 retry: failure → pending with backoff ≈ 30 s", r1.retried === 1 && gap >= 25 && gap <= 31, `gap=${gap}`)
      await s.run(`UPDATE "Outbox" SET "nextAttemptAt" = now() WHERE "dedupeKey" = 'bounce:1'`)
      await drainOutbox(s, fail)
      const gap2 = Number(await s.run(`SELECT EXTRACT(EPOCH FROM ("nextAttemptAt" - now()))::int FROM "Outbox" WHERE "dedupeKey" = 'bounce:1'`))
      check("8 backoff doubles (≈ 60 s)", gap2 >= 55 && gap2 <= 61, `gap=${gap2}`)
      await s.run(`UPDATE "Outbox" SET "nextAttemptAt" = now() WHERE "dedupeKey" = 'bounce:1'`)
      const r3 = await drainOutbox(s, fail)
      const st = await s.run(`SELECT "status" || ',' || "attempts" || ',' || "lastErrorCode" FROM "Outbox" WHERE "dedupeKey" = 'bounce:1'`)
      check("8 bounded: after maxAttempts → dead (never retried forever)", r3.dead === 1 && st === "dead,3,ProviderRejected", st)
      const r4 = await drainOutbox(s, fail)
      check("dead rows are never claimed again", r4.claimed === 0)
      const findings = diagnoseReliability(await readReliabilityHealth(s))
      check("ops: the dead row produces an explained 'outbox_dead' finding", findings.some((f) => f.code === "outbox_dead" && f.severity === "high"))
      s.close()
    }

    // ---- outbox: lease expired on the LAST attempt → dead, not stuck forever -----------------------------------
    {
      const s = new Session()
      await enqueueOutboxInTx(s, { kind: "email.x", dedupeKey: "last:1", payload: {}, maxAttempts: 1 })
      const w = new Session()
      await w.$queryRawUnsafe(claimDueSql(1, 1_000).sql, ...claimDueSql(1, 1_000).params)
      w.crash()
      await sleep(1_100)
      const r = await drainOutbox(s, {})
      const st = await s.run(`SELECT "status" FROM "Outbox" WHERE "dedupeKey" = 'last:1'`)
      check("lease expired on the last attempt → dead (alerted), never stuck 'sending' forever", r.exhausted === 1 && st === "dead", st)
      s.close()
    }

    // ---- outbox fencing: a worker whose lease expired cannot record 'sent' --------------------------------------
    {
      const s = new Session()
      await enqueueOutboxInTx(s, { kind: "email.f", dedupeKey: "fence:1", payload: {} })
      const [first] = await s.$queryRawUnsafe<Array<{ id: string; token: string }>>(claimDueSql(1, 1_000).sql, ...claimDueSql(1, 1_000).params)
      await sleep(1_100)
      await s.$queryRawUnsafe(claimDueSql(1, 30_000).sql, ...claimDueSql(1, 30_000).params) // taken over
      const n = await s.$executeRawUnsafe(
        `UPDATE "Outbox" SET "status" = 'sent', "sentAt" = now(), "leaseToken" = NULL, "leaseUntil" = NULL WHERE "id" = $1::uuid AND "leaseToken" = $2::uuid AND "status" = 'sending'`,
        first!.id,
        first!.token,
      )
      check("outbox fencing: the old worker's 'sent' matches 0 rows", n === 0)
      s.close()
    }

    // ---- contract 02/12: business commit then crash BEFORE any delivery → the row survives, next drain sends it ---
    {
      const biz = new Session()
      await biz.run("BEGIN")
      await biz.run(`INSERT INTO "BizEffect" ("eventKey") VALUES ('crash-after-commit')`)
      await enqueueOutboxInTx(biz, { kind: "email.k", dedupeKey: "cac:1", payload: { orderId: "o-cac" } })
      await biz.run("COMMIT")
      biz.crash() // the process dies right after the commit: nobody delivered anything yet
      const s = new Session()
      const sent: string[] = []
      const r = await drainOutbox(s, { "email.k": async (it) => (sent.push(it.dedupeKey), {}) })
      check("crash after the business commit, before delivery → the effect is still delivered (once) by the next drain", r.sent === 1 && sent.join() === "cac:1" && (await bizCount(s, "crash-after-commit")) === 1)
      s.close()
    }

    // ---- delivery error, then success on the retry ---------------------------------------------------------------
    {
      const s = new Session()
      await enqueueOutboxInTx(s, { kind: "email.flaky", dedupeKey: "flaky:1", payload: {} })
      let calls = 0
      const flaky = { "email.flaky": async () => (++calls === 1 ? Promise.reject(Object.assign(new Error("x"), { name: "Timeout" })) : { providerMessageId: "pm_ok" }) }
      const r1 = await drainOutbox(s, flaky)
      await s.run(`UPDATE "Outbox" SET "nextAttemptAt" = now() WHERE "dedupeKey" = 'flaky:1'`)
      const r2 = await drainOutbox(s, flaky)
      const st = await s.run(`SELECT "status" || ',' || "attempts" || ',' || coalesce("lastErrorCode", '-') || ',' || "providerMessageId" FROM "Outbox" WHERE "dedupeKey" = 'flaky:1'`)
      check("delivery error then success on the retry → sent, attempts 2, error cleared", r1.retried === 1 && r2.sent === 1 && st === "sent,2,-,pm_ok", st)
      s.close()
    }

    // ---- per-aggregate ORDER: a later effect of the same order waits for the earlier one ------------------------
    {
      const s = new Session()
      await enqueueOutboxInTx(s, { kind: "email.o", dedupeKey: "ord:shipped", payload: {}, aggregateKey: "order:A" })
      await sleep(5)
      await enqueueOutboxInTx(s, { kind: "email.o", dedupeKey: "ord:delivered", payload: {}, aggregateKey: "order:A" })
      await enqueueOutboxInTx(s, { kind: "email.o", dedupeKey: "ord:other", payload: {}, aggregateKey: "order:B" })
      const order: string[] = []
      let failFirst = true
      const sender = {
        "email.o": async (it: { dedupeKey: string }) => {
          if (it.dedupeKey === "ord:shipped" && failFirst) {
            failFirst = false
            throw Object.assign(new Error("x"), { name: "Timeout" })
          }
          order.push(it.dedupeKey)
          return {}
        },
      }
      const r1 = await drainOutbox(s, sender, { limit: 10 })
      check("order: 'delivered' is NOT claimed while 'shipped' (earlier, same order) is undelivered; other orders flow", r1.claimed === 2 && order.join() === "ord:other", `claimed ${r1.claimed}: ${order.join()}`)
      await s.run(`UPDATE "Outbox" SET "nextAttemptAt" = now() WHERE "dedupeKey" = 'ord:shipped'`)
      await drainOutbox(s, sender, { limit: 10 })
      await drainOutbox(s, sender, { limit: 10 })
      check("order: once 'shipped' is sent, 'delivered' follows — never the reverse", order.join() === "ord:other,ord:shipped,ord:delivered", order.join())
      // two concurrent workers cannot break the order either
      await enqueueOutboxInTx(s, { kind: "email.o", dedupeKey: "ord2:1", payload: {}, aggregateKey: "order:C" })
      await sleep(5)
      await enqueueOutboxInTx(s, { kind: "email.o", dedupeKey: "ord2:2", payload: {}, aggregateKey: "order:C" })
      const w1 = new Session()
      const w2 = new Session()
      const [g1, g2] = await Promise.all([w1.$queryRawUnsafe<Array<{ dedupeKey: string }>>(claimDueSql(10).sql, ...claimDueSql(10).params), w2.$queryRawUnsafe<Array<{ dedupeKey: string }>>(claimDueSql(10).sql, ...claimDueSql(10).params)])
      const got = [...g1, ...g2].map((x) => x.dedupeKey).filter((k) => k.startsWith("ord2:"))
      check("order under concurrency: two workers together claim ONLY the earliest row of the aggregate", got.join() === "ord2:1", got.join())
      ;[s, w1, w2].forEach((x) => x.close())
    }

    // ---- staleness: an effect past its notAfter is expired, never sent ----------------------------------------
    {
      const s = new Session()
      await enqueueOutboxInTx(s, { kind: "push.flash", dedupeKey: "flash:1", payload: {}, notAfter: new Date(Date.now() + 300) })
      await enqueueOutboxInTx(s, { kind: "push.flash", dedupeKey: "flash:2", payload: {}, notAfter: new Date(Date.now() + 600_000) })
      await sleep(400)
      const sent: string[] = []
      const r = await drainOutbox(s, { "push.flash": async (it) => (sent.push(it.dedupeKey), {}) })
      const st = await s.run(`SELECT "status" || ',' || ("expiredAt" IS NOT NULL) || ',' || "lastErrorCode" FROM "Outbox" WHERE "dedupeKey" = 'flash:1'`)
      check("stale: past notAfter → 'expired' (dated, reason kept), never sent; a fresh one is sent", r.expired === 1 && st === "expired,true,not_after_passed" && sent.join() === "flash:2", `${st} sent=${sent.join()}`)
      s.close()
    }

    // ---- dead-letter → human replay → delivered; replay is bounded and audited -------------------------------
    {
      const s = new Session()
      await enqueueOutboxInTx(s, { kind: "email.dlq", dedupeKey: "dlq:1", payload: {}, maxAttempts: 1 })
      let up = false
      const sender = { "email.dlq": async () => (up ? { providerMessageId: "pm_dlq" } : Promise.reject(Object.assign(new Error("x"), { name: "ProviderDown" }))) }
      const r1 = await drainOutbox(s, sender)
      const id = await s.run(`SELECT "id" FROM "Outbox" WHERE "dedupeKey" = 'dlq:1'`)
      check("impossible to deliver → dead-letter after maxAttempts", r1.dead === 1)
      check("a dead row is NOT replayed automatically by the next drain", (await drainOutbox(s, sender)).claimed === 0)
      up = true
      const ok = await replayDeadOutbox(s, { id, by: "ops:julien", extraAttempts: 2 })
      const r2 = await drainOutbox(s, sender)
      const st = await s.run(`SELECT "status" || ',' || "attempts" || ',' || "maxAttempts" || ',' || "replayCount" || ',' || "lastReplayBy" FROM "Outbox" WHERE "id" = '${id}'`)
      check("human replay of a dead row → delivered; who/when/how many recorded; attempts history kept", ok && r2.sent === 1 && st === "sent,2,3,1,ops:julien", st)
      check("replay refused for a row that is not dead (sent)", !(await replayDeadOutbox(s, { id, by: "ops:x" })))
      await s.run(`UPDATE "Outbox" SET "status" = 'dead', "deadAt" = now(), "sentAt" = NULL, "replayCount" = 5 WHERE "id" = '${id}'`)
      check("replay bounded: refused after 5 replays", !(await replayDeadOutbox(s, { id, by: "ops:x" })))
      s.close()
    }

    void enqueueSql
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
