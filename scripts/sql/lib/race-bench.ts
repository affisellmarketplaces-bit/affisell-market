/**
 * COMMON PostgreSQL RACE BENCH (session B, "Concurrency Proof Engine" step 2). Local throwaway databases only.
 *
 * What every money / stock race harness of this repository did by hand (agent balance #79, auction bids, claims #76,
 * reconciler #80, Lightning A3), in one place:
 *   - `withThrowawayDb(prefix, fn)`: refuses any PGHOST that is not a local socket / localhost, creates a fresh
 *     database, runs `fn`, ALWAYS drops it (even on failure);
 *   - `forcedRace(...)`: two REAL sessions; both READ before either WRITES; A writes (uncommitted); B writes and is
 *     OBSERVED waiting on A's row lock in pg_stat_activity (so the interleaving is proven, not hoped for); A commits,
 *     B finishes. Returns what each side returned and whether B really waited;
 *   - `checks()`: PASS/FAIL lines + exit code.
 * A harness built on it states the invariant once and runs it against the OLD shape (control: the bench must SEE the
 * bug) and the NEW one (the bug is gone). A control that does not fail means the bench did not force the race.
 */
import { execFileSync } from "node:child_process"

import { PsqlSession } from "./psql-session"

export function assertLocalPg(): void {
  if (!/^(\/|localhost$|127\.0\.0\.1$)/.test(process.env.PGHOST ?? "")) {
    throw new Error("race-bench refused: PGHOST must be a local socket directory or localhost")
  }
}

export function psqlAdmin(sql: string, db = "postgres"): string {
  return execFileSync("psql", ["-qAtX", "-v", "ON_ERROR_STOP=1", "-d", db, "-c", sql], { encoding: "utf8" }).trim()
}

export async function withThrowawayDb<T>(prefix: string, fn: (db: { name: string; q: (sql: string) => string }) => Promise<T>): Promise<T> {
  assertLocalPg()
  const name = `${prefix.replace(/\W/g, "").slice(0, 20)}_${process.pid}_${Math.random().toString(36).slice(2, 6)}`
  psqlAdmin(`CREATE DATABASE ${name}`)
  const previous = process.env.PGDATABASE
  process.env.PGDATABASE = name
  try {
    return await fn({ name, q: (sql) => psqlAdmin(sql, name) })
  } finally {
    process.env.PGDATABASE = previous
    psqlAdmin(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
  }
}

async function backendPid(s: PsqlSession): Promise<number> {
  const [r] = await s.$queryRawUnsafe<Array<{ pid: number }>>("SELECT pg_backend_pid() AS pid")
  return r!.pid
}

export async function waitsOnLock(dbName: string, pid: number, timeoutMs = 5000): Promise<boolean> {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    if (psqlAdmin(`SELECT wait_event_type FROM pg_stat_activity WHERE pid = ${pid}`, dbName) === "Lock") return true
    await new Promise((r) => setTimeout(r, 25))
  }
  return false
}

const isError = (v: unknown): v is { error: string } => typeof v === "object" && v !== null && "error" in v

export type Side<R, W> = { read: (s: PsqlSession) => Promise<R>; write: (s: PsqlSession, read: R) => Promise<W> }

/**
 * Forced interleaving, step by step: BEGIN A, BEGIN B → A reads → B reads (both see the same state) → A writes
 * (uncommitted, holds the row lock) → B writes (must BLOCK on A's lock: observed in pg_stat_activity) → A commits →
 * B's write proceeds → B commits. A write that throws is returned as { error } and its transaction rolled back.
 */
export async function forcedRace<RA, WA, RB, WB>(dbName: string, a: Side<RA, WA>, b: Side<RB, WB>) {
  const A = new PsqlSession()
  const B = new PsqlSession()
  try {
    const pidB = await backendPid(B)
    await A.exec("BEGIN")
    await B.exec("BEGIN")
    const ra = await a.read(A)
    const rb = await b.read(B)
    let aOut: WA | { error: string }
    try {
      aOut = await a.write(A, ra)
    } catch (e) {
      aOut = { error: String(e) }
    }
    const bPending = b.write(B, rb).then(
      (v) => v as WB | { error: string },
      (e) => ({ error: String(e) }),
    )
    const bWaited = await waitsOnLock(dbName, pidB, 1500)
    await A.exec(isError(aOut) ? "ROLLBACK" : "COMMIT")
    const bOut = await bPending
    await B.exec(isError(bOut) ? "ROLLBACK" : "COMMIT")
    return { aOut, bOut, bWaited }
  } finally {
    await A.close().catch(() => undefined)
    await B.close().catch(() => undefined)
  }
}

export function checks() {
  let passes = 0
  let failures = 0
  return {
    check(name: string, ok: boolean, detail = "") {
      if (ok) passes++
      else failures++
      console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`)
    },
    done(): never {
      console.log(failures === 0 ? `ALL ${passes} CHECKS PASSED` : `${failures} FAILED, ${passes} passed`)
      process.exit(failures === 0 ? 0 : 1)
    },
  }
}
