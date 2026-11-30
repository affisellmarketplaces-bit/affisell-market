import type { Prisma } from "@prisma/client"

import { buyerRewardBadgeText, normalizeBuyerRewardKind } from "@/lib/affiliate-buyer-reward"
import {
  listingDisplayTitle,
  listingGalleryUrls,
  pickListingCardImageUrl,
} from "@/lib/affiliate-listing-display"
import { resolveListingCardImageHref } from "@/lib/listing-card-image-shared"
import { buyerListedAffiliateProductWhere } from "@/lib/marketplace-buyer-product-filter"
import { parseMarketplaceAttributeFilters } from "@/lib/marketplace-attribute-filters"
import { buildMarketplaceScopedProductWhere } from "@/lib/marketplace-attribute-filters.server"
import {
  parseProductCustomColumnFilters,
  productCustomColumnFilterClauses,
} from "@/lib/product-custom-column-filters"
import {
  listingWarrantyBadgeLabel,
  resolveProductWarrantyMonths,
} from "@/lib/product-warranty"
import { parseDeptFacetValue } from "@/lib/marketplace-discovery-facets-shared"
import { parsePriceFacet, parsePriceRangeCents } from "@/lib/marketplace-discovery-facets"
import type { MarketplaceSearchHit } from "@/lib/marketplace-search"
import { orderByListingSearchHits, searchMarketplaceListingHits } from "@/lib/marketplace-search.server"
import { prisma } from "@/lib/prisma"
import { normalizeListingSalesCount, shouldShowBuyerSalesCount, type SalesStats } from "@/lib/listing-sales-count"
import { loadListingSalesStats } from "@/lib/listing-sales-stats"
import { publicStoreLabelFromAffiliateRow } from "@/lib/public-seller-display"
import { marketplaceProductFilterFromSearchParams } from "@/lib/marketplace-listing-filters"
import { DEFAULT_LOCALE, type AppLocale } from "@/lib/i18n-locale"
import { resolveBinaryCopyLocale } from "@/lib/i18n-ui-locale"
import { offerModeBadge, parseProductOfferMode } from "@/lib/product-offer-mode"
import type { SponsorPlacementContext } from "@/lib/sponsor/sponsor-constants"
import { catalogCardPhotoGlimpseEnabled, pickCatalogCardGlimpsePhotos } from "@/lib/catalog-card-glimpse"
import {
  catalogCardVideoModeFromEnv,
  resolveCatalogCardVideo,
  type CatalogCardVideoMode,
} from "@/lib/catalog-card-video"
import {
  isSponsorActiveInContext,
  loadActiveSponsorBoostByListingId,
  sortListingsBySponsorBoost,
} from "@/lib/sponsor/sponsor-marketplace-rank"
import {
  loadGrowthPlanRankByListingId,
  sortListingsByGrowthPlanThenSponsorBoost,
} from "@/lib/growth/growth-plan-rank-boost"

/** Living catalog cards (`lib/catalog-card-video.ts`): at most 3 SKU rows that HAVE a video, URL only. */
export const CATALOG_CARD_SKU_VIDEO_SELECT = {
  where: { videoUrl: { not: null } },
  select: { videoUrl: true },
  orderBy: { createdAt: "asc" },
  take: 3,
} satisfies Prisma.Product$productVariantsArgs

export const listingMarketplaceInclude = {
  product: {
    select: {
      id: true,
      name: true,
      description: true,
      images: true,
      compareAt: true,
      stock: true,
      categoryId: true,
      variants: true,
      hasVariants: true,
      offerMode: true,
      minOrderQuantity: true,
      averageRating: true,
      reviewCount: true,
      videoAdUrl: true,
      videoAdStatus: true,
      productVariants: CATALOG_CARD_SKU_VIDEO_SELECT,
    },
  },
  affiliate: {
    select: {
      name: true,
      store: { select: { name: true, slug: true } },
    },
  },
} satisfies Prisma.AffiliateProductInclude

