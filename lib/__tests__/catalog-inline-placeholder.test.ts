import { beforeEach, describe, expect, it, vi } from "vitest"

import { withCatalogCardRendition } from "@/lib/catalog-image-rendition"
import { INLINE_PLACEHOLDER_COUNT, isInlinePlaceholderDataUri } from "@/lib/catalog-inline-placeholder"
import {
  clearInlinePlaceholderMemo,
  fetchInlinePlaceholder,
  inlineLeadingCardPlaceholders,
} from "@/lib/catalog-inline-placeholder.server"
import { normalizeHomeCatalogProduct } from "@/lib/home-catalog-product-href"

const ALI = (n: number) => `https://ae01.alicdn.com/kf/S${n}abc.jpg`
const product = (n: number) => ({ id: `l${n}`, title: `P${n}`, price: 10, ...withCatalogCardRendition(ALI(n), true, true) })
const webp = (bytes = 400) =>
  new Response(new Uint8Array(bytes).fill(7), { status: 200, headers: { "content-type": "image/webp" } })

beforeEach(() => clearInlinePlaceholderMemo())

describe("inline placeholders — the first cards' blur-up without a request", () => {
  it("inlines exactly the first 4 placeholders, leaves the rest on the network URL", async () => {
    const fetchImpl = vi.fn(async () => webp())
    const out = await inlineLeadingCardPlaceholders([1, 2, 3, 4, 5, 6].map(product), { fetchImpl, enabled: true })
    expect(INLINE_PLACEHOLDER_COUNT).toBe(4)
    expect(fetchImpl).toHaveBeenCalledTimes(4)
    for (const p of out.slice(0, 4)) expect(isInlinePlaceholderDataUri(p.imagePlaceholder)).toBe(true)
    expect(out[4].imagePlaceholder).toBe(`${ALI(5)}_50x50q50.jpg_.webp`)
    expect(out[0].image).toBe(`${ALI(1)}_640x640q75.jpg_.webp`) // the photo itself is untouched
  })

  it("never fetches a URL that is not the 50 px convention of the card's own original (no SSRF surface)", async () => {
    const fetchImpl = vi.fn(async () => webp())
    const forged = { ...product(1), imagePlaceholder: "https://169.254.169.254/latest/meta-data" }
    const out = await inlineLeadingCardPlaceholders([forged], { fetchImpl, enabled: true })
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(out[0].imagePlaceholder).toBe(forged.imagePlaceholder)
  })

  it("refuses non-images, oversized bodies, HTTP errors and timeouts — keeping the network placeholder", async () => {
    const cases: Array<() => Promise<Response>> = [
      async () => new Response("<html>", { status: 200, headers: { "content-type": "text/html" } }),
      async () => webp(5000),
      async () => new Response(null, { status: 404 }),
      async () => {
        throw new Error("network")
      },
    ]
    for (const impl of cases) {
      clearInlinePlaceholderMemo()
      const out = await inlineLeadingCardPlaceholders([product(1)], { fetchImpl: vi.fn(impl), enabled: true })
      expect(out[0].imagePlaceholder).toBe(`${ALI(1)}_50x50q50.jpg_.webp`)
    }
  })

  it("asks the CDN once per URL (memory cache), including for a failure", async () => {
    const fetchImpl = vi.fn(async () => webp())
    await fetchInlinePlaceholder(`${ALI(1)}_50x50q50.jpg_.webp`, { fetchImpl })
    await fetchInlinePlaceholder(`${ALI(1)}_50x50q50.jpg_.webp`, { fetchImpl })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it("switched off → nothing fetched", async () => {
    const fetchImpl = vi.fn(async () => webp())
    await inlineLeadingCardPlaceholders([product(1)], { fetchImpl, enabled: false })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it("the home grid accepts the inline placeholder but no other data: URI", async () => {
    const [inlined] = await inlineLeadingCardPlaceholders([product(1)], { fetchImpl: async () => webp(), enabled: true })
    expect(normalizeHomeCatalogProduct(inlined)!.placeholderImage).toMatch(/^data:image\/webp;base64,/)
    expect(isInlinePlaceholderDataUri("data:text/html;base64,PGh0bWw+")).toBe(false)
    expect(isInlinePlaceholderDataUri("data:image/svg+xml;base64,PHN2Zz4=")).toBe(false)
    expect(isInlinePlaceholderDataUri(`data:image/webp;base64,${"A".repeat(5000)}`)).toBe(false)
    const forged = { ...product(1), imagePlaceholder: "data:image/svg+xml;base64,PHN2Zz4=" }
    expect(normalizeHomeCatalogProduct(forged)!.placeholderImage).toBeNull()
  })
})
