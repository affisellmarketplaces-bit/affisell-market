import { describe, expect, it } from "vitest"

import {
  cosine,
  MOBILENETV2_FP32_THRESHOLDS as T,
  quantizeInt8,
  visualMatchTier,
} from "@/lib/visual-search/match-tiers"

const c = (item: string, score: number) => ({ item, score })

describe("visual search — honest tiers instead of invented percentages", () => {
  it("an exact product stands out from the second result → 'exact'", () => {
    expect(visualMatchTier([c("b", 0.81), c("a", 0.95)], T)).toEqual({ tier: "exact", ranked: ["a", "b"] })
  })

  it("a high score WITHOUT a clear gap is not exact (two near-identical products) → 'similar'", () => {
    expect(visualMatchTier([c("a", 0.95), c("b", 0.93)], T).tier).toBe("similar")
  })

  it("'similar' keeps only candidates above the floor, ranked, without exposing any score", () => {
    const r = visualMatchTier([c("x", 0.4), c("a", 0.72), c("b", 0.66)], T)
    expect(r).toEqual({ tier: "similar", ranked: ["a", "b"] })
  })

  it("nothing close enough, empty or broken scores → 'none' (fall back to words, never fake a match)", () => {
    expect(visualMatchTier([c("a", 0.3)], T)).toEqual({ tier: "none", ranked: [] })
    expect(visualMatchTier([], T).tier).toBe("none")
    expect(visualMatchTier([c("a", Number.NaN)], T).tier).toBe("none")
  })

  it("a single candidate can be exact only on its own score (no second to compare)", () => {
    expect(visualMatchTier([c("a", 0.9)], T).tier).toBe("exact")
    expect(visualMatchTier([c("a", 0.7)], T).tier).toBe("similar")
  })

  it("cosine and int8 quantisation", () => {
    const v = [0.6, 0.8]
    expect(cosine(v, v)).toBeCloseTo(1)
    expect(Number.isNaN(cosine([1], [1, 0]))).toBe(true)
    expect(Array.from(quantizeInt8([0.5, -1, 2], 127))).toEqual([64, -127, 127])
  })
})
