import { shouldShowBuyerSalesCount } from "@/lib/listing-sales-count"
import { Prisma } from "@prisma/client"

import { applyShopDeliveryWindows } from "@/lib/shipping/apply-shop-delivery-windows.server"
import {
  type HomeBarometerCategory,
  type HomeBarometerData,
  type HomeHighlightsData,
  type HomeMarketplaceStats,
  type HomeProductCard,
} from "@/lib/home-marketplace-cards"

export type {
  HomeBarometerCategory,
  HomeBarometerData,
  HomeHighlightsData,
  HomeMarketplaceStats,
  HomeProductCard,
} from "@/lib/home-marketplace-cards"
export { homeProductToCardProps } from "@/lib/home-marketplace-cards"

import {
  buyerListedAffiliateProductWhere,
  buyerMarketplaceProductWhere,
} from "@/lib/marketplace-buyer-product-filter"
import { formatStoreCurrencyFromCents } from "@/lib/market-config"
import { prisma } from "@/lib/prisma"
import { primaryProductImage } from "@/lib/product-images"
import { publicPartnerSellerLabel } from "@/lib/public-seller-display"
import { withDiscoveryExclusion } from "@/lib/commerce/discovery-listing-where"

const MS_DAY = 24 * 60 * 60 * 1000

function estimateMarginCents(sellingPriceCents: number, basePriceCents: number): number {
  return Math.max(0, sellingPriceCents - basePriceCents)
}

type ListingRow = {
  id: string
  sellingPriceCents: number
  productId: string
  product: {
    id: string
    name: string
    images: string[]
    basePriceCents: number
    commissionRate: number
    supplierId: string
    deliveryMin: number
    deliveryMax: number
    deliveryDays: number | null
    isBestSeller: boolean
    stock: number
    freeShipping: boolean
    averageRating: number
    reviewCount: number
  }
  affiliate: { name: string | null; store: { name: string } | null }
}

function mapListingToHomeCard(
  row: ListingRow,
  soldCount: number,
  storeName: string
): HomeProductCard {
  const p = row.product
  const stock = p.stock
  return {
    listingId: row.id,
    productId: p.id,
    name: p.name,
    imageUrl: primaryProductImage(p.images) || null,
    priceCents: row.sellingPriceCents,
    compareAtCents: p.basePriceCents > row.sellingPriceCents ? p.basePriceCents : null,
    soldCount,
    marginCents: estimateMarginCents(row.sellingPriceCents, p.basePriceCents),
    deliveryMin: null,
    deliveryMax: null,
    supplierId: p.supplierId,
    stock,
    freeShipping: p.freeShipping,
    commissionPct: Math.round(Number(p.commissionRate) || 0),
    averageRating: p.averageRating,
    reviewCount: p.reviewCount,
    storeName,
    isBestSeller: p.isBestSeller && shouldShowBuyerSalesCount(soldCount),
  }
}

const listingSelect = {
  id: true,
  sellingPriceCents: true,
  productId: true,
  product: {
    select: {
      id: true,
      name: true,
      images: true,
      basePriceCents: true,
      commissionRate: true,
      supplierId: true,
      deliveryMin: true,
      deliveryMax: true,
      deliveryDays: true,
      isBestSeller: true,
      freeShipping: true,
      stock: true,
      averageRating: true,
      reviewCount: true,
    },
  },
  affiliate: {
    select: { name: true, store: { select: { name: true } } },
  },
} as const

async function firstListingsByProductIds(productIds: string[]): Promise<Map<string, ListingRow>> {
  if (productIds.length === 0) return new Map()
  const listings = await prisma.affiliateProduct.findMany({
    where: withDiscoveryExclusion({
      ...buyerListedAffiliateProductWhere,
      productId: { in: productIds },
    }),
    select: listingSelect,
    orderBy: { id: "asc" },
  })
  const map = new Map<string, ListingRow>()
  for (const l of listings) {
    if (!map.has(l.productId)) map.set(l.productId, l as ListingRow)
  }
  return map
}

/** Confirmed units only (paid, not cancelled/refunded) — same rule as every buyer-facing sales figure. */
async function soldCountsSince(since: Date, productIds: string[]): Promise<Map<string, number>> {
  if (productIds.length === 0) return new Map()
  const rows = await prisma.$queryRaw<{ productId: string; c: bigint }[]>`
    SELECT "productId", COALESCE(SUM("quantity"), 0)::bigint AS c
    FROM "Order"
    WHERE "productId" IN (${Prisma.join(productIds)})
      AND "paidAt" >= ${since}
      AND lower("status") NOT IN ('cancelled', 'canceled', 'refunded', 'pending', 'failed', 'expired')
    GROUP BY "productId"
  `
  return new Map(rows.map((r) => [r.productId, Number(r.c)]))
}

