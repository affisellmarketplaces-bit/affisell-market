/**
 * Auction bids under concurrency — REAL PostgreSQL, local throwaway database only.
 *
 *   PGHOST=/tmp PGPORT=55432 PGUSER=postgres npx tsx scripts/sql/test-auction-bid-race.ts
 *
 * Two real sessions, interleaving FORCED (both read the auction before either writes; the second is observed waiting
 * on the row lock). Runs the SQL Prisma issues for the old and the new lib/auction-bid.server.ts:
 *   OLD  SELECT currentBidCents → JS check amount ≥ minNext(current) → INSERT bid → UPDATE SET currentBidCents = amount
 *   NEW  same read + check, then UPDATE … SET currentBidCents = amount, bidCount = bidCount + 1
 *        WHERE id = $id AND currentBidCents = <value read> AND status NOT IN ('ENDED','CANCELLED') AND endsAt > now
 *        → 0 rows = someone bid in between → refused (retry with the new price); the bid row is inserted only after.
 */
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process"

import { minNextBidCents } from "../../lib/auction-math"

if (!/^(\/|localhost$|127\.0\.0\.1$)/.test(process.env.PGHOST ?? "")) {
  console.error("refused: PGHOST must be a local socket dir or localhost")
  process.exit(2)
}
const DB = `auction_${process.pid}`
const admin = (sql: string, db = "postgres") => execFileSync("psql", ["-qAtX", "-v", "ON_ERROR_STOP=1", "-d", db, "-c", sql], { encoding: "utf8" }).trim()
const q = (sql: string) => admin(sql, DB)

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
    if (q(`SELECT wait_event_type FROM pg_stat_activity WHERE pid = ${pid}`) === "Lock") return true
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

type Bidder = { s: S; user: string; amount: number; read?: number }
async function read(b: Bidder, id: string) {
  b.read = Number(await b.s.run(`SELECT "currentBidCents" FROM "Auction" WHERE "id" = '${id}'`))
  return b.amount >= minNextBidCents(1000, b.read)
}
async function writeOld(b: Bidder, id: string) {
  await b.s.run(`INSERT INTO "AuctionBid" ("auctionId","userId","amountCents") VALUES ('${id}','${b.user}',${b.amount})`)
  await b.s.run(`UPDATE "Auction" SET "currentBidCents" = ${b.amount}, "bidCount" = "bidCount" + 1 WHERE "id" = '${id}'`)
  return true
}
async function writeNew(b: Bidder, id: string) {
  const n = Number(
    (await b.s.run(
      `WITH u AS (UPDATE "Auction" SET "currentBidCents" = ${b.amount}, "bidCount" = "bidCount" + 1
        WHERE "id" = '${id}' AND "currentBidCents" = ${b.read} AND "status" NOT IN ('ENDED','CANCELLED') AND "endsAt" > now()
        RETURNING 1) SELECT count(*) FROM u`,
    )).split("\n").pop(),
  )
  if (n !== 1) return false
  await b.s.run(`INSERT INTO "AuctionBid" ("auctionId","userId","amountCents") VALUES ('${id}','${b.user}',${b.amount})`)
  return true
}

/** Both bidders READ first, then A writes (uncommitted), then B writes (must wait on the row lock), then A commits. */
async function race(id: string, a: Omit<Bidder, "s">, b: Omit<Bidder, "s">, write: typeof writeNew) {
  const A: Bidder = { ...a, s: new S() }
  const B: Bidder = { ...b, s: new S() }
  await A.s.run("BEGIN")
  await B.s.run("BEGIN")
  const okA = await read(A, id)
  const okB = await read(B, id)
  const wa = okA ? await write(A, id) : false
  const pidB = await B.s.pid()
  const pb = okB ? write(B, id) : Promise.resolve(false)
  const waited = okB ? await waitsOnLock(pidB) : false
  await A.s.run("COMMIT")
  const wb = await pb
  await B.s.run("COMMIT")
  A.s.close()
  B.s.close()
  return { wa, wb, waited }
}
const state = (id: string) => q(`SELECT "currentBidCents" || '|' || "bidCount" FROM "Auction" WHERE "id" = '${id}'`)
const maxBid = (id: string) => Number(q(`SELECT coalesce(max("amountCents"),0) FROM "AuctionBid" WHERE "auctionId" = '${id}'`))
const bids = (id: string) => q(`SELECT string_agg("userId" || ':' || "amountCents", ',' ORDER BY "id") FROM "AuctionBid" WHERE "auctionId" = '${id}'`)

