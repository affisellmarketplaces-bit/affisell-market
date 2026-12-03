#!/usr/bin/env node
/**
 * Two payout schedulers (GitHub Actions + Vercel Cron) running lib/transfers/process-transfers.ts's protocol at the
 * same time, with faults injected during the Stripe call — on a REAL local PostgreSQL (throwaway DB).
 *
 * MODEL, not the real code: the query engine Prisma needs cannot be downloaded here, so each step of the job is
 * reproduced with the SQL Prisma emits for it (same WHERE clauses), in the same order:
 *   1. claim:  UPDATE … SET lastAttemptAt = now WHERE id AND status='PENDING' AND (lastAttemptAt IS NULL OR < now-lease)
 *   2. (slow Stripe calls: may outlive the lease)
 *   3. list the leg's existing transfers at Stripe: several → held; one → adopt (no create)
 *   4. fence:  UPDATE … SET lastAttemptAt = now WHERE id AND status='PENDING' AND lastAttemptAt = <my lease>  (else stop)
 *   5. create with idempotency key transfer_{order}_{ROLE} (Stripe: same key inside its window → same transfer)
 *   6. record: UPDATE … SET status='SUCCESS' WHERE id AND status='PENDING';  on error: attempts+1 (FAILED at 3),
 *      conditional on status='PENDING' (a failure never overwrites a SUCCESS)
 * Faults: crash after create (no record), timeout after create (ambiguous → error path), error before create, slow
 * call beyond the lease. A NAIVE variant (no fence, no list, short idempotency window) is the positive control: the
 * harness must SEE double transfers there, otherwise it proves nothing.
 *
 *   PGHOST=/tmp PGPORT=55432 PGUSER=postgres NODE_PATH=<dir with pg> node scripts/sql/sim-two-payout-schedulers.mjs
 */
import { createRequire } from "node:module"
import { execFileSync } from "node:child_process"

const require = createRequire(import.meta.url)
let pg
try {
  pg = require("pg")
} catch {
  console.error("needs the `pg` package (npm i --no-save pg, or NODE_PATH)")
  process.exit(2)
}
if (!/^(\/|localhost$|127\.0\.0\.1$)/.test(process.env.PGHOST ?? "")) {
  console.error("refused: local PostgreSQL only")
  process.exit(2)
}
const DB = `sim_payout_${process.pid}`
const admin = (sql) => execFileSync("psql", ["-qAtX", "-d", "postgres", "-c", sql], { encoding: "utf8" })
const LEASE_MS = 300 // models TRANSFER_LEASE_MS (5 min) — time compressed
const IDEM_MS = 4000 // models Stripe's ~24 h idempotency window
const LEGS = 150
const rand = (() => {
  let a = 12345
  return () => ((a = (a * 1664525 + 1013904223) >>> 0) / 2 ** 32)
})()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function setup(c) {
  await c.query(`DROP TABLE IF EXISTS attempt, stripe_transfer, idem;
    CREATE TABLE attempt (id text PRIMARY KEY, status text NOT NULL DEFAULT 'PENDING', attempts int NOT NULL DEFAULT 0,
      "lastAttemptAt" timestamptz, amount int NOT NULL, transfer_id int, error text);
    CREATE TABLE stripe_transfer (id serial PRIMARY KEY, leg text NOT NULL, amount int NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp());
    CREATE TABLE idem (key text PRIMARY KEY, transfer_id int NOT NULL, created_at timestamptz NOT NULL);`)
  await c.query(`INSERT INTO attempt (id, amount) SELECT 'leg' || g, 1000 + g FROM generate_series(1, ${LEGS}) g`)
}

/** Fake Stripe transfers.create with idempotency: same key inside the window → the same transfer, never a new one. */
async function stripeCreate(c, leg, amount, idemMs) {
  await c.query("BEGIN")
  try {
    await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [leg])
    const hit = await c.query(
      `SELECT transfer_id FROM idem WHERE key = $1 AND created_at > clock_timestamp() - ($2 || ' milliseconds')::interval`,
      [leg, String(idemMs)],
    )
    let id
    if (hit.rowCount) id = hit.rows[0].transfer_id
    else {
      id = (await c.query("INSERT INTO stripe_transfer (leg, amount) VALUES ($1, $2) RETURNING id", [leg, amount])).rows[0].id
      await c.query(
        `INSERT INTO idem (key, transfer_id, created_at) VALUES ($1, $2, clock_timestamp())
         ON CONFLICT (key) DO UPDATE SET transfer_id = EXCLUDED.transfer_id, created_at = EXCLUDED.created_at`,
        [leg, id],
      )
    }
    await c.query("COMMIT")
    return id
  } catch (e) {
    await c.query("ROLLBACK")
    throw e
  }
}