export type MarketplaceListingRow = Prisma.AffiliateProductGetPayload<{
  include: typeof listingMarketplaceInclude
}>

/** Home `#explorer` — smaller payload for mobile RSC/hydration. */
export const HOME_MARKETPLACE_LISTINGS_TAKE = 24

export const listingMarketplaceSelectLite = {
  id: true,
  sellingPriceCents: true,
  conversions: true,
  isFeatured: true,
  buyerRewardKind: true,
  buyerRewardPercent: true,
  showWarranty: true,
  customImages: true,
  customTitle: true,
  customSlug: true,
  product: {
    select: {
      id: true,
      name: true,
      images: true,
      compareAt: true,
      stock: true,
      categoryId: true,
      hasVariants: true,
      offerMode: true,
      minOrderQuantity: true,
      averageRating: true,
      reviewCount: true,
      // Living catalog cards: the first SKU video + the AI ad, URL only.
      videoAdUrl: true,
      videoAdStatus: true,
      productVariants: CATALOG_CARD_SKU_VIDEO_SELECT,
    },
  },
  affiliate: {
    select: {
      name: true,
      store: { select: { name: true, slug: true } },
    },
  },
} satisfies Prisma.AffiliateProductSelect

/** @deprecated Prefer `listingMarketplaceSelectLite` — `include` pulls unused listing columns. */
export const listingMarketplaceIncludeLite = {
  product: {
    select: {
      id: true,
      name: true,
      images: true,
      compareAt: true,
      stock: true,
      categoryId: true,
      hasVariants: true,
      offerMode: true,
      minOrderQuantity: true,
    },
  },
  affiliate: {
    select: {
      name: true,
      store: { select: { name: true, slug: true } },
    },
  },
} satisfies Prisma.AffiliateProductInclude

export type MarketplaceListingRowLite = Prisma.AffiliateProductGetPayload<{
  select: typeof listingMarketplaceSelectLite
}>

