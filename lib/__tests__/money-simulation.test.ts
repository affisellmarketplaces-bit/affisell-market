import { describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { simulateCheckout } from "@/lib/finance/money-simulation"

const SEEDS = Array.from({ length: 3000 }, (_, i) => i + 1)

describe("money crisis simulator — hostile histories through the real money rules", () => {
  it("never over-refunds a charge, never takes one order's refund from another, never reverses more than paid", () => {
    const failures: string[] = []
    for (const seed of SEEDS) {
      const r = simulateCheckout({ seed })
      if (r.violations.length) failures.push(`seed ${seed}: ${r.violations.join("; ")}`)
    }
    expect(failures).toEqual([])
  })

  it("duplicated and concurrent refund requests never create two refunds for the same cumulative target", () => {
    for (const seed of SEEDS) {
      const r = simulateCheckout({ seed })
      const keys = r.refunds.map((x) => x.key)
      expect(new Set(keys).size).toBe(keys.length)
    }
  })

  it("when every reversal finally succeeds (no permanent failure), Affisell never funds an order (proportional Légion policy)", () => {
    let checked = 0
    for (const seed of SEEDS) {
      const r = simulateCheckout({ seed, legionPolicy: "proportional" })
      if (r.permanentFailures > 0) continue
      checked += 1
      for (const [orderId, kept] of Object.entries(r.keptByOrder)) {
        // Rounding of proportional shares: at most one cent per leg.
        expect(kept, `seed ${seed} ${orderId}`).toBeGreaterThanOrEqual(-3)
      }
    }
    expect(checked).toBeGreaterThan(1000)
  })

  it("with the CURRENT Légion policy (none), the only possible funding is the sponsor's bonus — and the radar sees it", () => {
    let legionLosses = 0
    for (const seed of SEEDS) {
      const r = simulateCheckout({ seed, legionPolicy: "none" })
      if (r.permanentFailures > 0) continue
      for (const o of r.orders) {
        const kept = r.keptByOrder[o.id]!
        if (kept >= -3) continue
        legionLosses += 1
        expect(-kept, `seed ${seed}`).toBeLessThanOrEqual(o.legionCents + 3)
        const d = r.diagnoses.find((x) => x.orderId === o.id)!
        expect(d.findings.map((f) => f.code)).toContain("legion_override_not_reclaimed")
      }
    }
    expect(legionLosses).toBeGreaterThan(0)
  })

  it("RADAR differential test: no false negative and no false positive on the platform floor", () => {
    let losses = 0
    let healthy = 0
    for (const seed of SEEDS) {
      const r = simulateCheckout({ seed, legionPolicy: "none" })
      for (const d of r.diagnoses) {
        const kept = r.keptByOrder[d.orderId]!
        const floor = d.findings.find((f) => f.code === "platform_below_floor")
        if (kept < -1) {
          losses += 1
          expect(floor, `seed ${seed} ${d.orderId}: lost ${-kept} but radar silent`).toBeDefined()
          expect(floor!.atRiskCents).toBe(-kept)
        } else {
          healthy += 1
          expect(floor, `seed ${seed} ${d.orderId}: radar reports a floor loss that did not happen`).toBeUndefined()
        }
      }
    }
    expect(losses).toBeGreaterThan(0)
    expect(healthy).toBeGreaterThan(0)
  })

  it("a refund that failed before being recorded is never clawed back from anyone (#51)", () => {
    for (const seed of SEEDS) {
      const r = simulateCheckout({ seed, refundFailRate: 0.3 })
      expect(r.violations.filter((v) => v.includes("that failed"))).toEqual([])
    }
  })
})
