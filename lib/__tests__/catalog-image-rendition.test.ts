import { describe, expect, it } from "vitest"

import {
  CATALOG_CARD_IMAGE_PX,
  catalogCardImageRendition,
  catalogCardPlaceholderUrl,
  catalogImagePlaceholdersEnabled,
  catalogImageRenditionsEnabled,
  withCatalogCardRendition,
} from "@/lib/catalog-image-rendition"
import { normalizeHomeCatalogProduct } from "@/lib/home-catalog-product-href"
import { pickHomeLcpImageUrls } from "@/lib/home-lcp-images"

const ALI = "https://ae01.alicdn.com/kf/S2a6e9a5c2fd04c3a8b1a6e3c8f0b0e1aX.jpg"
const ALI_MEDIA = "https://ae-pic-a1.aliexpress-media.com/kf/Sabc123.png"

describe("catalogCardImageRendition — source-CDN conventions", () => {
  it("AliExpress / Alibaba CDN: 640 px, q75, WebP suffix", () => {
    expect(catalogCardImageRendition(ALI)).toEqual({ url: `${ALI}_640x640q75.jpg_.webp`, kind: "alicdn" })
    expect(catalogCardImageRendition(ALI_MEDIA).url).toBe(`${ALI_MEDIA}_640x640q75.jpg_.webp`)
  })

  it("is idempotent and never re-sizes an already sized AliExpress URL", () => {
    const once = catalogCardImageRendition(ALI).url
    expect(catalogCardImageRendition(once)).toEqual({ url: once, kind: null })
    const sized = `${ALI}_350x350.jpg`
    expect(catalogCardImageRendition(sized)).toEqual({ url: sized, kind: null })
  })

  it("AliExpress URL with a query string or an unknown extension is left alone (suffix would be wrong)", () => {
    expect(catalogCardImageRendition(`${ALI}?x=1`).kind).toBeNull()
    expect(catalogCardImageRendition("https://ae01.alicdn.com/kf/abc.gif").kind).toBeNull()
  })

  it("Shopify CDN: width parameter, existing parameters kept, existing size respected", () => {
    const r = catalogCardImageRendition("https://cdn.shopify.com/s/files/1/0001/products/a.jpg?v=17")
    expect(r.kind).toBe("shopify")
    expect(new URL(r.url).searchParams.get("width")).toBe("640")
    expect(new URL(r.url).searchParams.get("v")).toBe("17")
    expect(catalogCardImageRendition("https://cdn.shopify.com/a.jpg?width=300").kind).toBeNull()
    expect(catalogCardImageRendition("https://shop.myshopify.com/cdn/shop/files/a.jpg").kind).toBe("shopify")
    expect(catalogCardImageRendition("https://shop.myshopify.com/collections/a.jpg").kind).toBeNull()
  })

  it("Amazon: size modifier replaced (or added), idempotent", () => {
    const r = catalogCardImageRendition("https://m.media-amazon.com/images/I/61K5ZbRCWL._AC_SL1500_.jpg")
    expect(r).toEqual({ url: "https://m.media-amazon.com/images/I/61K5ZbRCWL._AC_SL640_.jpg", kind: "amazon" })
    expect(catalogCardImageRendition(r.url).kind).toBeNull()
    expect(catalogCardImageRendition("https://m.media-amazon.com/images/I/61K5ZbRCWL.jpg").url).toBe(
      "https://m.media-amazon.com/images/I/61K5ZbRCWL._AC_SL640_.jpg"
    )
  })

  it("Unsplash: w / q / auto=format", () => {
    const r = catalogCardImageRendition("https://images.unsplash.com/photo-1?ixid=abc")
    expect(r.kind).toBe("unsplash")
    const q = new URL(r.url).searchParams
    expect([q.get("w"), q.get("q"), q.get("auto"), q.get("ixid")]).toEqual(["640", "75", "format", "abc"])
  })

  it("every other source is unchanged: uploads, proxies, http, data, garbage", () => {
    for (const u of [
      "https://abc.public.blob.vercel-storage.com/p/1.jpg",
      "https://x.supabase.co/storage/v1/object/public/a.jpg",
      "/api/listing-card-image/lst_1",
      "/placeholder.png",
      "http://ae01.alicdn.com/kf/a.jpg",
      "https://user:pw@ae01.alicdn.com/kf/a.jpg",
      "data:image/png;base64,AAAA",
      "",
      "not a url",
    ]) {
      expect(catalogCardImageRendition(u)).toEqual({ url: u.trim(), kind: null })
    }
  })

  it("640 px covers phone (≈170 CSS px × 3) and desktop (≈280 CSS px × 2) cards", () => {
    expect(CATALOG_CARD_IMAGE_PX).toBeGreaterThanOrEqual(170 * 3)
    expect(CATALOG_CARD_IMAGE_PX).toBeGreaterThanOrEqual(280 * 2)
  })
})

