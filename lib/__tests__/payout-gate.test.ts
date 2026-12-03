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