export function serializeMarketplaceListing(
  row: MarketplaceListingRow | MarketplaceListingRowLite,
  options?: {
    warrantyMonths?: number | null
    locale?: string
    lite?: boolean
    sales?: SalesStats
    /** Test seam — defaults to `CATALOG_CARD_VIDEO_MODE`. */
    videoMode?: CatalogCardVideoMode
    /** Test seam — defaults to `CATALOG_CARD_PHOTO_GLIMPSE`. */
    photoGlimpse?: boolean
  }
) {
  const p = row.product
  const compareNum = p.compareAt != null ? Number(p.compareAt) : null
  const gallery = listingGalleryUrls(row.customImages ?? [], p.images ?? [])
  const title = listingDisplayTitle(row.customTitle, p.name)
  const warrantyMonths =
    options?.warrantyMonths !== undefined
      ? options.warrantyMonths
      : options?.lite
        ? null
        : resolveProductWarrantyMonths({
            variants: "variants" in p ? p.variants : undefined,
            hasVariants: p.hasVariants,
          })

  const offerMode = parseProductOfferMode(
    "offerMode" in p ? (p as { offerMode?: string }).offerMode : "STANDARD"
  )
  const minOrderQuantity =
    "minOrderQuantity" in p && typeof (p as { minOrderQuantity?: number }).minOrderQuantity === "number"
      ? Math.max(1, (p as { minOrderQuantity: number }).minOrderQuantity)
      : 1
  const locale = (options?.locale ?? DEFAULT_LOCALE) as AppLocale
  const copyLocale = resolveBinaryCopyLocale(locale)
  const offerBadge = offerModeBadge(offerMode, copyLocale)

  const previewVideo = resolveCatalogCardVideo(
    {
      variantVideoUrls:
        "productVariants" in p && Array.isArray(p.productVariants)
          ? p.productVariants.map((v) => v.videoUrl ?? null)
          : null,
      videoAdUrl: "videoAdUrl" in p ? p.videoAdUrl : null,
      videoAdStatus: "videoAdStatus" in p ? p.videoAdStatus : null,
    },
    options?.videoMode ?? catalogCardVideoModeFromEnv()
  )

  const base = {
    id: row.id,
    listingId: row.id,
    productId: p.id,
    name: title,
    title,
    price: row.sellingPriceCents / 100,
    sellingPriceCents: row.sellingPriceCents,
    offerMode,
    minOrderQuantity,
    offerBadge,
    compareAt: compareNum != null && Number.isFinite(compareNum) ? compareNum : null,
    image: resolveListingCardImageHref(
      pickListingCardImageUrl(row.customImages ?? [], p.images ?? []),
      row.id
    ),
    stock: p.stock,
    averageRating: Number.isFinite(p.averageRating) ? Math.round(p.averageRating * 10) / 10 : 0,
    reviewCount: p.reviewCount ?? 0,
    store: publicStoreLabelFromAffiliateRow(row.affiliate),
    // "Best Seller" is a claim: the manual featured flag alone is not evidence — confirmed sales must back it.
    isBestSeller: row.isFeatured && shouldShowBuyerSalesCount(normalizeListingSalesCount(options?.sales?.units)),
    storeSlug: row.affiliate.store?.slug ?? null,
    customSlug: row.customSlug ?? null,
    buyerRewardBadge: buyerRewardBadgeText(
      normalizeBuyerRewardKind(row.buyerRewardKind),
      row.buyerRewardPercent ?? 0
    ),
    warrantyMonths: row.showWarranty && warrantyMonths != null && warrantyMonths > 0 ? warrantyMonths : null,
    warrantyLabel: listingWarrantyBadgeLabel(
      row.showWarranty,
      warrantyMonths,
      copyLocale
    ),
    // Confirmed sales only (paid, not cancelled/refunded) — never the raw `conversions` counter.
    soldCount: normalizeListingSalesCount(options?.sales?.units),
    isSponsored: false,
    sponsorPlacement: null as string | null,
    previewVideo,
    // Real-photo glimpse: also sent when the card has a video — it is the lighter medium used on a slow link and the
    // fallback when the video fails (≤ 3 URLs). The client picks one medium per activation.
    previewPhotos:
      !(options?.photoGlimpse ?? catalogCardPhotoGlimpseEnabled())
        ? []
        : pickCatalogCardGlimpsePhotos(gallery, pickListingCardImageUrl(row.customImages ?? [], p.images ?? [])),
  }

  if (options?.lite) {
    return base
  }

  return {
    ...base,
    images: gallery,
  }
}

function resolveSearchScopeCategoryId(searchParams: URLSearchParams): string | null {
  const deptRaw = searchParams.get("dept")
  return (
    searchParams.get("categoryId") ??
    searchParams.get("category") ??
    searchParams.get("subcategoryId") ??
    searchParams.get("subcategory") ??
    (deptRaw ? parseDeptFacetValue(deptRaw) : null)
  )
}