function storeLabel(row: ListingRow): string {
  return publicPartnerSellerLabel({
    storeName: row.affiliate.store?.name,
    affiliateDisplayName: row.affiliate.name,
  })
}

export async function loadHomeMarketplaceStats(): Promise<HomeMarketplaceStats> {
  const [productCount, avgRow] = await Promise.all([
    prisma.product.count({ where: buyerMarketplaceProductWhere }),
    prisma.product.aggregate({
      where: buyerMarketplaceProductWhere,
      _avg: { commissionRate: true },
    }),
  ])
  const avgCommissionPct = Math.round(avgRow._avg.commissionRate ?? 18)
  return {
    productCount,
    avgCommissionPct,
    productCountLabel: productCount.toLocaleString("fr-FR"),
    avgCommissionLabel: `${avgCommissionPct} %`,
  }
}

export async function loadHomeBestSellers7d(limit = 12): Promise<HomeProductCard[]> {
  return applyShopDeliveryWindows(await loadHomeBestSellers7dRaw(limit))
}

async function loadHomeBestSellers7dRaw(limit = 12): Promise<HomeProductCard[]> {
  const sevenDaysAgo = new Date(Date.now() - 7 * MS_DAY)
  const ranked = await prisma.$queryRaw<{ productId: string; c: bigint }[]>`
    SELECT o."productId", COALESCE(SUM(o."quantity"), 0)::bigint AS c
    FROM "Order" o
    INNER JOIN "Product" p ON p.id = o."productId"
    WHERE o."paidAt" >= ${sevenDaysAgo}
      AND lower(o."status") NOT IN ('cancelled', 'canceled', 'refunded', 'pending', 'failed', 'expired')
      AND p.active = true
    GROUP BY o."productId"
    ORDER BY c DESC
    LIMIT ${limit}
  `
  const productIds = ranked.map((r) => r.productId)
  const [listingMap, soldMap] = await Promise.all([
    firstListingsByProductIds(productIds),
    soldCountsSince(sevenDaysAgo, productIds),
  ])

  return productIds
    .map((id) => {
      const row = listingMap.get(id)
      if (!row) return null
      return mapListingToHomeCard(row, soldMap.get(id) ?? Number(ranked.find((r) => r.productId === id)?.c ?? 0), storeLabel(row))
    })
    .filter((x): x is HomeProductCard => x != null)
}

function dedupeListingsToHomeCards(
  listings: ListingRow[],
  limit: number,
  soldCountFor: (productId: string) => number = () => 0
): HomeProductCard[] {
  const seen = new Set<string>()
  const cards: HomeProductCard[] = []
  for (const row of listings) {
    if (seen.has(row.productId)) continue
    if (!primaryProductImage(row.product.images)) continue
    seen.add(row.productId)
    cards.push(mapListingToHomeCard(row, soldCountFor(row.productId), storeLabel(row)))
    if (cards.length >= limit) break
  }
  return cards
}

export async function loadHomeNewArrivals(limit = 12): Promise<HomeProductCard[]> {
  return applyShopDeliveryWindows(await loadHomeNewArrivalsRaw(limit))
}

async function loadHomeNewArrivalsRaw(limit = 12): Promise<HomeProductCard[]> {
  const listings = await prisma.affiliateProduct.findMany({
    where: withDiscoveryExclusion(buyerListedAffiliateProductWhere),
    select: listingSelect,
    orderBy: { product: { createdAt: "desc" } },
    take: 48,
  })
  return dedupeListingsToHomeCards(listings as ListingRow[], limit)
}

export async function loadHomeNewArrivalsCount7d(): Promise<number> {
  const sevenDaysAgo = new Date(Date.now() - 7 * MS_DAY)
  return prisma.product.count({
    where: { ...buyerMarketplaceProductWhere, createdAt: { gte: sevenDaysAgo } },
  })
}

export async function loadHomeTopRated(limit = 12): Promise<HomeProductCard[]> {
  return applyShopDeliveryWindows(await loadHomeTopRatedRaw(limit))
}

async function loadHomeTopRatedRaw(limit = 12): Promise<HomeProductCard[]> {
  const listings = await prisma.affiliateProduct.findMany({
    where: withDiscoveryExclusion({
      ...buyerListedAffiliateProductWhere,
      product: { reviewCount: { gte: 1 }, averageRating: { gte: 4 } },
    }),
    select: listingSelect,
    orderBy: [{ product: { reviewCount: "desc" } }, { product: { averageRating: "desc" } }],
    take: 48,
  })
  return dedupeListingsToHomeCards(listings as ListingRow[], limit)
}

export async function loadHomeTrustedProducts(limit = 12): Promise<HomeProductCard[]> {
  return applyShopDeliveryWindows(await loadHomeTrustedProductsRaw(limit))
}

