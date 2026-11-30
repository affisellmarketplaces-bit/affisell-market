import { describe, expect, it } from "vitest"

import { META_DESCRIPTION_MAX, pickMetaDescription, toMetaDescription } from "@/lib/seo-meta-description"

describe("toMetaDescription", () => {
  it("keeps a short text as is, whitespace collapsed", () => {
    expect(toMetaDescription("  Hand-made  soaps.\n\nShipped from Lyon.  ")).toBe("Hand-made soaps. Shipped from Lyon.")
  })

  it("returns an empty string for nothing", () => {
    expect(toMetaDescription(undefined)).toBe("")
    expect(toMetaDescription(null)).toBe("")
    expect(toMetaDescription(" \n\t ")).toBe("")
  })

  it("cuts a long text on a word boundary, within the budget, and marks the cut", () => {
    const text = "Lorem ipsum dolor sit amet ".repeat(20)
    const out = toMetaDescription(text)
    expect(Array.from(out).length).toBeLessThanOrEqual(META_DESCRIPTION_MAX)
    expect(out.endsWith("…")).toBe(true)
    // every word kept is whole
    for (const w of out.slice(0, -1).split(" ")) expect(["Lorem", "ipsum", "dolor", "sit", "amet"]).toContain(w)
  })

  it("does not end on punctuation before the ellipsis", () => {
    const text = `${"word ".repeat(30)}end, ${"more ".repeat(30)}`
    expect(toMetaDescription(text, 160)).not.toMatch(/[,;:.]…$/)
  })

  it("never splits an emoji (surrogate pair)", () => {
    const text = "😀".repeat(200)
    const out = toMetaDescription(text)
    expect(out).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/) // no lone high surrogate
    expect(Array.from(out).length).toBe(META_DESCRIPTION_MAX)
  })

  it("cuts CJK text (no spaces) on a code point", () => {
    const out = toMetaDescription("常见问题".repeat(100))
    expect(Array.from(out).length).toBe(META_DESCRIPTION_MAX)
    expect(out.endsWith("…")).toBe(true)
  })

  it("hard-cuts when the only space is too early (no 3-word snippet)", () => {
    const out = toMetaDescription(`Hi ${"x".repeat(300)}`)
    expect(Array.from(out).length).toBe(META_DESCRIPTION_MAX)
  })
})

describe("pickMetaDescription", () => {
  it("falls back when the merchant cleared the field (the old `?? fallback` did not)", () => {
    expect(pickMetaDescription("", "Default")).toBe("Default")
    expect(pickMetaDescription("   ", "Default")).toBe("Default")
    expect(pickMetaDescription(null, "Default")).toBe("Default")
  })

  it("prefers the first non-empty candidate", () => {
    expect(pickMetaDescription("Merchant text", "Default")).toBe("Merchant text")
  })

  it("returns undefined when nothing is usable (Next then omits the tag)", () => {
    expect(pickMetaDescription("", undefined, " ")).toBeUndefined()
  })
})
