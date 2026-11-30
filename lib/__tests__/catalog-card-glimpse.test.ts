import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { beforeAll, describe, expect, it, vi } from "vitest"

import fr from "@/messages/fr.json"

import {
  CATALOG_CARD_GLIMPSE_MAX_PHOTOS,
  GLIMPSE_STEP_MS,
  catalogCardPhotoGlimpseEnabled,
  coerceCatalogCardGlimpsePhotos,
  isGlimpsePhotoUrl,
  pickCatalogCardGlimpsePhotos,
} from "@/lib/catalog-card-glimpse"
import { AUTO_PREVIEW_MAX_SECONDS } from "@/lib/catalog-card-video-coordinator"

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

const A = "https://cdn.example.com/a.jpg"
const B = "https://cdn.example.com/b.jpg"
const C = "https://cdn.example.com/c.jpg"
const D = "https://cdn.example.com/d.jpg"
const E = "https://cdn.example.com/e.jpg"

describe("glimpse photo URL rule", () => {
  it.each([
    [A, true],
    ["http://cdn.example.com/a.jpg", false],
    ["/api/listing-card-image/lst_1", false],
    ["data:image/png;base64,AAAA", false],
    ["blob:https://x/1", false],
    ["https://u:p@cdn.example.com/a.jpg", false],
    ["", false],
    [null, false],
    [`https://cdn.example.com/${"a".repeat(2100)}.jpg`, false],
  ])("%s → %s", (url, ok) => {
    expect(isGlimpsePhotoUrl(url)).toBe(ok)
  })
})

describe("pickCatalogCardGlimpsePhotos", () => {
  it("other photos in gallery order, cover excluded, deduplicated, at most 3", () => {
    expect(pickCatalogCardGlimpsePhotos([A, B, B, C, D, E], A)).toEqual([B, C, D])
    expect(CATALOG_CARD_GLIMPSE_MAX_PHOTOS).toBe(3)
  })

  it("cover matched despite spaces / a trailing ? (same photo is never replayed)", () => {
    expect(pickCatalogCardGlimpsePhotos([` ${A}?`, B], A)).toEqual([B])
  })

  it("a single-photo listing has nothing to glimpse", () => {
    expect(pickCatalogCardGlimpsePhotos([A], A)).toEqual([])
    expect(pickCatalogCardGlimpsePhotos([], A)).toEqual([])
    expect(pickCatalogCardGlimpsePhotos(null, A)).toEqual([])
  })

  it("skips non-https entries instead of stopping", () => {
    expect(pickCatalogCardGlimpsePhotos([A, "http://x/b.jpg", "data:,x", C], A)).toEqual([C])
  })
})

describe("switch CATALOG_CARD_PHOTO_GLIMPSE", () => {
  it("on by default; only exactly `off` turns it off", () => {
    expect(catalogCardPhotoGlimpseEnabled({})).toBe(true)
    expect(catalogCardPhotoGlimpseEnabled({ CATALOG_CARD_PHOTO_GLIMPSE: "on" })).toBe(true)
    expect(catalogCardPhotoGlimpseEnabled({ CATALOG_CARD_PHOTO_GLIMPSE: " OFF " })).toBe(false)
    expect(catalogCardPhotoGlimpseEnabled({ CATALOG_CARD_PHOTO_GLIMPSE: "0" })).toBe(true)
  })
})

describe("client guard", () => {
  it("keeps only https strings, max 3", () => {
    expect(coerceCatalogCardGlimpsePhotos([A, 3, "http://x/y.jpg", B, C, D])).toEqual([A, B, C])
    expect(coerceCatalogCardGlimpsePhotos("nope")).toEqual([])
    expect(coerceCatalogCardGlimpsePhotos(undefined)).toEqual([])
  })
})

describe("timing", () => {
  it("the 3 extra photos AND the way back to the cover fit inside the 5 s touch glimpse", () => {
    expect(GLIMPSE_STEP_MS * (CATALOG_CARD_GLIMPSE_MAX_PHOTOS + 1)).toBeLessThanOrEqual(AUTO_PREVIEW_MAX_SECONDS * 1000)
  })
})