describe("switch + serialized pair", () => {
  it("on by default, only exactly `off` disables", () => {
    expect(catalogImageRenditionsEnabled({})).toBe(true)
    expect(catalogImageRenditionsEnabled({ CATALOG_IMAGE_RENDITIONS: " OFF " })).toBe(false)
    expect(catalogImageRenditionsEnabled({ CATALOG_IMAGE_RENDITIONS: "0" })).toBe(true)
  })

  it("keeps the original only when a rendition replaced it", () => {
    expect(withCatalogCardRendition(ALI, true, false)).toEqual({
      image: `${ALI}_640x640q75.jpg_.webp`,
      imageOriginal: ALI,
      imagePlaceholder: null,
    })
    expect(withCatalogCardRendition(ALI, false)).toEqual({ image: ALI, imageOriginal: null, imagePlaceholder: null })
    expect(withCatalogCardRendition("/api/listing-card-image/x", true)).toEqual({
      image: "/api/listing-card-image/x",
      imageOriginal: null,
      imagePlaceholder: null,
    })
  })
})

describe("one URL everywhere: serialized card = home grid = LCP preload (no double download)", () => {
  const serialized = { id: "lst_1", listingId: "lst_1", title: "Lampe", price: 39, ...withCatalogCardRendition(ALI, true) }

  it("the home grid reuses the serialized rendition and falls back to the original photo", () => {
    const n = normalizeHomeCatalogProduct(serialized)!
    expect(n.image).toBe(`${ALI}_640x640q75.jpg_.webp`)
    expect(n.fallbackImage).toBe(ALI)
  })

  it("the LCP preload picks exactly the URL the <img> will request", () => {
    expect(pickHomeLcpImageUrls([serialized], 1)).toEqual([normalizeHomeCatalogProduct(serialized)!.image])
  })

  it("rows without a serialized image still resolve as before", () => {
    const n = normalizeHomeCatalogProduct({ id: "lst_2", title: "Mug", price: 9, images: [ALI] })!
    expect(n.image).toBe(ALI)
  })
})

describe("blur-up placeholder = the same photo at 50 px from the same CDN (never generated)", () => {
  it("is derived from the ORIGINAL photo with each CDN's own convention", () => {
    expect(catalogCardPlaceholderUrl(ALI)).toBe(`${ALI}_50x50q50.jpg_.webp`)
    expect(catalogCardPlaceholderUrl("https://cdn.shopify.com/s/files/1/p.jpg")).toBe(
      "https://cdn.shopify.com/s/files/1/p.jpg?width=50"
    )
    expect(catalogCardPlaceholderUrl("https://m.media-amazon.com/images/I/71abc.jpg")).toBe(
      "https://m.media-amazon.com/images/I/71abc._AC_SL50_.jpg"
    )
    expect(catalogCardPlaceholderUrl("https://images.unsplash.com/photo-1?ixid=x")).toBe(
      "https://images.unsplash.com/photo-1?ixid=x&w=50&q=50&auto=format"
    )
  })

  it("no resize convention → NO placeholder (no dominant colour, no stock image)", () => {
    expect(catalogCardPlaceholderUrl("https://abc.public.blob.vercel-storage.com/p.webp")).toBeNull()
    expect(catalogCardPlaceholderUrl("/api/listing-card-image/x")).toBeNull()
    expect(catalogCardPlaceholderUrl("")).toBeNull()
    expect(catalogCardPlaceholderUrl("http://ae01.alicdn.com/kf/a.jpg")).toBeNull()
  })

  it("serialized with the rendition, switchable off, and absent when renditions are off", () => {
    expect(withCatalogCardRendition(ALI, true, true).imagePlaceholder).toBe(`${ALI}_50x50q50.jpg_.webp`)
    expect(withCatalogCardRendition(ALI, true, false).imagePlaceholder).toBeNull()
    expect(withCatalogCardRendition(ALI, false, true).imagePlaceholder).toBeNull()
    expect(catalogImagePlaceholdersEnabled({})).toBe(true)
    expect(catalogImagePlaceholdersEnabled({ CATALOG_IMAGE_PLACEHOLDERS: "OFF" })).toBe(false)
  })

  it("the card-size rendition is unchanged by the quality parameter (640 px, q75)", () => {
    expect(catalogCardImageRendition(ALI).url).toBe(`${ALI}_640x640q75.jpg_.webp`)
  })

  it("the home grid carries the placeholder only next to a serialized rendition", () => {
    const n = normalizeHomeCatalogProduct({ id: "l", title: "x", price: 1, ...withCatalogCardRendition(ALI, true, true) })!
    expect(n.placeholderImage).toBe(`${ALI}_50x50q50.jpg_.webp`)
    const raw = normalizeHomeCatalogProduct({ id: "l", title: "x", price: 1, imagePlaceholder: `${ALI}_50x50q50.jpg_.webp` })!
    expect(raw.placeholderImage).toBeNull()
  })
})
