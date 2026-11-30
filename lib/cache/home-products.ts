import { createLastGoodLoader } from "@/lib/cache/last-good"
import { fetchMarketplaceListingsForHome } from "@/lib/marketplace-listings-query"

type HomeListings = Awaited<ReturnType<typeof fetchMarketplaceListingsForHome>>

/**
 * Prices and stock are on these cards: during an outage the last good list is shown for at most 15 minutes, then the
 * section is hidden (the shell falls back to its empty catalogue) rather than advertising old prices. The product page
 * and the checkout always re-read the live price.
 */
export const HOME_LISTINGS_MAX_STALE_SEC = 15 * 60

const loadHomeListingsLastGood = createLastGoodLoader<[], HomeListings>({
  name: "home_listings",
  version: "v3",
  revalidateSec: 60,
  maxStaleSec: HOME_LISTINGS_MAX_STALE_SEC,
  tags: ["products", "home"],
  load: () => fetchMarketplaceListingsForHome(new URLSearchParams()),
  fallback: () => [] as unknown as HomeListings,
})

export class HomeListingsUnavailableError extends Error {
  constructor(readonly state: "expired" | "unavailable") {
    super(`home_listings_${state}`)
    this.name = "HomeListingsUnavailableError"
  }
}

/**
 * Cross-request cache for buyer home listings — exact same query as the legacy path. Throws when no acceptable entry
 * exists, so `loadHomeMarketplaceShellSafe` takes its existing degraded path (logged once, empty catalogue) instead of
 * caching or showing an empty or outdated list as if it were current.
 */
export async function getCachedHomeProducts(): Promise<HomeListings> {
  const r = await loadHomeListingsLastGood()
  if (r.state === "expired" || r.state === "unavailable") throw new HomeListingsUnavailableError(r.state)
  return r.value
}