// Heavy modules loaded once (cold import can exceed Vitest's 5 s default).
let ProductCard: typeof import("@/components/product/ProductCard").ProductCard
let listingQuery: typeof import("@/lib/marketplace-listings-query")
beforeAll(async () => {
  ;({ ProductCard } = await import("@/components/product/ProductCard"))
  listingQuery = await import("@/lib/marketplace-listings-query")
}, 60_000)

describe("ProductCard — server markup", () => {
  const product = { id: "lst_1", listingId: "lst_1", productId: "prd_1", title: "Lampe", price: 39, image: A }

  it("glimpse overlay present but idle: no extra <img> and no extra photo URL before intent, no chip", () => {
    const html = renderToStaticMarkup(
      createElement(ProductCard, { product: { ...product, previewPhotos: [B, C] }, mode: "affiliate" })
    )
    expect(html).toContain('data-card-glimpse-state="idle"')
    expect(html).not.toContain(B)
    expect(html).not.toContain(C)
    expect(html.match(/<img/g)?.length).toBe(1)
    expect(html).not.toContain("card-video-chip")
  })

  it("a card with BOTH media has ONE living preview (video first, real photos as the lighter / fallback medium)", () => {
    const html = renderToStaticMarkup(
      createElement(ProductCard, {
        product: {
          ...product,
          previewPhotos: [B],
          previewVideo: { url: "https://cdn.example.com/v.mp4", source: "supplier" },
        },
        mode: "affiliate",
      })
    )
    expect(html.match(/data-card-video-state=/g)?.length).toBe(1)
    expect(html.match(/data-card-glimpse-state=/g)?.length).toBe(1)
    expect(html).toContain('data-card-video-state="idle"')
    expect(html).toContain('data-card-glimpse-state="idle"')
    // One overlay root carries both states — never two competing previews.
    expect(html.match(/aria-hidden="true" class="pointer-events-none absolute inset-0 z-10"/g)?.length).toBe(1)
    expect(html).not.toContain("<video")
    expect(html).not.toContain(B)
  })

  it("no photos → card unchanged", () => {
    const html = renderToStaticMarkup(createElement(ProductCard, { product, mode: "affiliate" }))
    expect(html).not.toContain("glimpse")
  })
})

describe("serializeMarketplaceListing → previewPhotos", () => {
  const row = (over: { customImages?: string[]; product?: Record<string, unknown> }) =>
    ({
      id: "lst_1",
      sellingPriceCents: 3900,
      conversions: 0,
      isFeatured: false,
      buyerRewardKind: null,
      buyerRewardPercent: 0,
      showWarranty: false,
      customImages: over.customImages ?? [],
      customTitle: null,
      customSlug: null,
      product: {
        id: "prd_1",
        name: "Lampe",
        images: [A, B, C],
        compareAt: null,
        stock: 5,
        categoryId: null,
        hasVariants: false,
        offerMode: "STANDARD",
        minOrderQuantity: 1,
        averageRating: 0,
        reviewCount: 0,
        productVariants: [],
        videoAdUrl: null,
        videoAdStatus: "none",
        ...over.product,
      },
      affiliate: { name: "Shop", store: { name: "Shop", slug: "shop" } },
    }) as never

  it("product gallery minus the cover", () => {
    expect(listingQuery.serializeMarketplaceListing(row({}), { lite: true, photoGlimpse: true }).previewPhotos).toEqual([
      B,
      C,
    ])
  })

  it("a reseller's own images replace the product's (never mixed)", () => {
    expect(
      listingQuery.serializeMarketplaceListing(row({ customImages: [D, E] }), { lite: true, photoGlimpse: true })
        .previewPhotos
    ).toEqual([E])
  })

  it("off switch → none; a card with a video ALSO carries its photos (lighter medium / fallback)", () => {
    expect(listingQuery.serializeMarketplaceListing(row({}), { lite: true, photoGlimpse: false }).previewPhotos).toEqual(
      []
    )
    const withVideo = row({ product: { productVariants: [{ videoUrl: "https://cdn.example.com/v.mp4" }] } })
    const s = listingQuery.serializeMarketplaceListing(withVideo, { lite: true, photoGlimpse: true, videoMode: "supplier" })
    expect(s.previewVideo?.source).toBe("supplier")
    expect(s.previewPhotos).toEqual([B, C])
  })
})
