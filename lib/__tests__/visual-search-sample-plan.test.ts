import fs from "node:fs"
import path from "node:path"

import { describe, expect, it } from "vitest"

import { stratifiedSample, usablePhotoUrls, type CatalogueRow } from "@/lib/visual-search/sample-plan"

const row = (i: number, cat: string | null, extra: Partial<CatalogueRow> = {}): CatalogueRow => ({
  listingId: `l${i}`,
  productId: `p${i}`,
  categorySlug: cat,
  customImages: [],
  productImages: [`https://ae01.alicdn.com/kf/S${i}a.jpg`, `https://ae01.alicdn.com/kf/S${i}b.jpg`],
  ...extra,
})

describe("visual-search real-catalogue sample (read-only plan)", () => {
  it("keeps only https photos, deduplicated, capped per product", () => {
    expect(
      usablePhotoUrls(
        { customImages: ["data:image/png;base64,AA", "https://x.test/a.jpg"], productImages: ["https://x.test/a.jpg?v=2", "http://x.test/b.jpg", "https://x.test/c.jpg", "https://x.test/d.jpg"] },
        2
      )
    ).toEqual(["https://x.test/a.jpg", "https://x.test/c.jpg"])
  })

  it("one entry per product, stratified across categories, reproducible", () => {
    const rows = [
      ...Array.from({ length: 50 }, (_, i) => row(i, "mode")),
      ...Array.from({ length: 5 }, (_, i) => row(100 + i, "maison")),
      row(200, null),
      { ...row(1, "mode"), listingId: "l1-other-reseller" }, // same product, another reseller
    ]
    const a = stratifiedSample(rows, { count: 12, maxImagesPerProduct: 3, seed: 7 })
    const b = stratifiedSample(rows, { count: 12, maxImagesPerProduct: 3, seed: 7 })
    expect(a.sample.map((s) => s.productId)).toEqual(b.sample.map((s) => s.productId))
    expect(new Set(a.sample.map((s) => s.productId)).size).toBe(12)
    expect(a.byCategory).toEqual({ maison: { available: 5, sampled: 5 }, mode: { available: 50, sampled: 6 }, "sans-categorie": { available: 1, sampled: 1 } })
  })

  it("the script only reads listed products, selects no personal or commercial field, and runs read-only", () => {
    const src = fs.readFileSync(path.join(process.cwd(), "scripts/sample-visual-search-photos.ts"), "utf8")
    expect(src).toMatch(/where: buyerListedAffiliateProductWhere/)
    expect(src).toMatch(/withReadOnlySession\(url\)/)
    const select = src.slice(src.indexOf("select: {"), src.indexOf("orderBy"))
    expect(select).not.toMatch(/name|price|email|store|supplier|user|order/i)
    expect(src).not.toMatch(/\.(create|createMany|update|updateMany|upsert|delete|deleteMany)\(|\$executeRaw/)
  })
})