async function loadHomeTrustedProductsRaw(limit = 12): Promise<HomeProductCard[]> {
  const listings = await prisma.affiliateProduct.findMany({
    where: withDiscoveryExclusion({
      ...buyerListedAffiliateProductWhere,
      product: { reviewCount: { gte: 1 }, averageRating: { gte: 4.8 } },
    }),
    select: listingSelect,
    orderBy: [{ product: { averageRating: "desc" } }, { product: { reviewCount: "desc" } }],
    take: 48,
  })
  return dedupeListingsToHomeCards(listings as ListingRow[], limit)
}

export async function loadHomeHighMargin(limit = 12): Promise<HomeProductCard[]> {
  return applyShopDeliveryWindows(await loadHomeHighMarginRaw(limit))
}

async function loadHomeHighMarginRaw(limit = 12): Promise<HomeProductCard[]> {
  const listings = await prisma.affiliateProduct.findMany({
    where: withDiscoveryExclusion(buyerListedAffiliateProductWhere),
    select: listingSelect,
    take: 120,
  })

  const withMargin = listings
    .map((row) => {
      const margin = estimateMarginCents(row.sellingPriceCents, row.product.basePriceCents)
      return { row: row as ListingRow, margin }
    })
    .sort((a, b) => b.margin - a.margin)
    .slice(0, limit)

  return withMargin.map(({ row }) => mapListingToHomeCard(row, 0, storeLabel(row)))
}

export async function loadHomeHighlights(): Promise<HomeHighlightsData> {
  const [bestSellers7d, newArrivals, highMargin] = await Promise.all([
    loadHomeBestSellers7d(),
    loadHomeNewArrivals(),
    loadHomeHighMargin(),
  ])
  return { bestSellers7d, newArrivals, highMargin }
}

function categoryToSlug(name: string): string {
  const n = name.toLowerCase()
  if (n.includes("fitness") || n.includes("sport")) return "fitness"
  if (n.includes("électron") || n.includes("electron") || n.includes("informatique")) return "electronique"
  if (n.includes("maison") || n.includes("déco") || n.includes("deco") || n.includes("mobilier")) return "maison"
  return encodeURIComponent(
    name
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "all"
  )
}

export async function loadHomeBarometer(): Promise<HomeBarometerData> {
  const now = Date.now()
  const currentStart = new Date(now - 30 * MS_DAY)
  const currentEnd = new Date(now)
  const prevStart = new Date(now - 60 * MS_DAY)
  const prevEnd = new Date(now - 30 * MS_DAY)

  const currentRows = await prisma.$queryRaw<{ category: string; total: bigint }[]>`
    SELECT sub.cat AS category, SUM(sub.amount)::bigint AS total
    FROM (
      SELECT unnest(p.categories) AS cat, o."sellingPriceCents" AS amount
      FROM "Order" o
      INNER JOIN "Product" p ON p.id = o."productId"
      WHERE o."createdAt" >= ${currentStart}
        AND o."createdAt" < ${currentEnd}
        AND cardinality(p.categories) > 0
        AND p.active = true
    ) sub
    GROUP BY sub.cat
  `

  const prevRows = await prisma.$queryRaw<{ category: string; total: bigint }[]>`
    SELECT sub.cat AS category, SUM(sub.amount)::bigint AS total
    FROM (
      SELECT unnest(p.categories) AS cat, o."sellingPriceCents" AS amount
      FROM "Order" o
      INNER JOIN "Product" p ON p.id = o."productId"
      WHERE o."createdAt" >= ${prevStart}
        AND o."createdAt" < ${prevEnd}
        AND cardinality(p.categories) > 0
        AND p.active = true
    ) sub
    GROUP BY sub.cat
  `

  const curMap = new Map(currentRows.map((r) => [r.category, Number(r.total)]))
  const prevMap = new Map(prevRows.map((r) => [r.category, Number(r.total)]))
  const marketTotalCents = [...curMap.values()].reduce((s, v) => s + v, 0) || 1
  const topCategories = [...curMap.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5)

  const categories: HomeBarometerCategory[] = topCategories.map(([name, totalCents]) => {
    const prev = prevMap.get(name) ?? 0
    let growthPct: number | null = null
    if (prev > 0) growthPct = Math.round(((totalCents - prev) / prev) * 1000) / 10
    return {
      category: name,
      categorySlug: categoryToSlug(name),
      totalCents,
      pctOfTop: Math.round((totalCents / marketTotalCents) * 1000) / 10,
      growthPct,
      isNew: prev === 0 && totalCents > 0,
      totalLabel: formatStoreCurrencyFromCents(totalCents, { maximumFractionDigits: 0 }),
    }
  })

  const chartData = categories.map((c) => ({
    name: c.category.length > 14 ? `${c.category.slice(0, 12)}…` : c.category,
    sales: c.totalCents / 100,
  }))

  return { categories, chartData }
}
