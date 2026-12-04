/**
 * Agent balance (SourcingAgent.balanceCents) under concurrency — REAL PostgreSQL, local throwaway database only.
 *
 *   PGHOST=/tmp PGPORT=55432 PGUSER=postgres npx tsx scripts/sql/test-agent-balance-race.ts
 *
 * Two real sessions, interleaving FORCED (the second is seen waiting on the row lock in pg_stat_activity before the
 * first commits). Runs the SQL that Prisma issues for the old and the new code of lib/agents/withdraw-agent-balance.ts
 * and lib/agents/credit-agent-mission-fee.ts, on a scratch copy of the column:
 *   OLD  read  SELECT "balanceCents" … ; then  UPDATE … SET "balanceCents" = <value computed in JS>
 *   NEW  UPDATE … SET "balanceCents" = "balanceCents" - $amt WHERE "id" = $id AND "balanceCents" >= $amt  (withdraw)
 *        UPDATE … SET "balanceCents" = "balanceCents" + $fee WHERE "id" = $id                              (credit)
 */
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process"

if (!/^(\/|localhost$|127\.0\.0\.1$)/.test(process.env.PGHOST ?? "")) {
  console.error("refused: PGHOST must be a local socket dir or localhost")
  process.exit(2)
}
const DB = `agent_bal_${process.pid}`
const admin = (sql: string, db = "postgres") => execFileSync("psql", ["-qAtX", "-v", "ON_ERROR_STOP=1", "-d", db, "-c", sql], { encoding: "utf8" }).trim()