async function main() {
  admin(`CREATE DATABASE ${DB}`)
  try {
    q(`CREATE TABLE "Auction" ("id" text PRIMARY KEY, "startPriceCents" int NOT NULL, "currentBidCents" int NOT NULL DEFAULT 0,
        "bidCount" int NOT NULL DEFAULT 0, "status" text NOT NULL DEFAULT 'LIVE', "endsAt" timestamptz NOT NULL)`)
    q(`CREATE TABLE "AuctionBid" ("id" serial PRIMARY KEY, "auctionId" text, "userId" text, "amountCents" int)`)
    const mk = (id: string, current = 1000, status = "LIVE", ends = "now() + interval '1 hour'") =>
      q(`INSERT INTO "Auction" VALUES ('${id}', 1000, ${current}, 0, '${status}', ${ends})`)

    // 1 OLD: 1100 then 1060 concurrently (both ≥ min 1100? no: min after 1000 is 1100) → use 1200 and 1150
    mk("old")
    await race("old", { user: "hi", amount: 1200 }, { user: "lo", amount: 1150 }, writeOld)
    check("CONTROL old code: the LOWER bid (1150) overwrites the higher one (1200): current price goes DOWN", state("old") === "1150|2" && maxBid("old") === 1200, `${state("old")}, max bid ${maxBid("old")}`)
    // …and a third bidder is then accepted UNDER the real top bid (min from 1150 = 1250 > 1200 here; show with 1210)
    const thirdMin = minNextBidCents(1000, 1150)
    check("CONTROL old code: the next minimum is computed from the wrong price", thirdMin < minNextBidCents(1000, 1200), `min ${thirdMin} instead of ${minNextBidCents(1000, 1200)}`)

    // 2 NEW: same race → B waits, then refused; price = highest
    mk("new")
    const r2 = await race("new", { user: "hi", amount: 1200 }, { user: "lo", amount: 1150 }, writeNew)
    check("new code: second bidder waits on the lock, is refused; price stays 1200, one bid recorded", r2.waited && r2.wa && !r2.wb && state("new") === "1200|1" && bids("new") === "hi:1200", `${state("new")} ${bids("new")}`)

    // 3 NEW: the HIGHER bid comes second → it is refused too (price changed under it): retry is the client's job,
    //   the invariant "current = max bid" holds; on retry with the fresh price it is accepted.
    mk("new2")
    const r3 = await race("new2", { user: "lo", amount: 1150 }, { user: "hi", amount: 1300 }, writeNew)
    check("new code: higher bid arriving second is refused (stale price), nothing overwritten", r3.wa && !r3.wb && state("new2") === "1150|1")
    const retry: Bidder = { s: new S(), user: "hi", amount: 1300 }
    const okRetry = (await read(retry, "new2")) && (await writeNew(retry, "new2"))
    retry.s.close()
    check("…its retry on the fresh price is accepted: price 1300, 2 bids", okRetry && state("new2") === "1300|2", state("new2"))

    // 4 NEW: equal bids concurrently → exactly one accepted (first come)
    mk("tie")
    const r4 = await race("tie", { user: "a", amount: 1200 }, { user: "b", amount: 1200 }, writeNew)
    check("new code: two EQUAL bids → exactly one accepted", Number(r4.wa) + Number(r4.wb) === 1 && state("tie") === "1200|1" && bids("tie") === "a:1200")

    // 5 NEW: invariant over many concurrent pairs: current price = max recorded bid, bidCount = number of bids
    let ok = true
    for (let i = 0; i < 6; i++) {
      const id = `inv${i}`
      mk(id)
      const amounts = [1100 + i * 37, 1100 + ((i * 53) % 200)]
      await race(id, { user: "x", amount: amounts[0]! }, { user: "y", amount: amounts[1]! }, writeNew)
      const [cur, cnt] = state(id).split("|").map(Number)
      const n = Number(q(`SELECT count(*) FROM "AuctionBid" WHERE "auctionId" = '${id}'`))
      if (cur !== maxBid(id) || cnt !== n) ok = false
    }
    check("new code: over 6 races, currentBidCents = max(bid) and bidCount = number of bid rows, always", ok)

    // 6 NEW: auction ended / cancelled between read and write → refused, no bid row
    mk("ended")
    const e: Bidder = { s: new S(), user: "late", amount: 1200 }
    await e.s.run("BEGIN")
    await read(e, "ended")
    q(`UPDATE "Auction" SET "status" = 'ENDED' WHERE "id" = 'ended'`)
    const wrote = await writeNew(e, "ended")
    await e.s.run("COMMIT")
    e.s.close()
    check("new code: auction closed between read and write → bid refused, nothing recorded", !wrote && bids("ended") === "")
    mk("expired", 1000, "LIVE", "now() - interval '1 second'")
    const x: Bidder = { s: new S(), user: "late", amount: 1200, read: 1000 }
    check("new code: past endsAt (checked in SQL, not only in JS) → refused", !(await writeNew(x, "expired")))
    x.s.close()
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
