import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { beforeAll, describe, expect, it, vi } from "vitest"

import de from "@/messages/de.json"
import en from "@/messages/en.json"
import es from "@/messages/es.json"
import fr from "@/messages/fr.json"
import it_ from "@/messages/it.json"
import nl from "@/messages/nl.json"
import pl from "@/messages/pl.json"
import zh from "@/messages/zh.json"

import {
  catalogCardVideoModeFromEnv,
  coerceCatalogCardVideo,
  isPlayableCardVideoUrl,
  parseCatalogCardVideoMode,
  resolveCatalogCardVideo,
} from "@/lib/catalog-card-video"
import {
  AUTO_PREVIEW_MAX_SECONDS,
  AUTO_PREVIEW_START_TIMEOUT_MS,
  allowsCardVideoPreview,
  createPreviewStore,
  pickDwellCandidate,
  prefersVideoMedium,
} from "@/lib/catalog-card-video-coordinator"

vi.mock("next-intl", () => ({
  useLocale: () => "fr",
  useTranslations: (namespace: string) => (key: string) => {
    const value = [...namespace.split("."), ...key.split(".")].reduce<unknown>(
      (node, part) => (node as Record<string, unknown> | undefined)?.[part],
      fr as unknown
    )
    if (typeof value !== "string") throw new Error(`missing message ${namespace}.${key}`)
    return value
  },
}))
vi.mock("@/components/navigation/fast-link", () => ({ FastLink: () => null }))
vi.mock("@/components/wishlist-heart", () => ({ WishlistHeart: () => null }))

const BLOB = "https://abc123.public.blob.vercel-storage.com/videos/veo-op-1"
const MP4 = "https://cdn.example.com/media/clip.mp4"

describe("card video URL rule (fail closed)", () => {
  it.each([
    [MP4, true],
    ["https://cdn.example.com/a/b.WEBM", true],
    ["https://cdn.example.com/a/b.m4v?sig=1", true],
    [BLOB, true],
    ["http://cdn.example.com/clip.mp4", false],
    ["https://user:pw@cdn.example.com/clip.mp4", false],
    ["https://www.youtube.com/watch?v=abc", false],
    ["https://www.tiktok.com/@shop/video/123", false],
    ["https://cdn.example.com/clip.mp4.html", false],
    ["javascript:alert(1)//.mp4", false],
    ["data:video/mp4;base64,AAAA", false],
    ["not a url", false],
    ["", false],
    [null, false],
    [42, false],
    [`https://cdn.example.com/${"a".repeat(2100)}.mp4`, false],
  ])("%s → %s", (url, ok) => {
    expect(isPlayableCardVideoUrl(url)).toBe(ok)
  })
})

describe("rollout switch CATALOG_CARD_VIDEO_MODE", () => {
  it("defaults to supplier and never turns AI clips on by a typo", () => {
    expect(parseCatalogCardVideoMode(undefined)).toBe("supplier")
    expect(parseCatalogCardVideoMode("")).toBe("supplier")
    expect(parseCatalogCardVideoMode("al")).toBe("supplier")
    expect(parseCatalogCardVideoMode("yes")).toBe("supplier")
    expect(parseCatalogCardVideoMode(" ALL ")).toBe("all")
    expect(parseCatalogCardVideoMode("Off")).toBe("off")
    expect(catalogCardVideoModeFromEnv({})).toBe("supplier")
    expect(catalogCardVideoModeFromEnv({ CATALOG_CARD_VIDEO_MODE: "all" })).toBe("all")
  })
})

