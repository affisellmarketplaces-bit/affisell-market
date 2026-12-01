/**
 * READ-ONLY sample of real catalogue photos to validate visual search (#67) — founder authorisation 01/12/2026.
 *
 *   DATABASE_URL='<url>' npm run sample:visual-search -- --out <folder> [--count 240] [--per-product 3] [--seed 7]
 *
 * What it reads (nothing else): product id, one listing id, category slug and photo URLs of products LISTED to buyers
 * (`buyerListedAffiliateProductWhere`, the exact filter of the public catalogue). No name, price, supplier, store,
 * order or person is selected.
 * What it writes: ONLY local files in <folder> — the photos it downloads and `manifest.json`. Nothing in the database
 * (the session is made read-only by PostgreSQL itself: `default_transaction_read_only=on`), nothing in storage.
 * Bounded on purpose: at most 400 products × 4 photos, each photo ≤ 5 MB, https only, image types only.
 * The URL is passed explicitly (.env files are never read).
 * Exit: 0 done · 3 usage or database error.
 */
import { createHash } from "node:crypto"
import { mkdirSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"

import { buyerListedAffiliateProductWhere } from "../lib/marketplace-buyer-product-filter"
import { stratifiedSample, type CatalogueRow } from "../lib/visual-search/sample-plan"
import { withReadOnlySession } from "./prisma-explicit-db.mjs"

const MAX_PRODUCTS = 400
const MAX_PER_PRODUCT = 4
const MAX_BYTES = 5 * 1024 * 1024
const ROWS_SCANNED = 20_000

function arg(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : undefined
}

/** Exact-duplicate key of a downloaded photo (leak check between index and queries). */
function sha256Hex(bytes: Buffer): string {
  const h = createHash("sha256")
  h.write(bytes)
  h.end()
  return (h.read() as Buffer).toString("hex")
}

async function download(url: string): Promise<{ bytes: Buffer; ext: string } | { error: string }> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 10_000)
  try {
    const res = await fetch(url, { signal: ctrl.signal, redirect: "follow" })
    const type = (res.headers.get("content-type") ?? "").toLowerCase()
    if (!res.ok) return { error: `http_${res.status}` }
    if (!/^image\/(jpeg|png|webp|avif|gif)/.test(type)) return { error: "not_an_image" }
    const bytes = Buffer.from(await res.arrayBuffer())
    if (bytes.length === 0 || bytes.length > MAX_BYTES) return { error: "size" }
    const ext = type.includes("png") ? "png" : type.includes("webp") ? "webp" : type.includes("avif") ? "avif" : type.includes("gif") ? "gif" : "jpg"
    return { bytes, ext }
  } catch {
    return { error: "network" }
  } finally {
    clearTimeout(timer)
  }
}

async function main(): Promise<number> {
  const url = process.env.DATABASE_URL?.trim()
  if (!url) {
    console.error("DATABASE_URL is not set. Pass it explicitly (this script never reads .env files).")
    return 3
  }
  const argv = process.argv.slice(2)
  const outArg = arg(argv, "--out")
  if (!outArg) {
    console.error("--out <folder> is required (a new local folder for the photos and manifest.json).")
    return 3
  }
  const count = Math.min(MAX_PRODUCTS, Math.max(10, Number(arg(argv, "--count") ?? 240) || 240))
  const perProduct = Math.min(MAX_PER_PRODUCT, Math.max(1, Number(arg(argv, "--per-product") ?? 3) || 3))
  const seed = Number(arg(argv, "--seed") ?? 7) || 7
  const out = resolve(outArg)
  mkdirSync(out, { recursive: true })

  const { PrismaClient } = await import("@prisma/client")
  const prisma = new PrismaClient({ datasources: { db: { url: withReadOnlySession(url) } }, log: [] })
  try {
    const rows = await prisma.affiliateProduct.findMany({
      where: buyerListedAffiliateProductWhere,
      select: {
        id: true,
        productId: true,
        customImages: true,
        product: { select: { images: true, category: { select: { slug: true } } } },
      },
      orderBy: { id: "asc" },
      take: ROWS_SCANNED,
    })
    const catalogue: CatalogueRow[] = rows.map((r) => ({
      listingId: r.id,
      productId: r.productId,
      categorySlug: r.product?.category?.slug ?? null,
      customImages: r.customImages,
      productImages: r.product?.images ?? [],
    }))
    const { sample, byCategory } = stratifiedSample(catalogue, { count, maxImagesPerProduct: perProduct, seed })
    console.log(`[sample-visual-search] listed rows read: ${rows.length} · distinct products with a photo sampled: ${sample.length}`)

    const manifest: Array<Record<string, unknown>> = []
    const failures: Record<string, number> = {}
    let saved = 0
    for (const p of sample) {
      const photos: Array<Record<string, unknown>> = []
      for (let i = 0; i < p.photos.length; i++) {
        const src = p.photos[i]!
        const r = await download(src)
        if ("error" in r) {
          failures[r.error] = (failures[r.error] ?? 0) + 1
          photos.push({ index: i, host: new URL(src).host, error: r.error })
          continue
        }
        const file = `${p.productId}_${i}.${r.ext}`
        writeFileSync(join(out, file), r.bytes)
        saved++
        photos.push({ index: i, file, host: new URL(src).host, sha256: sha256Hex(r.bytes), bytes: r.bytes.length })
      }
      manifest.push({ productId: p.productId, listingId: p.listingId, category: p.category, photos })
    }
    writeFileSync(
      join(out, "manifest.json"),
      JSON.stringify(
        {
          createdAt: new Date().toISOString(),
          method: { filter: "buyerListedAffiliateProductWhere", rowsScanned: rows.length, perProduct, seed, stratifiedBy: "category slug (round-robin)" },
          byCategory,
          failures,
          products: manifest,
        },
        null,
        2
      )
    )
    console.log(`[sample-visual-search] photos saved: ${saved} · failures: ${JSON.stringify(failures)} · folder: ${out}`)
    return 0
  } finally {
    await prisma.$disconnect()
  }
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(`[sample-visual-search] error: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(3)
  }
)
