import { beforeEach, describe, expect, it, vi } from "vitest"

import { decidePayoutGate, payoutGateMode } from "@/lib/finance/payout-gate"
import { __resetPayoutGateAlertsForTests, evaluatePayoutGateForRun } from "@/lib/finance/payout-gate.server"
import { REQUIRED_PREFLIGHT_CHECKS, type PreflightResult } from "@/lib/finance/payout-preflight"

const NOW = new Date("2026-12-03T18:00:00Z")

function result(over: Partial<Record<string, "PASS" | "WARNING" | "BLOCKED">> = {}, ageMs = 60_000): PreflightResult {
  const checks = REQUIRED_PREFLIGHT_CHECKS.map((id) => ({
    id,
    status: over[id] ?? "PASS",
    summary: id,
    evidence: [],
    recommendation: null,
  })) as unknown as PreflightResult["checks"]
  const verdict = checks.some((c) => c.status === "BLOCKED") ? "BLOCKED" : checks.some((c) => c.status === "WARNING") ? "WARNING" : "PASS"
  return { verdict, checks, generatedAt: new Date(NOW.getTime() - ageMs).toISOString() } as PreflightResult
}
const first = REQUIRED_PREFLIGHT_CHECKS[0]!
const second = REQUIRED_PREFLIGHT_CHECKS[1]!

describe("payout gate — pure decision", () => {
  it("PAYOUT_PREFLIGHT_GATE: exactly off | observe | warn | enforce; anything else (typo, empty) is observe", () => {
    expect(payoutGateMode("enforce")).toBe("enforce")
    expect(payoutGateMode(" warn ")).toBe("warn")
    expect(payoutGateMode("off")).toBe("off")
    for (const v of [undefined, "", "ENFORCE", "enforced", "on", "true"]) expect(payoutGateMode(v)).toBe("observe")
  })

  it("PASS and WARN never stop a run; WARN carries its check ids", () => {
    expect(decidePayoutGate({ mode: "enforce", result: result(), now: NOW })).toMatchObject({ verdict: "PASS", allowed: true, alert: false })
    expect(decidePayoutGate({ mode: "enforce", result: result({ [second]: "WARNING" }), now: NOW })).toMatchObject({
      verdict: "WARN",
      allowed: true,
      reasons: [second],
    })
  })

  it("BLOCK stops ONLY in enforce; warn and enforce alert; observe stays silent", () => {
    const r = result({ [first]: "BLOCKED" })
    expect(decidePayoutGate({ mode: "observe", result: r, now: NOW })).toMatchObject({ verdict: "BLOCK", allowed: true, alert: false })
    expect(decidePayoutGate({ mode: "warn", result: r, now: NOW })).toMatchObject({ verdict: "BLOCK", allowed: true, alert: true })
    expect(decidePayoutGate({ mode: "enforce", result: r, now: NOW })).toMatchObject({
      verdict: "BLOCK",
      allowed: false,
      alert: true,
      reasons: [first],
    })
  })

  it("a stale (> 15 min), future, missing or incomplete result is a BLOCK", () => {
    const stale = result({}, 16 * 60 * 1000)
    const future = result({}, -5 * 60 * 1000)
    const incomplete = { ...result(), checks: result().checks.slice(1) }
    for (const r of [stale, future, incomplete, null]) {
      expect(decidePayoutGate({ mode: "enforce", result: r as PreflightResult | null, now: NOW })).toMatchObject({ verdict: "BLOCK", allowed: false })
    }
  })

  it("a verdict that says PASS while a check is BLOCKED is a BLOCK (the checks win)", () => {
    const lying = { ...result({ [first]: "BLOCKED" }), verdict: "PASS" } as PreflightResult
    expect(decidePayoutGate({ mode: "enforce", result: lying, now: NOW }).allowed).toBe(false)
  })

  it("could not compute the verdict = BLOCK (no data ≠ no problem)", () => {
    expect(decidePayoutGate({ mode: "enforce", result: null, computeError: "StripeConnectionError", now: NOW })).toMatchObject({
      verdict: "BLOCK",
      allowed: false,
    })
  })

  it("off: nothing computed, everything allowed", () => {
    expect(decidePayoutGate({ mode: "off", result: null, now: NOW })).toMatchObject({ verdict: "SKIPPED", allowed: true })
  })
})

describe("payout gate — per run (never throws, fail closed, throttled alerts)", () => {
  beforeEach(() => {
    __resetPayoutGateAlertsForTests()
    vi.spyOn(console, "log").mockImplementation(() => {})
  })

  it("off never computes", async () => {
    const compute = vi.fn()
    await evaluatePayoutGateForRun({ job: "t", mode: "off", now: NOW, compute })
    expect(compute).not.toHaveBeenCalled()
  })

  it("a compute error or a timeout is a BLOCK, not a crash", async () => {
    const err = await evaluatePayoutGateForRun({ job: "t", mode: "enforce", now: NOW, compute: async () => { throw new Error("db down") }, alert: async () => {} })
    expect(err).toMatchObject({ verdict: "BLOCK", allowed: false })
    const slow = await evaluatePayoutGateForRun({
      job: "t",
      mode: "enforce",
      now: NOW,
      timeoutMs: 20,
      compute: () => new Promise(() => {}),
      alert: async () => {},
    })
    expect(slow).toMatchObject({ verdict: "BLOCK", allowed: false })
    expect(slow.reasons[0]).toMatch(/PayoutGateTimeout/)
  })

  it("alerts at most once per hour for the same reasons; a failing alert never breaks the run", async () => {
    const alert = vi.fn(async () => {
      throw new Error("slack down")
    })
    const compute = async () => result({ [first]: "BLOCKED" })
    await evaluatePayoutGateForRun({ job: "t", mode: "enforce", now: NOW, compute, alert })
    await evaluatePayoutGateForRun({ job: "t", mode: "enforce", now: new Date(NOW.getTime() + 15 * 60_000), compute: async () => result({ [first]: "BLOCKED" }, 0), alert })
    expect(alert).toHaveBeenCalledTimes(1)
    await evaluatePayoutGateForRun({ job: "t", mode: "enforce", now: new Date(NOW.getTime() + 61 * 60_000), compute: async () => ({ ...result({ [first]: "BLOCKED" }, 0), generatedAt: new Date(NOW.getTime() + 61 * 60_000).toISOString() }), alert })
    expect(alert).toHaveBeenCalledTimes(2)
  })
})

