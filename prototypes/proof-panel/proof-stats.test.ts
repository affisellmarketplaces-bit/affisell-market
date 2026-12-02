/**
 * Tests du prototype isolé du panneau de preuve (données SIMULÉES uniquement).
 * Ils vérifient les propriétés mathématiques du noyau, pas des chiffres réels d'Affisell.
 */
import { describe, expect, it } from "vitest"

import {
  SCENARIOS,
  betaCdf,
  betaQuantile,
  binomCdf,
  calibration,
  declaredVsMeasured,
  deliveryWindow,
  kaplanMeier,
  kmQuantile,
  mulberry32,
  provenanceLevel,
  rateEstimate,
  simulateScenario,
  wilson,
} from "./proof-stats.mjs"

describe("Kaplan-Meier", () => {
  it("without censoring equals the empirical distribution", () => {
    const t = [1, 2, 2, 3, 4]
    const km = kaplanMeier(t, [1, 1, 1, 1, 1])
    expect(km.map((s) => [s.t, Number(s.S.toFixed(4))])).toEqual([
      [1, 0.8],
      [2, 0.4],
      [3, 0.2],
      [4, 0],
    ])
    expect(kmQuantile(km, 0.5)).toBe(2)
  })

  it("handles right censoring (textbook example)", () => {
    // 6 sujets : événements à 1, 3, 4 ; censures à 2, 5, 6.
    const km = kaplanMeier([1, 2, 3, 4, 5, 6], [1, 0, 1, 1, 0, 0])
    // S(1)=5/6 ; S(3)=5/6·3/4=0.625 ; S(4)=0.625·2/3≈0.4167
    expect(km.map((s) => Number(s.S.toFixed(4)))).toEqual([0.8333, 0.625, 0.4167])
  })

  it("ignoring parcels still in transit would bias the delay SHORT", () => {
    const times = [5, 6, 7, 8, 9, 9, 9, 9]
    const events = [1, 1, 1, 1, 0, 0, 0, 0] // les 4 derniers : encore en route à 9 jours
    const naive = kmQuantile(kaplanMeier(times.slice(0, 4), [1, 1, 1, 1]), 0.9)
    const km = kmQuantile(kaplanMeier(times, events), 0.9)
    expect(naive).toBe(8)
    expect(km).toBeNull() // honnête : la queue n'est pas connue, on ne l'invente pas
  })
})

describe("delivery window — precision rule, no fixed order count", () => {
  it("is shown for a regular supplier with many orders", () => {
    const w = simulateScenario("regular").window as Record<string, number | string | null>
    expect(w.status).toBe("shown")
    expect(w.lo as number).toBeLessThan(w.hi as number)
    expect(w.widthHi as number).toBeLessThanOrEqual(2)
  })

  it("is NOT shown on a small sample, and the category estimate is labelled as such", () => {
    const r = simulateScenario("small")
    expect(r.window.status).toBe("imprecise")
    expect(r.fallback?.source).toBe("category")
  })

  it("says the tail is unknown when many parcels are lost or cancelled", () => {
    const w = simulateScenario("heavyTail").window as Record<string, number | string | null>
    expect(w.status).toBe("tail_unknown")
    expect(w.hi).toBeNull()
  })

  it("the same precision rule can accept a small regular sample and refuse a larger noisy one", () => {
    const tight = Array.from({ length: 15 }, (_, i) => ({ days: 7 + (i % 3) * 0.5, delivered: true }))
    const rand = mulberry32(5)
    const noisy = Array.from({ length: 60 }, () => ({ days: 3 + rand() * 30, delivered: true }))
    expect(deliveryWindow(tight).status).toBe("shown")
    expect(deliveryWindow(noisy).status).toBe("imprecise")
  })

  it("is reproducible: same seed, same panel", () => {
    expect(JSON.stringify(simulateScenario("regular", 42))).toBe(JSON.stringify(simulateScenario("regular", 42)))
  })

  it("no data → no window", () => {
    expect(deliveryWindow([]).status).toBe("no_data")
  })
})