describe("resolveCatalogCardVideo", () => {
  const ai = { videoAdUrl: BLOB, videoAdStatus: "ready" }

  it("off → nothing, whatever the data", () => {
    expect(resolveCatalogCardVideo({ variantVideoUrls: [MP4], ...ai }, "off")).toBeNull()
  })

  it("supplier video first, skipping unplayable SKU links", () => {
    expect(
      resolveCatalogCardVideo({ variantVideoUrls: [null, "https://youtu.be/x", MP4], ...ai }, "all")
    ).toEqual({ url: MP4, source: "supplier" })
  })

  it("supplier mode never shows the AI ad", () => {
    expect(resolveCatalogCardVideo({ variantVideoUrls: [], ...ai }, "supplier")).toBeNull()
  })

  it("all mode falls back to the AI ad, labelled as such", () => {
    expect(resolveCatalogCardVideo({ variantVideoUrls: [], ...ai }, "all")).toEqual({
      url: BLOB,
      source: "ai_generated",
    })
  })

  it("an AI ad that is not ready (generating / failed / none / missing status) is never shown", () => {
    for (const videoAdStatus of ["generating", "failed", "none", null, undefined]) {
      expect(resolveCatalogCardVideo({ videoAdUrl: BLOB, videoAdStatus }, "all")).toBeNull()
    }
  })

  it("trims stored URLs", () => {
    expect(resolveCatalogCardVideo({ variantVideoUrls: [`  ${MP4}  `] }, "supplier")?.url).toBe(MP4)
  })
})

describe("coerceCatalogCardVideo (client re-check)", () => {
  it("accepts only a well-formed object with a known source and a playable URL", () => {
    expect(coerceCatalogCardVideo({ url: MP4, source: "supplier" })).toEqual({ url: MP4, source: "supplier" })
    expect(coerceCatalogCardVideo({ url: MP4, source: "ugc" })).toBeNull()
    expect(coerceCatalogCardVideo({ url: "https://youtu.be/x", source: "supplier" })).toBeNull()
    expect(coerceCatalogCardVideo(MP4)).toBeNull()
    expect(coerceCatalogCardVideo(null)).toBeNull()
  })
})

describe("one preview at a time — touch dwell pick", () => {
  const vh = 800
  it("picks the most centred card that is ≥ 70 % visible", () => {
    expect(
      pickDwellCandidate(
        [
          { id: "a", top: -100, bottom: 200, ratio: 0.66 },
          { id: "b", top: 250, bottom: 550, ratio: 1 },
          { id: "c", top: 560, bottom: 860, ratio: 0.8 },
        ],
        vh
      )
    ).toBe("b")
  })

  it("nothing when no card sits in the middle band (between rows) or is visible enough", () => {
    expect(pickDwellCandidate([{ id: "a", top: 0, bottom: 150, ratio: 1 }], vh)).toBeNull()
    expect(pickDwellCandidate([{ id: "a", top: 250, bottom: 550, ratio: 0.5 }], vh)).toBeNull()
    expect(pickDwellCandidate([], vh)).toBeNull()
    expect(pickDwellCandidate([{ id: "a", top: 250, bottom: 550, ratio: 1 }], 0)).toBeNull()
  })

  it("two cards side by side (same row) → deterministic: higher ratio, then id", () => {
    const row = [
      { id: "right", top: 250, bottom: 550, ratio: 1 },
      { id: "left", top: 250, bottom: 550, ratio: 1 },
    ]
    expect(pickDwellCandidate(row, vh)).toBe("left")
    expect(pickDwellCandidate([...row, { id: "mid", top: 250, bottom: 550, ratio: 0.9 }], vh)).toBe("left")
  })
})

describe("one preview at a time — tie between two cards of the same row", () => {
  const vh = 800
  it("the richer preview wins (video over photos), whatever the column", () => {
    expect(
      pickDwellCandidate(
        [
          { id: "a-left-photos", top: 250, bottom: 550, ratio: 1, priority: 1 },
          { id: "b-right-video", top: 250, bottom: 550, ratio: 1, priority: 2 },
        ],
        vh
      )
    ).toBe("b-right-video")
  })
  it("a closer card still beats a richer one in another row", () => {
    expect(
      pickDwellCandidate(
        [
          { id: "centre-photos", top: 260, bottom: 540, ratio: 1, priority: 1 },
          { id: "lower-video", top: 420, bottom: 720, ratio: 0.9, priority: 2 },
        ],
        vh
      )
    ).toBe("centre-photos")
  })
})

