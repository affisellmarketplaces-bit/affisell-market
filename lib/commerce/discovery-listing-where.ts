import type { Prisma } from "@prisma/client"

/**
 * Discovery surfaces vs direct access — the ONE seam that removes not-payable listings from the places where a shopper
 * DISCOVERS products (home rails, catalogue, search, categories and their counts, creator / reseller storefront grids,
 * Pulse, cross-sell, the shopping agent's search), while the product page itself stays reachable by its direct link
 * (founder decision 2026-12-02: "Momentanément indisponible" on the page, never a 404).
 *
 * Why a wrapper and not a new clause inside `buyerListedAffiliateProductWhere`:
 *   - that constant is ALSO the product page, cart, checkout, wishlist and sitemap filter — adding the exclusion there
 *     would turn every direct link into a 404;
 *   - most call sites spread it and then override `product:` (category, price…); an exclusion nested under `product`
 *     would be silently dropped. `AND: [where, exclusion]` cannot be overridden by the caller's own keys.
 *
 * WHO decides what is "not payable": NOT this file. The predicate is contract C1 (sessions A + D,
 * docs/design/COMMERCE-CONTRACTS-2026-12.md): a Prisma `ProductWhereInput` matching the products whose payment the
 * checkout gate would refuse (today: AutoDS products while the `autods` purchase channel is closed). Until it is
 * delivered, `discoveryExclusion()` returns null and every wrapped query is the SAME object as before (identity —
 * tested), so wiring the call sites now changes nothing at runtime.
 */

/** Returns the products to hide from discovery, or null (nothing hidden). Server-only, env-based. */
export type DiscoveryExclusionProvider = () => Prisma.ProductWhereInput | null

/**
 * C1 ACTIVATION = replace this default by the C1 predicate (one import, one line), e.g.
 *   `let provider: DiscoveryExclusionProvider = () => unpurchasableProductWhere(process.env)`
 * Deliberately not a side-effect registration from another module: an import order must never decide whether a
 * closed channel is hidden.
 */
let provider: DiscoveryExclusionProvider = () => null

/** Test seam only. Returns the previous provider so a test can restore it. */
export function setDiscoveryExclusionProvider(next: DiscoveryExclusionProvider): DiscoveryExclusionProvider {
  const prev = provider
  provider = next
  return prev
}

/**
 * The current exclusion. Fail-OPEN for discovery on purpose: a provider that throws hides nothing (a listing then shows
 * as before and the product page / checkout gate still refuse to take money) — hiding the whole catalogue because a
 * flag could not be read would be worse than showing one card whose page says "temporarily unavailable".
 */
export function discoveryExclusion(): Prisma.ProductWhereInput | null {
  try {
    const where = provider()
    return where && Object.keys(where).length > 0 ? where : null
  } catch (e) {
    console.warn("[discovery-exclusion]", { result: "provider_failed", error: e instanceof Error ? e.name : "unknown" })
    return null
  }
}

/**
 * Wrap the FINAL `where` of a discovery query (after the call site has added its own filters). Identity when there is
 * nothing to exclude, so today's queries, cache keys and query plans are unchanged.
 */
export function withDiscoveryExclusion(
  where: Prisma.AffiliateProductWhereInput,
  exclusion: Prisma.ProductWhereInput | null = discoveryExclusion()
): Prisma.AffiliateProductWhereInput {
  if (!exclusion) return where
  return { AND: [where, { NOT: { product: exclusion } }] }
}

/** Same seam for queries that start from `Product` (e.g. category counts, Pulse product feeds). */
export function withDiscoveryProductExclusion(
  where: Prisma.ProductWhereInput,
  exclusion: Prisma.ProductWhereInput | null = discoveryExclusion()
): Prisma.ProductWhereInput {
  if (!exclusion) return where
  return { AND: [where, { NOT: exclusion }] }
}