async function runAttempt(c, a, { naive, faults, stats }) {
  const leaseNow = (await c.query("SELECT clock_timestamp() AS t")).rows[0].t
  const claimed = await c.query(
    `UPDATE attempt SET "lastAttemptAt" = $2 WHERE id = $1 AND status = 'PENDING'
       AND ("lastAttemptAt" IS NULL OR "lastAttemptAt" < $2::timestamptz - ($3 || ' milliseconds')::interval)`,
    [a.id, leaseNow, String(LEASE_MS)],
  )
  if (claimed.rowCount !== 1) return stats.skipped++
  try {
    if (faults && rand() < 0.15) await sleep(LEASE_MS * (1 + rand())) // slow account/refund calls: lease outlived
    let existing = null
    if (!naive) {
      const found = (await c.query("SELECT id, amount FROM stripe_transfer WHERE leg = $1", [a.id])).rows
      if (found.length > 1) return stats.held++
      existing = found[0] ?? null
      if (!existing) {
        const renewed = await c.query(
          `UPDATE attempt SET "lastAttemptAt" = clock_timestamp() WHERE id = $1 AND status = 'PENDING' AND "lastAttemptAt" = $2`,
          [a.id, leaseNow],
        )
        if (renewed.rowCount !== 1) return stats.leaseLost++
      }
    }
    if (faults && !existing && rand() < 0.05) throw new Error("error_before_create")
    const transferId = existing ? existing.id : await stripeCreate(c, a.id, a.amount, naive ? 50 : IDEM_MS)
    if (faults && !existing) {
      const r = rand()
      if (r < 0.1) return stats.crashAfterCreate++ // process killed: nothing recorded
      if (r < 0.2) throw new Error("timeout_after_create") // ambiguous: created, but the caller saw an error
    }
    if (faults && rand() < 0.1) await sleep(LEASE_MS * 2) // stalled right before recording
    const rec = await c.query(
      `UPDATE attempt SET status = 'SUCCESS', transfer_id = $2 WHERE id = $1 AND status = 'PENDING'`,
      [a.id, transferId],
    )
    if (rec.rowCount === 1) stats.success++
    else stats.recordLost++
  } catch (e) {
    stats.errors++
    await c.query(
      `UPDATE attempt SET attempts = attempts + 1, status = CASE WHEN attempts + 1 >= 3 THEN 'FAILED' ELSE 'PENDING' END,
         error = $2, "lastAttemptAt" = clock_timestamp() WHERE id = $1 AND status = 'PENDING'`,
      [a.id, e.message],
    )
  }
}

async function scheduler(name, { naive, faults, stopAfterMs, durationMs }) {
  const c = new pg.Client({ database: DB })
  await c.connect()
  const stats = { name, runs: 0, success: 0, skipped: 0, held: 0, leaseLost: 0, errors: 0, crashAfterCreate: 0, recordLost: 0 }
  const t0 = Date.now()
  while (Date.now() - t0 < durationMs && !(stopAfterMs && Date.now() - t0 > stopAfterMs)) {
    stats.runs++
    const rows = (await c.query(`SELECT id, amount FROM attempt WHERE status = 'PENDING' AND attempts < 3 ORDER BY id LIMIT 50`)).rows
    if (!rows.length) break
    await Promise.all([0, 1, 2].map(async (lane) => { // a run handles attempts in 3 parallel lanes (worst case)
      for (let i = lane; i < rows.length; i += 3) await runAttempt(lanes[name][lane], rows[i], { naive, faults, stats })
    }))
    await sleep(20 + rand() * 40)
  }
  await c.end()
  return stats
}
const lanes = {}