describe("medium choice", () => {
  it("video only on a link that can carry it (4g or unknown), never with Save-Data", () => {
    expect(prefersVideoMedium({})).toBe(true)
    expect(prefersVideoMedium({ effectiveType: null })).toBe(true)
    expect(prefersVideoMedium({ effectiveType: "4g" })).toBe(true)
    expect(prefersVideoMedium({ effectiveType: "3g" })).toBe(false)
    expect(prefersVideoMedium({ effectiveType: "2g" })).toBe(false)
    expect(prefersVideoMedium({ effectiveType: "4g", saveData: true })).toBe(false)
  })
})

describe("motion & data preferences", () => {
  it("off for reduced motion, reduced data, Save-Data and 2G; on otherwise", () => {
    expect(allowsCardVideoPreview({})).toBe(true)
    expect(allowsCardVideoPreview({ effectiveType: "4g" })).toBe(true)
    expect(allowsCardVideoPreview({ prefersReducedMotion: true })).toBe(false)
    expect(allowsCardVideoPreview({ prefersReducedData: true })).toBe(false)
    expect(allowsCardVideoPreview({ saveData: true })).toBe(false)
    expect(allowsCardVideoPreview({ effectiveType: "2g" })).toBe(false)
    expect(allowsCardVideoPreview({ effectiveType: "slow-2g" })).toBe(false)
  })

  it("an auto-started glimpse stays within WCAG 2.2.2 (≤ 5 s)", () => {
    expect(AUTO_PREVIEW_MAX_SECONDS).toBeLessThanOrEqual(5)
  })

  it("an auto-started preview that shows nothing is abandoned quickly (bounded data on slow links)", () => {
    expect(AUTO_PREVIEW_START_TIMEOUT_MS).toBeGreaterThan(0)
    expect(AUTO_PREVIEW_START_TIMEOUT_MS).toBeLessThanOrEqual(3000)
  })
})

describe("preview store", () => {
  it("one active id; a card leaving never cancels its successor", () => {
    const s = createPreviewStore()
    const seen: Array<string | null> = []
    const off = s.subscribe((a) => seen.push(a))
    expect(s.setActive("a")).toBe(true)
    expect(s.setActive("a")).toBe(false)
    s.setActive("b")
    s.release("a")
    expect(s.getActive()).toBe("b")
    s.release("b")
    expect(s.getActive()).toBeNull()
    off()
    s.setActive("c")
    expect(seen).toEqual(["a", "b", null])
  })
})

describe("i18n — the 4 chip strings exist in the 8 locales", () => {
  const all = { de, en, es, fr, it: it_, nl, pl, zh }
  it.each(Object.entries(all))("%s", (_loc, messages) => {
    const card = (messages as unknown as { boutique: { productCard: Record<string, string> } }).boutique.productCard
    for (const key of ["video", "videoTitle", "videoAi", "videoAiTitle"]) {
      expect(typeof card[key]).toBe("string")
      expect(card[key].trim().length).toBeGreaterThan(0)
    }
    // The AI disclosure must actually say "AI"/"IA"/"KI" (or 人工智能 / AI in Chinese).
    expect(card.videoAi).toMatch(/AI|IA|KI/)
  })
})

// Cold-importing the card and the listing query (hundreds of modules) can exceed Vitest's 5 s default on a busy runner:
// load them ONCE, with an explicit budget, instead of inside each test.
let ProductCard: typeof import("@/components/product/ProductCard").ProductCard
let listingQuery: typeof import("@/lib/marketplace-listings-query")
beforeAll(async () => {
  ;({ ProductCard } = await import("@/components/product/ProductCard"))
  listingQuery = await import("@/lib/marketplace-listings-query")
}, 60_000)

