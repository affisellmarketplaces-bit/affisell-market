import type { Metadata } from "next"
import { getTranslations } from "next-intl/server"

import { StorefrontStaticPageView } from "@/components/storefront/storefront-static-page-view"
import { resolveStoreStaticPage } from "@/lib/storefront-static-page-route"
import { pickMetaDescription } from "@/lib/seo-meta-description"

export const revalidate = 60

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>
}): Promise<Metadata> {
  const { slug } = await params
  const { store, page } = await resolveStoreStaticPage(slug, "returns")
  const t = await getTranslations("storefront.staticPages")
  const title = page.title?.trim() || t("defaults.returns.title", { name: store.name })
  const description = pickMetaDescription(page.body, t("defaults.returns.body", { name: store.name }))
  return {
    title: `${title} · ${store.name}`,
    description,
    robots: { index: true, follow: true },
  }
}

export default async function ShopReturnsPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params
  const ctx = await resolveStoreStaticPage(slug, "returns")

  return (
    <StorefrontStaticPageView
      storeName={ctx.store.name}
      kind="returns"
      page={ctx.page}
      shopHomePath={ctx.shopHomePath}
      enabledKinds={ctx.enabledKinds}
    />
  )
}
