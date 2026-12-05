import type { AbstractIntlMessages } from "next-intl"

import { isMerchantPublicPlatformPath } from "@/lib/custom-domain-path"

export const DEDICATED_SHOP_BASE_KEYS = [
  "storefront",
  "boutique",
  "shops",
  "discovery",
  "cart",
  "errors",
  "auth",
  "PublicNav",
  "footer",
  "cookieBanner",
  "legion",
  "ghostCheckout",
  "CommandK",
  /**
   * One-tap buy feedback (`useBuyNowWithIdentity` → `BuyNowNotice`): read on every shop surface that can buy —
   * product page, storefront grid cards. Missing here, next-intl printed the KEY ("checkoutErrors.dismiss") as the
   * close button's accessible name and as the refusal message on merchant domains (≈0.5 KB).
   */
  "checkoutErrors",
] as const

export const DEDICATED_SHOP_PDP_KEYS = [
  "Product",
  "product",
  "wishlist",
  "Breadcrumb",
  "checkout",
  "reviews",
  "marketplace",
  "pdpTrust",
] as const

/** Cart + `/success` client components read `marketplace.*` (checkout region notes) and `success.*` (confirmation + hub). */
export const DEDICATED_SHOP_BUYER_FLOW_KEYS = ["success", "marketplace"] as const

/** Public support/legal pages served on a store host: the contact form is a client component (`contact.form`). */
export const DEDICATED_SHOP_PUBLIC_PLATFORM_KEYS = ["contact", "legal"] as const

export const DEDICATED_SUPPLIER_KEYS = ["errors", "cookieBanner", "CommandK"] as const

function omitStorefrontBrandStudio(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value
  const { brandStudio: _omit, ...buyerFacing } = value as Record<string, unknown>
  return buyerFacing
}

/** Pick top-level namespaces for `NextIntlClientProvider` (server bundle stays full). */
export function pickClientMessages(
  full: AbstractIntlMessages,
  topLevelKeys: readonly string[]
): AbstractIntlMessages {
  const out: AbstractIntlMessages = {}
  for (const key of topLevelKeys) {
    const value = full[key]
    if (value === undefined) continue
    out[key] = (
      key === "storefront" ? omitStorefrontBrandStudio(value) : value
    ) as AbstractIntlMessages[string]
  }
  return out
}

function isDedicatedShopPdpPath(pathname: string): boolean {
  return /^\/shops\/[^/]+\/product\/[^/]+/.test(pathname)
}

function isDedicatedShopBuyerFlowPath(pathname: string): boolean {
  return ["/success", "/cart"].some((p) => pathname === p || pathname.startsWith(`${p}/`))
}

function isDedicatedShopPublicPlatformPath(pathname: string): boolean {
  return isMerchantPublicPlatformPath(pathname)
}

function isDedicatedSupplierPath(pathname: string): boolean {
  return /^\/store\/supplier\/[^/]+/.test(pathname)
}

/** Slim client i18n on custom-domain storefronts — ~80% smaller RSC payload vs full bundle. */
export function slimClientMessagesForDedicatedStorefront(
  full: AbstractIntlMessages,
  pathname: string
): AbstractIntlMessages {
  const path = pathname.split("?")[0]?.trim() || "/"

  if (isDedicatedSupplierPath(path)) {
    return pickClientMessages(full, DEDICATED_SUPPLIER_KEYS)
  }

  const keys = isDedicatedShopPdpPath(path)
    ? [...DEDICATED_SHOP_BASE_KEYS, ...DEDICATED_SHOP_PDP_KEYS]
    : isDedicatedShopBuyerFlowPath(path)
      ? [...DEDICATED_SHOP_BASE_KEYS, ...DEDICATED_SHOP_BUYER_FLOW_KEYS]
      : isDedicatedShopPublicPlatformPath(path)
        ? [...DEDICATED_SHOP_BASE_KEYS, ...DEDICATED_SHOP_PUBLIC_PLATFORM_KEYS]
        : [...DEDICATED_SHOP_BASE_KEYS]

  return pickClientMessages(full, keys)
}