describe("rates — never '100 %' on a handful of orders", () => {
  it("3 on time out of 3 shows a lower bound well below 100 % and is not displayed", () => {
    const r = rateEstimate(3, 3, 0.85)
    expect(r.lower).toBeLessThan(0.75)
    expect(r.status).toBe("imprecise")
  })

  it("404 / 420 is displayed with a lower bound under the raw rate", () => {
    const r = rateEstimate(404, 420, 0.85)
    expect(r.status).toBe("shown")
    expect(r.lower).toBeLessThan(404 / 420)
  })

  it("beta quantile inverts the beta CDF", () => {
    const q = betaQuantile(0.05, 10, 3)
    expect(betaCdf(q, 10, 3)).toBeCloseTo(0.05, 6)
  })

  it("Wilson interval matches the known 8/10 value", () => {
    const w = wilson(8, 10)
    expect(w.lo).toBeCloseTo(0.4902, 3)
    expect(w.hi).toBeCloseTo(0.9433, 3)
  })
})

describe("calibration", () => {
  it("binomial CDF is exact on a small case", () => {
    // P(X ≤ 1), X ~ B(3, 0.5) = 4/8
    expect(binomCdf(1, 3, 0.5)).toBeCloseTo(0.5, 10)
  })

  it("the fixed 75 % threshold is not sample-size aware: 7/10 warns, the test does not reject", () => {
    const c = calibration(7, 10)
    expect(c.fixed).toBe("warn")
    expect(c.statistical).toBe("consistent")
  })

  it("a carrier change that breaks the window is caught by both readings", () => {
    const r = simulateScenario("miscalibrated")
    expect(r.calibration.statistical).toBe("too_narrow")
    expect(r.calibration.fixed).toBe("suspend")
  })
})

describe("declared vs measured", () => {
  it("shows both when the declaration is too optimistic", () => {
    const r = simulateScenario("contradiction")
    expect(r.comparison.kind).toBe("contradiction_optimistic")
  })

  it("keeps the declaration alone when the measure is not precise enough", () => {
    expect(declaredVsMeasured({ minDays: 5, maxDays: 8 }, { status: "imprecise" }).kind).toBe("declaration_only")
  })
})

describe("media provenance — every seal says what it does NOT prove", () => {
  it("C2PA proves a signed history, not that the scene is authentic or the item the one shipped", () => {
    const p = provenanceLevel({ c2pa: { valid: true, signer: "X", edits: [] }, uploaderRole: "supplier" })
    expect(p.level).toBe("c2pa")
    expect(p.notProven.join(" ")).toMatch(/authentique/)
    expect(p.notProven.join(" ")).toMatch(/expédié/)
  })

  it("an image already published by another seller is flagged, never sealed", () => {
    expect(provenanceLevel({ uploaderRole: "supplier", duplicateOfOtherSeller: true, affisellManifest: true }).level).toBe("doubtful")
  })

  it("a customer photo needs a delivered order AND consent", () => {
    expect(provenanceLevel({ uploaderRole: "buyer", linkedDeliveredOrder: true, consent: false }).level).toBe("unknown")
    expect(provenanceLevel({ uploaderRole: "buyer", linkedDeliveredOrder: true, consent: true }).level).toBe("customer")
  })

  it("no label ever claims the media is 'real' or 'authentic'", () => {
    for (const key of Object.keys(SCENARIOS)) {
      const label = simulateScenario(key).media.label
      expect(label).not.toMatch(/réel|authentique|garanti/i)
    }
  })
})

describe("simulation flag", () => {
  it("every scenario is marked simulated", () => {
    for (const key of Object.keys(SCENARIOS)) expect(simulateScenario(key).simulated).toBe(true)
  })
})
