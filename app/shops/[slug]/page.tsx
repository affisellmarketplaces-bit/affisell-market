import type { Metadata } from "next"
import { headers } from "next/headers"
import { notFound } from "next/navigation"
import { getTranslations } from "next-intl/server"

import { StorefrontHomeSections } from "@/components/storefront/storefront-home-sections"
import {
  filterShopProductsByCategory,
  groupShopProductsByCategory,
} from "@/lib/shop-storefront-categories"
import {
  loadAffiliateShopProductsForUserCached,
  loadAffiliateShopStoreCached,
  loadAffiliateStorefrontTrustCached,
} from "@/lib/shop-storefront-cache"
import { isCustomDomainHeaders } from "@/lib/storefront-request-headers"
import { pickMetaDescription } from "@/lib/seo-meta-description"
import {
  e2eFlashSaleShopFixture,
  shouldUseE2eStorefrontFlashSaleFixtures,
} from "@/lib/e2e-storefront-flash-sale-fixtures"

export const revalidate = 60

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>
}): Promise<Metadata> {
  const { slug } = await params
  const store = await loadAffiliateShopStoreCached(slug)
  const t = await getTranslations("shops")
  const tDiscovery = await getTranslations("discovery")
  if (!store) return { title: t("title") }
  const niche = tDiscovery(`niches.${store.nicheLabel}`)
  return {
    title: t("storeMetaTitle", { name: store.name, niche }),
    // `?? fallback` never applied to a cleared description ("" is not nullish): the page shipped an empty snippet.
    description: pickMetaDescription(store.description, t("storeMetaDescription", { name: store.name, niche })),
    robots: { index: true, follow: true },
  }
}

export default async function ShopSlugPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>
  searchParams: Promise<{ cat?: string; e2eFlashSale?: string }>
}) {
  const { slug } = await params
  const { cat, e2eFlashSale } = await searchParams
  const hdrs = await headers()
  const isDedicatedHost = isCustomDomainHeaders(hdrs)

  const useE2eFlashSale = shouldUseE2eStorefrontFlashSaleFixtures({ e2eFlashSale })

  const [storeFront, trust, products] = useE2eFlashSale
    ? (() => {
        const fixture = e2eFlashSaleShopFixture()
        return [fixture.store, null, fixture.products] as const
      })()
    : await (async () => {
        const store = await loadAffiliateShopStoreCached(slug)
        if (!store) return [null, null, []] as const
        const [trustRow, productRows] = await Promise.all([
          loadAffiliateStorefrontTrustCached(slug),
          loadAffiliateShopProductsForUserCached(store.userId, slug),
        ])
        return [store, trustRow, productRows] as const
      })()
  if (!storeFront) notFound()

  const categories = groupShopProductsByCategory(products)
  const activeCategory =
    typeof cat === "string" && cat.length > 0
      ? categories.find((c) => c.slug === cat) ?? null
      : null
  const visibleProducts = filterShopProductsByCategory(products, activeCategory?.id ?? null)

  return (
    <StorefrontHomeSections
      store={storeFront}
      trust={trust}
      slug={slug}
      products={visibleProducts}
      catalogProducts={products}
      activeCategoryLabel={activeCategory?.name ?? null}
      isDedicatedHost={isDedicatedHost}
    />
  )
}
