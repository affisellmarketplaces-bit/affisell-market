import fs from "node:fs"
import path from "node:path"

import { describe, expect, it } from "vitest"

import {
  allowsDwellPrefetch,
  INTENT_DWELL_BUDGET,
  INTENT_DWELL_MS,
  intentPrefetchProp,
  pickDwellTarget,
} from "@/lib/intent-prefetch"

describe("intent prefetch — product pages in full only on intent", () => {
  it("viewport = Next 'auto' (null: shell down to loading.tsx), intent = full (true)", () => {
    expect(intentPrefetchProp(false)).toBeNull()
    expect(intentPrefetchProp(true)).toBe(true)
  })

  it("dwell is a guess: skipped with Data Saver or a 2G/3G link, allowed otherwise", () => {
    expect(allowsDwellPrefetch(null)).toBe(true)
    expect(allowsDwellPrefetch({ effectiveType: "4g" })).toBe(true)
    expect(allowsDwellPrefetch({ saveData: true, effectiveType: "4g" })).toBe(false)
    for (const t of ["slow-2g", "2g", "3g"]) expect(allowsDwellPrefetch({ effectiveType: t })).toBe(false)
    expect(INTENT_DWELL_MS).toBeGreaterThanOrEqual(1000)
    expect(INTENT_DWELL_BUDGET).toBeLessThanOrEqual(8)
  })

  it("picks the card in the middle of a still screen", () => {
    const vh = 800
    const cards = [
      { key: "a", top: -100, bottom: 150 }, // mostly off screen
      { key: "b", top: 300, bottom: 550 }, // centred
      { key: "c", top: 600, bottom: 850 },
    ]
    expect(pickDwellTarget(cards, vh)).toBe("b")
  })

  it("nothing when no card is both mostly visible and central", () => {
    expect(pickDwellTarget([{ key: "a", top: 0, bottom: 180 }], 800)).toBeNull()
    expect(pickDwellTarget([{ key: "a", top: 650, bottom: 1100 }], 800)).toBeNull()
    expect(pickDwellTarget([], 800)).toBeNull()
    expect(pickDwellTarget([{ key: "a", top: 300, bottom: 500 }], 0)).toBeNull()
  })

  it("two cards side by side (2-column grid) at the same height → the first in document order", () => {
    const row = [
      { key: "left", top: 300, bottom: 520 },
      { key: "right", top: 300, bottom: 520 },
    ]
    expect(pickDwellTarget(row, 800)).toBe("left")
  })
})

describe("inventory: product-card links no longer prefetch full pages from the viewport", () => {
  const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), "utf8")

  it("ProductCard, the home grid card and the glass shell go through the intent hook", () => {
    expect(read("components/product/ProductCard.tsx")).toMatch(/useIntentPrefetch\(mode === "customer"\)/)
    expect(read("components/product/ProductCard.tsx")).toMatch(/prefetch=\{intent\.prefetch\}/)
    expect(read("components/catalog-card.tsx")).toMatch(/prefetch=\{intent\.prefetch\}/)
    const glass = read("components/home/glass/glass-catalog-shell.tsx")
    expect(glass).toMatch(/<IntentFastLink href=\{p\.href\}/)
    expect(glass).not.toMatch(/<FastLink href=\{p\.href\} prefetch/)
  })

  it("FastLink keeps an explicit null (auto) instead of turning it into a full prefetch", () => {
    const src = read("components/navigation/fast-link.tsx")
    expect(src).toMatch(/prefetch: prefetch === undefined \? true : prefetch/)
    expect(src).not.toMatch(/prefetch \?\? true/)
  })
})
