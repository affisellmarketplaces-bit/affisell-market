import type { BuyerDiscoverCard } from "@/lib/buyer-premium-home-content"
import { loadBuyerDiscoverCards } from "@/lib/buyer-premium-discover.server"
import { loadBucketedOnce } from "@/lib/home-bucket-cache"
import { createLastGoodLoader } from "@/lib/cache/last-good"
import {
  loadHomeBestSellers7d,
  loadHomeMarketplaceStats,
  type HomeMarketplaceStats,
  type HomeProductCard,
} from "@/lib/home-marketplace-data"
import { loadFeaturedShops } from "@/lib/public-home-data"
import type { PublicShopDirectoryEntry } from "@/lib/shop-storefront-data"

const HOME_BENTO_REVALIDATE_SEC = 60
/** Cards with prices: the last good set is shown for at most 15 min during an outage, then the block is hidden. */
const HOME_BENTO_PRICED_MAX_STALE_SEC = 15 * 60
/** Counts and shop lists carry no price: an hour-old figure during an outage misleads nobody. */
const HOME_BENTO_UNPRICED_MAX_STALE_SEC = 60 * 60

const EMPTY_MARKETPLACE_STATS: HomeMarketplaceStats = {
  productCount: 0,
  avgCommissionPct: 0,
  productCountLabel: "0",
  avgCommissionLabel: "0 %",
}

/*
 * The Bento loaders below used to cache their "Safe" variant: a database outage was caught INSIDE `unstable_cache` and
 * its `[]` / zeros were stored and served for 60 s as if the marketplace were empty (seen on 2026-11-30 right after a
 * deploy). They now cache the loader that throws, through the last-good cache (lib/cache/last-good.ts): during an outage
 * the last good value is served for a bounded time, then the block is hidden — never an empty result passed off as
 * real, never old prices passed off as current. Same tag and TTL as before; the keys are versioned because the stored
 * shape changed.
 */
const statsLastGood = createLastGoodLoader<[], HomeMarketplaceStats>({
  name: "home_marketplace_stats",
  version: "v2",
  revalidateSec: HOME_BENTO_REVALIDATE_SEC,
  maxStaleSec: HOME_BENTO_UNPRICED_MAX_STALE_SEC,
  tags: ["home-bento"],
  load: loadHomeMarketplaceStats,
  fallback: () => EMPTY_MARKETPLACE_STATS,
})

export async function loadHomeMarketplaceStatsCached(): Promise<HomeMarketplaceStats> {
  return (await statsLastGood()).value
}

const featuredShopsLastGood = createLastGoodLoader<[number], PublicShopDirectoryEntry[]>({
  name: "home_featured_shops",
  version: "v2",
  keyParts: (limit) => [String(limit)],
  revalidateSec: HOME_BENTO_REVALIDATE_SEC,
  maxStaleSec: HOME_BENTO_UNPRICED_MAX_STALE_SEC,
  tags: ["home-bento"],
  load: (limit) => loadFeaturedShops(limit),
  fallback: () => [],
})

export async function loadFeaturedShopsCached(limit = 6): Promise<PublicShopDirectoryEntry[]> {
  return (await featuredShopsLastGood(limit)).value
}

const bestSellersBentoLastGood = createLastGoodLoader<[number], HomeProductCard[]>({
  name: "home_best_sellers_7d_bento",
  version: "v2",
  keyParts: (limit) => [String(limit)],
  revalidateSec: HOME_BENTO_REVALIDATE_SEC,
  maxStaleSec: HOME_BENTO_PRICED_MAX_STALE_SEC,
  tags: ["home-bento"],
  load: (limit) => loadHomeBestSellers7d(limit),
  fallback: () => [],
})

export async function loadHomeBestSellers7dCached(limit = 4): Promise<HomeProductCard[]> {
  return (await bestSellersBentoLastGood(limit)).value
}

const HOME_BEST_SELLERS_CACHE_VERSION = "home-best-sellers-v1"
/** 3× the 300 s bucket: an entry is never stale inside its own bucket, so no background regeneration is ever scheduled. */
const HOME_BEST_SELLERS_REVALIDATE_SEC = 900
const HOME_BEST_SELLERS_TAG = "home-best-sellers"

/**
 * Home "Tendances" widget: bucketed cache + local single-flight (see lib/home-bucket-cache.ts). It wraps the loader that
 * THROWS: an error that reaches this level is never stored (not as `[]` either), while a legitimate empty list is. Own
 * key and tag: it shares nothing with the Bento caches above. Do not call it from inside another unstable_cache.
 *
 * Known limit: only errors that reach this level are kept out of the cache. The loader itself absorbs one internal error
 * (the shop shipping-profile lookup, loadSupplierShopShippingOffersMap, logs it and returns no profile), so a PARTIAL
 * result (valid cards whose deliveryMin/deliveryMax are null) can be cached for the rest of its 300 s bucket. This widget
 * does not read those fields; the behaviour is pinned by lib/__tests__/home-best-sellers-data.test.ts.
 */
export function loadHomeBestSellers7dBucketed(limit = 3): Promise<HomeProductCard[]> {
  return loadBucketedOnce({
    loader: "home_best_sellers_7d",
    version: HOME_BEST_SELLERS_CACHE_VERSION,
    limit,
    revalidateSec: HOME_BEST_SELLERS_REVALIDATE_SEC,
    tags: [HOME_BEST_SELLERS_TAG],
    load: () => loadHomeBestSellers7d(limit),
  })
}

/** Same fallback as `loadHomeBestSellers7dSafe`, applied OUTSIDE the cache: the caller gets [] and the cache stores nothing. */
export async function loadHomeBestSellers7dBucketedSafe(limit = 3): Promise<HomeProductCard[]> {
  try {
    return await loadHomeBestSellers7dBucketed(limit)
  } catch (err) {
    console.error("[public-home] loadHomeBestSellers7d failed:", err)
    return []
  }
}

const discoverCardsLastGood = createLastGoodLoader<[], BuyerDiscoverCard[]>({
  name: "buyer_discover_cards",
  version: "v2",
  revalidateSec: HOME_BENTO_REVALIDATE_SEC,
  maxStaleSec: HOME_BENTO_PRICED_MAX_STALE_SEC,
  tags: ["home-bento"],
  load: loadBuyerDiscoverCards,
  fallback: () => [],
})

export async function loadBuyerDiscoverCardsCached(): Promise<BuyerDiscoverCard[]> {
  return (await discoverCardsLastGood()).value
}

export type { BuyerDiscoverCard, HomeMarketplaceStats, HomeProductCard, PublicShopDirectoryEntry }