export async function buildMarketplaceAffiliateWhereFromUrl(
  searchParams: URLSearchParams,
  options?: { searchHits?: MarketplaceSearchHit[] }
): Promise<Prisma.AffiliateProductWhereInput> {
  const deptRaw = searchParams.get("dept")
  const categoryId =
    searchParams.get("categoryId") ??
    searchParams.get("category") ??
    (deptRaw ? parseDeptFacetValue(deptRaw) : null)
  const subcategoryId = searchParams.get("subcategoryId") ?? searchParams.get("subcategory")
  const scopeRootId = subcategoryId ?? categoryId
  const q = (searchParams.get("q") ?? "").trim()

  const attributeFilters = parseMarketplaceAttributeFilters(searchParams)
  const customColumnFilters = parseProductCustomColumnFilters(searchParams)
  const productWhere = await buildMarketplaceScopedProductWhere(scopeRootId, attributeFilters)
  const ccClauses = productCustomColumnFilterClauses(customColumnFilters)

  const legacyFilter = marketplaceProductFilterFromSearchParams(
    Object.fromEntries(searchParams.entries())
  )
  const priceFilter = parsePriceFacet(searchParams.get("price"))
  const listingPriceRange = parsePriceRangeCents(searchParams.get("price"))

  const productAnd: Prisma.ProductWhereInput[] = [productWhere]
  if (legacyFilter) productAnd.push(legacyFilter)
  if (priceFilter) productAnd.push(priceFilter)
  if (ccClauses.length > 0) productAnd.push(...ccClauses)

  const productWhereWithCustom: Prisma.ProductWhereInput =
    productAnd.length === 1 ? productAnd[0]! : { AND: productAnd }

  const andParts: Prisma.AffiliateProductWhereInput[] = [
    buyerListedAffiliateProductWhere,
    { affiliate: { store: { isNot: null } } },
    { product: productWhereWithCustom },
    ...(listingPriceRange ? [{ sellingPriceCents: listingPriceRange }] : []),
  ]

  if (q.length >= 2) {
    const hits =
      options?.searchHits ??
      (await searchMarketplaceListingHits(q, {
        scopeCategoryId: scopeRootId,
        limit: 200,
      }))
    const ids = hits.map((h) => h.listingId)
    if (ids.length > 0) {
      andParts.push({ id: { in: ids } })
    } else {
      andParts.push({ id: { in: ["__no_search_match__"] } })
    }
  }

  return { AND: andParts }
}

export async function marketplaceListingOrderFromUrl(
  searchParams: URLSearchParams
): Promise<Prisma.AffiliateProductOrderByWithRelationInput[] | "search"> {
  const q = (searchParams.get("q") ?? "").trim()
  if (q.length >= 2) return "search"
  return [{ isFeatured: "desc" }, { conversions: "desc" }, { clicks: "desc" }, { updatedAt: "desc" }]
}