describe("payout gate — wired into the transfer job", () => {
  it("enforce + BLOCK: the job stops before reading a single attempt; nothing is paid", async () => {
    const { runProcessTransfersJob } = await import("@/lib/transfers/process-transfers")
    const processOne = vi.fn(async () => "success" as const)
    const r = await runProcessTransfersJob({
      processOne,
      gate: async () => decidePayoutGate({ mode: "enforce", result: result({ [first]: "BLOCKED" }), now: NOW }),
    })
    expect(processOne).not.toHaveBeenCalled()
    expect(r).toMatchObject({ success: 0, failed: 0, scanned: 0, gate: { allowed: false, verdict: "BLOCK" } })
  })
})

describe("payout gate — per-call money-out paths (shared, cached decision)", () => {
  it("off / observe: nothing computed, always allowed", async () => {
    const { payoutGateForMoneyOut, __resetMoneyOutGateForTests } = await import("@/lib/finance/payout-gate.server")
    __resetMoneyOutGateForTests()
    const evaluate = vi.fn()
    for (const mode of ["off", "observe"] as const) {
      expect((await payoutGateForMoneyOut("lightning", { mode, evaluate })).allowed).toBe(true)
    }
    expect(evaluate).not.toHaveBeenCalled()
  })

  it("warn / enforce: one computation shared by concurrent calls, reused < 5 min, recomputed after", async () => {
    const { payoutGateForMoneyOut, __resetMoneyOutGateForTests } = await import("@/lib/finance/payout-gate.server")
    __resetMoneyOutGateForTests()
    const blocked = decidePayoutGate({ mode: "enforce", result: result({ [first]: "BLOCKED" }), now: NOW })
    const evaluate = vi.fn(async () => blocked)
    const calls = await Promise.all(
      ["agent_withdrawal", "lightning", "legion_referral_override"].map((p) => payoutGateForMoneyOut(p, { mode: "enforce", now: NOW, evaluate })),
    )
    expect(calls.every((d) => d.allowed === false)).toBe(true)
    expect(evaluate).toHaveBeenCalledTimes(1)
    await payoutGateForMoneyOut("lightning", { mode: "enforce", now: new Date(NOW.getTime() + 4 * 60_000), evaluate })
    expect(evaluate).toHaveBeenCalledTimes(1)
    await payoutGateForMoneyOut("lightning", { mode: "enforce", now: new Date(NOW.getTime() + 6 * 60_000), evaluate })
    expect(evaluate).toHaveBeenCalledTimes(2)
  })

  it("a cached decision of another mode is not reused (switching warn → enforce takes effect at once)", async () => {
    const { payoutGateForMoneyOut, __resetMoneyOutGateForTests } = await import("@/lib/finance/payout-gate.server")
    __resetMoneyOutGateForTests()
    const evaluate = vi.fn(async ({ mode }: { mode?: string }) =>
      decidePayoutGate({ mode: mode as "warn" | "enforce", result: result({ [first]: "BLOCKED" }), now: NOW }),
    )
    expect((await payoutGateForMoneyOut("p", { mode: "warn", now: NOW, evaluate: evaluate as never })).allowed).toBe(true)
    expect((await payoutGateForMoneyOut("p", { mode: "enforce", now: NOW, evaluate: evaluate as never })).allowed).toBe(false)
  })
})

describe("invariant — every Stripe transfer creation is behind the payout gate", () => {
  it("each file calling transfers.create checks the gate BEFORE the first call (the job checks it at run start)", async () => {
    const { execSync } = await import("node:child_process")
    const { readFileSync } = await import("node:fs")
    const files = execSync("git grep -l 'transfers.create(' -- lib app ':!lib/__tests__' || true", { encoding: "utf8" })
      .split("\n")
      .filter((f) => /\.(ts|tsx)$/.test(f))
    expect(files.length).toBeGreaterThanOrEqual(7)
    const missing: string[] = []
    for (const f of files) {
      const src = readFileSync(f, "utf8")
      const create = src.indexOf("transfers.create(")
      // process-transfers: the per-attempt function sits above the job in the file; the job judges the gate at run start.
      if (f === "lib/transfers/process-transfers.ts") {
        if (!/const gate = await \(options\?\.gate \?\? \(\(job: string\) => evaluatePayoutGateForRun\(\{ job \}\)\)\)\(metric\)/.test(src)) missing.push(f)
        continue
      }
      const gate = src.indexOf("payoutGateForMoneyOut(")
      if (gate < 0 || gate > create) missing.push(f)
    }
    expect(missing).toEqual([])
  })
})
