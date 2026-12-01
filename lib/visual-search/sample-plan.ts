/**
 * Read-only sampling plan for validating visual search on the REAL catalogue (founder authorisation 01/12/2026).
 * Pure: picks which products' photos to look at; never decides anything for the live site.
 *
 * - one entry per PRODUCT (several resellers may list the same product: they share photos);
 * - stratified by category (round-robin) so small categories are not drowned by big ones; seeded, reproducible;
 * - only https photo URLs, no data:/blob:, at most `maxImagesPerProduct` per product (the 2nd+ photos are the real
 *   "same product, different photo" queries);
 * - carries NO name, price, supplier, store or person: product id, one listing id, category slug, photo URLs.
 */

export type CatalogueRow = {
  listingId: string
  productId: string
  categorySlug: string | null
  customImages: string[] | null
  productImages: string[] | null
}

export type SampledProduct = {
  productId: string
  listingId: string
  category: string
  photos: string[]
}

export function usablePhotoUrls(row: Pick<CatalogueRow, "customImages" | "productImages">, max: number): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of [...(row.customImages ?? []), ...(row.productImages ?? [])]) {
    if (typeof raw !== "string") continue
    const u = raw.trim()
    if (!/^https:\/\/[^\s/@]+\/\S+$/i.test(u) || u.length > 2048) continue
    const key = u.split("?")[0]!.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(u)
    if (out.length >= max) break
  }
  return out
}

/** Mulberry32 — a tiny seeded PRNG (reproducible sample). */
function rng(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function stratifiedSample(
  rows: readonly CatalogueRow[],
  opts: { count: number; maxImagesPerProduct: number; seed: number }
): { sample: SampledProduct[]; byCategory: Record<string, { available: number; sampled: number }> } {
  const byProduct = new Map<string, SampledProduct>()
  for (const r of rows) {
    if (!r.productId || byProduct.has(r.productId)) continue
    const photos = usablePhotoUrls(r, opts.maxImagesPerProduct)
    if (photos.length === 0) continue
    byProduct.set(r.productId, {
      productId: r.productId,
      listingId: r.listingId,
      category: (r.categorySlug ?? "").trim() || "sans-categorie",
      photos,
    })
  }
  const groups = new Map<string, SampledProduct[]>()
  for (const p of byProduct.values()) groups.set(p.category, [...(groups.get(p.category) ?? []), p])
  const rand = rng(opts.seed)
  for (const list of groups.values()) {
    list.sort((a, b) => a.productId.localeCompare(b.productId))
    for (let i = list.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1))
      ;[list[i], list[j]] = [list[j]!, list[i]!]
    }
  }
  const cats = [...groups.keys()].sort()
  const sample: SampledProduct[] = []
  const cursor = new Map(cats.map((c) => [c, 0]))
  while (sample.length < opts.count) {
    let added = false
    for (const c of cats) {
      if (sample.length >= opts.count) break
      const i = cursor.get(c)!
      const list = groups.get(c)!
      if (i < list.length) {
        sample.push(list[i]!)
        cursor.set(c, i + 1)
        added = true
      }
    }
    if (!added) break
  }
  const byCategory: Record<string, { available: number; sampled: number }> = {}
  for (const c of cats) byCategory[c] = { available: groups.get(c)!.length, sampled: cursor.get(c)! }
  return { sample, byCategory }
}