export async function fetchMarketplaceListings(
  searchParams: URLSearchParams,
  take = 120,
  options?: { lite?: boolean }
) {
  const orderMode = await marketplaceListingOrderFromUrl(searchParams)
  const q = (searchParams.get("q") ?? "").trim()
  const lite = options?.lite === true
  const scopeCategoryId = resolveSearchScopeCategoryId(searchParams)

  let searchHits: MarketplaceSearchHit[] = []
  if (orderMode === "search" && q.length >= 2) {
    searchHits = await searchMarketplaceListingHits(q, {
      scopeCategoryId,
      limit: Math.max(take, 200),
    })
  }

  const where = await buildMarketplaceAffiliateWhereFromUrl(searchParams, { searchHits })

  const defaultOrder: Prisma.AffiliateProductOrderByWithRelationInput[] = [
    { isFeatured: "desc" },
    { conversions: "desc" },
    { clicks: "desc" },
    { updatedAt: "desc" },
  ]

  const fetchRows = async (idsInOrder?: string[]) => {
    if (idsInOrder && idsInOrder.length > 0) {
      const chunk = idsInOrder.slice(0, take)
      const rows = lite
        ? await prisma.affiliateProduct.findMany({
            where: { ...where, id: { in: chunk } },
            select: listingMarketplaceSelectLite,
          })
        : await prisma.affiliateProduct.findMany({
            where: { ...where, id: { in: chunk } },
            include: listingMarketplaceInclude,
          })
      const ordered = orderByListingSearchHits(
        chunk,
        searchHits.length > 0 ? searchHits : chunk.map((id, i) => ({ listingId: id, score: chunk.length - i }))
      )
      const byId = new Map(rows.map((r) => [r.id, r]))
      return ordered.map((id) => byId.get(id)).filter((r): r is NonNullable<typeof r> => Boolean(r))
    }
    return lite
      ? prisma.affiliateProduct.findMany({
          where,
          select: listingMarketplaceSelectLite,
          orderBy: defaultOrder,
          take,
        })
      : prisma.affiliateProduct.findMany({
          where,
          include: listingMarketplaceInclude,
          orderBy: defaultOrder,
          take,
        })
  }

  const rows =
    orderMode === "search" && searchHits.length > 0
      ? await fetchRows(searchHits.map((h) => h.listingId))
      : await fetchRows()

  // Where we're ranking right now — a campaign only boosts (and only badges as sponsored) when
  // its placement matches this context, so "Search boost" doesn't silently also win Home, etc.
  const placementContext: SponsorPlacementContext =
    orderMode === "search" ? "SEARCH" : scopeCategoryId ? "CATEGORY" : "HOME"

  const sponsorBoostMap = await loadActiveSponsorBoostByListingId()
  const sponsorSortedRows = sortListingsBySponsorBoost(rows, sponsorBoostMap, placementContext)

  // Growth plan (Dominator/Empire) ranking nudge — a tie-breaker among listings with equal
  // sponsor standing (including the common case of nobody running a paid Sponsor campaign),
  // never outranking a listing that's actually paying for placement. See lib/growth/
  // growth-plan-rank-boost.ts for why this is additive-free by design.
  const sponsorScoreByListingId = new Map(
    sponsorSortedRows.map((row) => [
      row.id,
      isSponsorActiveInContext(sponsorBoostMap.get(row.id), placementContext)
        ? (sponsorBoostMap.get(row.id)?.boostScore ?? 0)
        : 0,
    ])
  )
  const growthRankByListingId = await loadGrowthPlanRankByListingId(
    sponsorSortedRows.map((row) => row.id)
  )
  const rankedRows =
    growthRankByListingId.size > 0
      ? sortListingsByGrowthPlanThenSponsorBoost(
          sponsorSortedRows,
          sponsorScoreByListingId,
          growthRankByListingId
        )
      : sponsorSortedRows

  const salesStats = await loadListingSalesStats(rankedRows.map((row) => row.id))

  if (lite) {
    return (rankedRows as MarketplaceListingRowLite[]).map((row) => {
      const boost = sponsorBoostMap.get(row.id)
      const serialized = serializeMarketplaceListing(row, { lite: true, sales: salesStats.get(row.id) })
      if (!isSponsorActiveInContext(boost, placementContext)) return serialized
      return {
        ...serialized,
        isSponsored: true,
        sponsorPlacement: boost!.placement,
      }
    })
  }

  const fullRows = rankedRows as MarketplaceListingRow[]
  const variantProductIds = [
    ...new Set(fullRows.filter((r) => r.product.hasVariants).map((r) => r.product.id)),
  ]
  const variantRows =
    variantProductIds.length > 0
      ? await prisma.productVariant.findMany({
          where: { productId: { in: variantProductIds } },
          select: { productId: true, customData: true },
        })
      : []
  const variantsByProductId = new Map<string, Array<{ customData: unknown }>>()
  for (const variant of variantRows) {
    const list = variantsByProductId.get(variant.productId) ?? []
    list.push({ customData: variant.customData })
    variantsByProductId.set(variant.productId, list)
  }

  return (rankedRows as MarketplaceListingRow[]).map((row) => {
    const productVariants = variantsByProductId.get(row.product.id)
    const warrantyMonths = resolveProductWarrantyMonths({
      variants: row.product.variants,
      hasVariants: row.product.hasVariants,
      productVariants,
    })
    const serialized = serializeMarketplaceListing(row, { warrantyMonths, sales: salesStats.get(row.id) })
    const boost = sponsorBoostMap.get(row.id)
    if (!isSponsorActiveInContext(boost, placementContext)) return serialized
    return {
      ...serialized,
      isSponsored: true,
      sponsorPlacement: boost!.placement,
    }
  })
}

/** Buyer home SSR — capped listings, no variant blobs (keeps RSC under Next cache limits). */
export async function fetchMarketplaceListingsForHome(searchParams: URLSearchParams) {
  return fetchMarketplaceListings(searchParams, HOME_MARKETPLACE_LISTINGS_TAKE, { lite: true })
}
