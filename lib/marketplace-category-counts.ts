import type { PrismaClient } from "@prisma/client"

import { buildCategoryScopeProductFilter } from "@/lib/marketplace-category-product-filter"
import { buyerListedAffiliateProductWhere, buyerMarketplaceProductWhere } from "@/lib/marketplace-buyer-product-filter"
import { withDiscoveryExclusion } from "@/lib/commerce/discovery-listing-where"

/** Count affiliate marketplace listings whose product matches a category subtree. */
export async function countListedProductsInCategoryScope(
  client: PrismaClient,
  scopeRootId: string
): Promise<number> {
  const categoryScope = await buildCategoryScopeProductFilter(client, scopeRootId)
  return client.affiliateProduct.count({
    where: withDiscoveryExclusion({
      ...buyerListedAffiliateProductWhere,
      product: {
        ...buyerMarketplaceProductWhere,
        ...categoryScope,
      },
    }),
  })
}