async function scenario(label, opts) {
  const c = new pg.Client({ database: DB })
  await c.connect()
  await setup(c)
  for (const n of opts.schedulers.map((s) => s.name)) {
    lanes[n] = await Promise.all([0, 1, 2].map(async () => {
      const l = new pg.Client({ database: DB })
      await l.connect()
      return l
    }))
  }
  const stats = await Promise.all(opts.schedulers.map((s) => scheduler(s.name, { ...opts, ...s })))
  // recovery pass: one clean scheduler, no faults, after every lease and idempotency window has expired
  if (opts.recover) {
    await sleep(IDEM_MS + LEASE_MS)
    lanes.recovery = await Promise.all([0, 1, 2].map(async () => {
      const l = new pg.Client({ database: DB })
      await l.connect()
      return l
    }))
    stats.push(await scheduler("recovery", { naive: opts.naive, faults: false, durationMs: 20000 }))
  }
  const q = async (sql) => Number((await c.query(sql)).rows[0].n)
  const res = {
    label,
    legs: LEGS,
    double_transfers: await q(`SELECT count(*) AS n FROM (SELECT leg FROM stripe_transfer GROUP BY leg HAVING count(*) > 1) d`),
    success_without_transfer: await q(`SELECT count(*) AS n FROM attempt WHERE status = 'SUCCESS' AND transfer_id IS NULL`),
    success_wrong_transfer: await q(`SELECT count(*) AS n FROM attempt a JOIN stripe_transfer t ON t.id = a.transfer_id WHERE t.leg <> a.id`),
    paid_and_recorded: await q(`SELECT count(*) AS n FROM attempt WHERE status = 'SUCCESS'`),
    paid_not_recorded_pending: await q(`SELECT count(*) AS n FROM attempt a WHERE status = 'PENDING' AND EXISTS (SELECT 1 FROM stripe_transfer t WHERE t.leg = a.id)`),
    paid_but_failed_record: await q(`SELECT count(*) AS n FROM attempt a WHERE status = 'FAILED' AND EXISTS (SELECT 1 FROM stripe_transfer t WHERE t.leg = a.id)`),
    unpaid_failed: await q(`SELECT count(*) AS n FROM attempt a WHERE status = 'FAILED' AND NOT EXISTS (SELECT 1 FROM stripe_transfer t WHERE t.leg = a.id)`),
    unpaid_pending: await q(`SELECT count(*) AS n FROM attempt a WHERE status = 'PENDING' AND NOT EXISTS (SELECT 1 FROM stripe_transfer t WHERE t.leg = a.id)`),
    schedulers: stats,
  }
  for (const n of Object.keys(lanes)) for (const l of lanes[n]) await l.end()
  for (const k of Object.keys(lanes)) delete lanes[k]
  await c.end()
  return res
}

admin(`DROP DATABASE IF EXISTS ${DB}`)
admin(`CREATE DATABASE ${DB}`)
try {
  const two = [{ name: "github" }, { name: "vercel" }]
  const results = [
    await scenario("two schedulers, faults, protocol of process-transfers", { schedulers: two, faults: true, durationMs: 15000, recover: true }),
    await scenario("one scheduler dies at 300 ms, the other carries on", { schedulers: [{ name: "github", stopAfterMs: 300 }, { name: "vercel" }], faults: true, durationMs: 15000, recover: true }),
    await scenario("only one scheduler, and it dies at 300 ms (today's single point of failure)", { schedulers: [{ name: "github", stopAfterMs: 300 }], faults: true, durationMs: 15000, recover: false }),
    await scenario("POSITIVE CONTROL: naive job (no fence, no Stripe list, short idempotency)", { schedulers: two, faults: true, naive: true, durationMs: 15000, recover: true }),
  ]
  for (const r of results) console.log(JSON.stringify({ ...r, schedulers: r.schedulers.map(({ name, runs, success, leaseLost, crashAfterCreate, errors }) => ({ name, runs, success, leaseLost, crashAfterCreate, errors })) }))
  const [a, b, single, naive] = results
  const ok =
    a.double_transfers === 0 && a.success_without_transfer === 0 && a.success_wrong_transfer === 0 &&
    b.double_transfers === 0 && b.success_without_transfer === 0 &&
    a.paid_not_recorded_pending === 0 && b.paid_not_recorded_pending === 0 && // every crash was adopted by a later run
    b.unpaid_pending === 0 && // availability: the surviving scheduler paid everything not terminally failed
    single.unpaid_pending > 0 && // today: legs stay unpaid when the only scheduler stops
    naive.double_transfers > 0 // the harness can see double transfers
  console.log(ok ? "SIMULATION: PASS" : "SIMULATION: FAIL")
  process.exitCode = ok ? 0 : 1
} finally {
  admin(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`)
}