class S {
  private p: ChildProcessWithoutNullStreams
  private out = ""
  private n = 0
  constructor() {
    this.p = spawn("psql", ["-qAtX", "-d", DB], { stdio: "pipe" })
    this.p.stdout.on("data", (d) => (this.out += d))
  }
  run(sql: string): Promise<string> {
    const m = `__E${++this.n}__`
    this.out = ""
    this.p.stdin.write(`${sql};\n\\echo ${m}\n`)
    return new Promise((res, rej) => {
      const t0 = Date.now()
      const poll = () => {
        if (this.out.includes(m)) return res(this.out.slice(0, this.out.indexOf(m)).trim())
        if (Date.now() - t0 > 20_000) return rej(new Error(`timeout ${sql.slice(0, 60)}`))
        setTimeout(poll, 5)
      }
      poll()
    })
  }
  async pid() {
    return Number(await this.run("SELECT pg_backend_pid()"))
  }
  close() {
    this.p.stdin.end()
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function waitsOnLock(pid: number) {
  for (let i = 0; i < 100; i++) {
    if (admin(`SELECT wait_event_type FROM pg_stat_activity WHERE pid = ${pid}`, DB) === "Lock") return true
    await sleep(50)
  }
  return false
}
let failures = 0
let passes = 0
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) passes++
  else failures++
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`)
}
const T = `"AgentBalanceRace"`
const bal = (id: string) => Number(admin(`SELECT "balanceCents" FROM ${T} WHERE "id" = '${id}'`, DB))

type Step = (s: S, id: string, amt: number) => Promise<{ debited: boolean }>
/** OLD withdraw: read, check in JS, write the computed absolute value (Prisma findUnique + update). */
const oldWithdraw: Step = async (s, id, amt) => {
  const b = Number(await s.run(`SELECT "balanceCents" FROM ${T} WHERE "id" = '${id}'`))
  if (b < amt) return { debited: false }
  await s.run(`UPDATE ${T} SET "balanceCents" = ${b - amt} WHERE "id" = '${id}'`)
  await s.run(`INSERT INTO "AgentLedgerRace" ("agentId","type","amountCents") VALUES ('${id}','DEBIT',${amt})`)
  return { debited: true }
}
/** NEW withdraw: one conditional, atomic decrement (Prisma updateMany where gte + decrement). */
const newWithdraw: Step = async (s, id, amt) => {
  const n = Number((await s.run(`WITH u AS (UPDATE ${T} SET "balanceCents" = "balanceCents" - ${amt} WHERE "id" = '${id}' AND "balanceCents" >= ${amt} RETURNING 1) SELECT count(*) FROM u`)).split("\n").pop())
  if (n !== 1) return { debited: false }
  await s.run(`INSERT INTO "AgentLedgerRace" ("agentId","type","amountCents") VALUES ('${id}','DEBIT',${amt})`)
  return { debited: true }
}
const oldCredit = async (s: S, id: string, fee: number) => {
  const b = Number(await s.run(`SELECT "balanceCents" FROM ${T} WHERE "id" = '${id}'`))
  await s.run(`UPDATE ${T} SET "balanceCents" = ${b + fee} WHERE "id" = '${id}'`)
}
const newCredit = async (s: S, id: string, fee: number) => {
  await s.run(`UPDATE ${T} SET "balanceCents" = "balanceCents" + ${fee} WHERE "id" = '${id}'`)
}

/** A holds the row (its write done, uncommitted) while B runs its whole step; B must be seen waiting. */
async function race(id: string, a: (s: S) => Promise<unknown>, b: (s: S) => Promise<unknown>) {
  const A = new S()
  const B = new S()
  const pidB = await B.pid()
  await A.run("BEGIN")
  await B.run("BEGIN")
  // B READS first (before A writes) — the classic lost-update window for the old code.
  await a(A)
  const pb = b(B)
  const waited = await waitsOnLock(pidB)
  await A.run("COMMIT")
  const rb = await pb
  await B.run("COMMIT")
  A.close()
  B.close()
  return { waited, rb }
}

async function main() {
  admin(`CREATE DATABASE ${DB}`)
  try {
    admin(`CREATE TABLE ${T} ("id" text PRIMARY KEY, "balanceCents" int NOT NULL)`, DB)
    admin(`CREATE TABLE "AgentLedgerRace" ("agentId" text, "type" text, "amountCents" int)`, DB)
    const debits = (id: string) => Number(admin(`SELECT coalesce(sum("amountCents"),0) FROM "AgentLedgerRace" WHERE "agentId" = '${id}' AND "type" = 'DEBIT'`, DB))

    // 1 OLD: two withdrawals of the whole balance with different idempotency keys, B read before A wrote
    admin(`INSERT INTO ${T} VALUES ('old2w', 10000)`, DB)
    {
      const A = new S(), B = new S()
      await A.run("BEGIN"); await B.run("BEGIN")
      const bRead = Number(await B.run(`SELECT "balanceCents" FROM ${T} WHERE "id" = 'old2w'`)) // B checks: 10000 ≥ 10000
      await oldWithdraw(A, "old2w", 10000)
      const pidB = await B.pid()
      const pb = B.run(`UPDATE ${T} SET "balanceCents" = ${bRead - 10000} WHERE "id" = 'old2w'`)
      const waited = await waitsOnLock(pidB)
      await A.run("COMMIT")
      await pb
      await B.run(`INSERT INTO "AgentLedgerRace" ("agentId","type","amountCents") VALUES ('old2w','DEBIT',10000)`)
      await B.run("COMMIT")
      A.close(); B.close()
      check("CONTROL old code: two concurrent withdrawals of a 100 € balance BOTH debit (two transfers would leave)", waited && debits("old2w") === 20000 && bal("old2w") === 0, `debited ${debits("old2w")}, balance ${bal("old2w")}`)
    }

    // 2 NEW: same race → exactly one withdrawal
    admin(`INSERT INTO ${T} VALUES ('new2w', 10000)`, DB)
    {
      const r = await race("new2w", (s) => newWithdraw(s, "new2w", 10000), (s) => newWithdraw(s, "new2w", 10000))
      check("new code: two concurrent withdrawals → the second waits, then is refused; ONE debit, balance 0", r.waited && (r.rb as { debited: boolean }).debited === false && debits("new2w") === 10000 && bal("new2w") === 0, `debited ${debits("new2w")}, balance ${bal("new2w")}`)
    }

    // 3 OLD: a mission credit lands during a withdrawal → the credit is LOST (absolute overwrite)
    admin(`INSERT INTO ${T} VALUES ('oldcw', 10000)`, DB)
    {
      const A = new S(), B = new S()
      await A.run("BEGIN"); await B.run("BEGIN")
      const bRead = Number(await B.run(`SELECT "balanceCents" FROM ${T} WHERE "id" = 'oldcw'`))
      await oldCredit(A, "oldcw", 2500) // credit +25 €
      const pidB = await B.pid()
      const pb = B.run(`UPDATE ${T} SET "balanceCents" = ${bRead - 10000} WHERE "id" = 'oldcw'`) // withdraw computed from the stale read
      await waitsOnLock(pidB)
      await A.run("COMMIT")
      await pb
      await B.run("COMMIT")
      A.close(); B.close()
      check("CONTROL old code: a 25 € credit during a 100 € withdrawal is lost (balance 0 instead of 25)", bal("oldcw") === 0, `balance ${bal("oldcw")}`)
    }

    // 4 NEW: credit during withdrawal → both applied
    admin(`INSERT INTO ${T} VALUES ('newcw', 10000)`, DB)
    {
      const r = await race("newcw", (s) => newCredit(s, "newcw", 2500), (s) => newWithdraw(s, "newcw", 10000))
      check("new code: credit during withdrawal → both applied (125 − 100 = 25)", r.waited && bal("newcw") === 2500, `balance ${bal("newcw")}`)
    }

    // 5 NEW: two credits concurrently → both counted
    admin(`INSERT INTO ${T} VALUES ('newcc', 0)`, DB)
    {
      const r = await race("newcc", (s) => newCredit(s, "newcc", 1000), (s) => newCredit(s, "newcc", 700))
      check("new code: two concurrent credits → both counted (17 €)", r.waited && bal("newcc") === 1700, `balance ${bal("newcc")}`)
    }

    // 6 NEW: partial withdrawals racing → never below zero
    admin(`INSERT INTO ${T} VALUES ('newpp', 10000)`, DB)
    {
      const r = await race("newpp", (s) => newWithdraw(s, "newpp", 6000), (s) => newWithdraw(s, "newpp", 6000))
      check("new code: 60 € + 60 € on a 100 € balance → second refused, balance 40 €, never negative", (r.rb as { debited: boolean }).debited === false && bal("newpp") === 4000, `balance ${bal("newpp")}`)
    }
    void oldWithdraw
  } finally {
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