describe("ProductCard — server markup", () => {

  const product = {
    id: "lst_1",
    listingId: "lst_1",
    productId: "prd_1",
    title: "Lampe de bureau",
    price: 39,
    image: "https://cdn.example.com/p.jpg",
  }

  it("a card with a video: chip in the info area, and NO <video> in the HTML (zero bytes before intent)", async () => {
    const html = renderToStaticMarkup(
      createElement(ProductCard, {
        product: { ...product, previewVideo: { url: BLOB, source: "ai_generated" } },
        mode: "affiliate",
      })
    )
    expect(html).toContain('data-testid="card-video-chip"')
    expect(html).toContain('data-source="ai_generated"')
    expect(html).toContain(fr.boutique.productCard.videoAi)
    // Disclosure: visible label (read inside the link) + explanation in the tooltip — no long hidden text that would
    // bloat the card link's accessible name.
    expect(html).toContain(`title="${fr.boutique.productCard.videoAiTitle}"`)
    expect(html).not.toContain("sr-only")
    expect(html).toContain('data-card-video-state="idle"')
    expect(html).not.toContain("<video")
    expect(html).not.toContain(BLOB)
  })

  it("a card without a (valid) video renders exactly as before: no chip, no overlay", async () => {
    for (const previewVideo of [undefined, null, { url: "https://youtu.be/x", source: "supplier" }]) {
      const html = renderToStaticMarkup(
        createElement(ProductCard, { product: { ...product, previewVideo }, mode: "affiliate" })
      )
      expect(html).not.toContain("card-video")
      expect(html).toContain("Lampe de bureau")
    }
  })
})

describe("serializeMarketplaceListing → previewVideo", () => {
  const row = (product: Record<string, unknown>) =>
    ({
      id: "lst_1",
      sellingPriceCents: 3900,
      conversions: 0,
      isFeatured: false,
      buyerRewardKind: null,
      buyerRewardPercent: 0,
      showWarranty: false,
      customImages: [],
      customTitle: null,
      customSlug: null,
      product: {
        id: "prd_1",
        name: "Lampe",
        images: ["https://cdn.example.com/p.jpg"],
        compareAt: null,
        stock: 5,
        categoryId: null,
        hasVariants: true,
        variants: [{ videoUrl: MP4 }], // legacy JSON column: never a video source
        offerMode: "STANDARD",
        minOrderQuantity: 1,
        averageRating: 0,
        reviewCount: 0,
        ...product,
      },
      affiliate: { name: "Shop", store: { name: "Shop", slug: "shop" } },
    }) as never

  it("lite row (home / catalog API): supplier SKU video, AI ad only in `all`", async () => {
    const { serializeMarketplaceListing } = listingQuery
    const withSku = row({ productVariants: [{ videoUrl: MP4 }], videoAdUrl: BLOB, videoAdStatus: "ready" })
    expect(serializeMarketplaceListing(withSku, { lite: true, videoMode: "supplier" }).previewVideo).toEqual({
      url: MP4,
      source: "supplier",
    })
    const aiOnly = row({ productVariants: [], videoAdUrl: BLOB, videoAdStatus: "ready" })
    expect(serializeMarketplaceListing(aiOnly, { lite: true, videoMode: "supplier" }).previewVideo).toBeNull()
    expect(serializeMarketplaceListing(aiOnly, { lite: true, videoMode: "all" }).previewVideo).toEqual({
      url: BLOB,
      source: "ai_generated",
    })
    expect(serializeMarketplaceListing(withSku, { lite: true, videoMode: "off" }).previewVideo).toBeNull()
  })

  it("a row selected without the video columns (older callers) simply has no preview", async () => {
    const { serializeMarketplaceListing } = listingQuery
    expect(serializeMarketplaceListing(row({}), { lite: true, videoMode: "all" }).previewVideo).toBeNull()
  })

  it("the catalog select asks for the URL fields only — and at most 3 SKU rows that HAVE a video", async () => {
    const { listingMarketplaceSelectLite } = listingQuery
    const p = listingMarketplaceSelectLite.product.select
    expect(p.videoAdUrl).toBe(true)
    expect(p.videoAdStatus).toBe(true)
    expect(p.productVariants).toEqual({
      where: { videoUrl: { not: null } },
      select: { videoUrl: true },
      orderBy: { createdAt: "asc" },
      take: 3,
    })
  })
})
