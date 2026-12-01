"use client"

import Link from "next/link"
import { Heart, Sparkles } from "lucide-react"
import { useTranslations } from "next-intl"

import { FastLink } from "@/components/navigation/fast-link"
import { useIntentPrefetch } from "@/components/navigation/intent-prefetch"
import { CardPhotoPlaceholder, markCardPhotoSettled } from "@/components/product/card-photo-placeholder"
import type { MouseEvent } from "react"

import { ProductPhotoTransition } from "@/components/product/product-photo-transition"
import { handOffCardPhotoFromLink } from "@/lib/product-photo-transition"
import {
  isDisplayableListingImageUrl,
  PRODUCT_CARD_IMAGE_FALLBACK,
  pickListingCardImageUrl,
} from "@/lib/affiliate-listing-display"
import { resolveBuyerCardImageHref, isListingCardImageProxyUrl } from "@/lib/listing-card-image-shared"
import { isUsableProductImageUrl } from "@/lib/product-image-url"

import { ProductOfferBadge } from "@/components/product/product-offer-badge"
import { ProductPriceOffer } from "@/components/product/product-price-offer"
import { ProductSalesBadge } from "@/components/product/product-sales-badge"
import { Badge } from "@/components/ui/badge"
import { WishlistHeart } from "@/components/wishlist-heart"
import { formatStoreCurrencyFromCents } from "@/lib/market-config"
import {
  isKlarnaEligibleCents,
  klarnaInstallmentCents,
  MARKETPLACE_BNPL_INSTALLMENTS,
} from "@/lib/marketplace-checkout-payment-methods"
import { calcMarginCents } from "@/lib/product-card-margin"
import { cn } from "@/lib/utils"

export type ProductCardDisplayMode = "affiliate" | "customer" | "supplier"

export type ProductCardProduct = {
  title?: string
  name?: string
  image?: string
  images?: string[]
  price: number | string
  compareAt?: number | string | null
  store?: string | null
  isBestSeller?: boolean
  soldCount?: number
  marginCents?: number
  supplierPrice?: number
  commissionPct?: number
  deliveryLabel?: string
  freeShipping?: boolean
  warrantyLabel?: string | null
  warrantyMonths?: number | null
  stock?: number
  averageRating?: number
  reviewCount?: number
  isSponsored?: boolean
  sponsorPlacement?: string | null
  offerMode?: string
  minOrderQuantity?: number
  offerBadge?: { label: string; shortLabel: string; tone: string; icon: string } | null
}

/** True when a listing has enough data to paint a non-empty catalog card. */
export function isRenderableCatalogProduct(
  product: ProductCardProduct | Record<string, unknown> | null | undefined
): boolean {
  if (!product || typeof product !== "object") return false
  const o = product as Record<string, unknown>
  const title = String(o.title ?? o.name ?? "").trim()
  return title.length > 0
}

type ProductCardProps = {
  product: ProductCardProduct | Record<string, unknown>
  /** Parent decides buyer vs merchant context. Defaults to customer (RGPD-safe). */
  mode?: ProductCardDisplayMode
  href?: string
  /** First visible grid cards — eager load + high fetch priority for LCP. */
  imagePriority?: boolean
}

function coerceProduct(p: ProductCardProps["product"]) {
  const o = p as Record<string, unknown>
  const title = String(o.title ?? o.name ?? "")
  const images = o.images
  const customImages = Array.isArray(o.customImages)
    ? o.customImages.filter((u): u is string => typeof u === "string")
    : []
  const productImages = Array.isArray(images)
    ? images.filter((u): u is string => typeof u === "string")
    : []
  const picked =
    pickListingCardImageUrl(customImages, productImages) ??
    (typeof o.image === "string" && isDisplayableListingImageUrl(o.image)
      ? o.image.trim()
      : null)
  const image = picked ?? ""
  const priceRaw = o.price
  let price = Number(priceRaw)
  if (!Number.isFinite(price) && typeof o.sellingPriceCents === "number") {
    price = o.sellingPriceCents / 100
  }
  if (!Number.isFinite(price)) price = 0
  const c = o.compareAt
  const compareAt =
    c != null && c !== "" && Number.isFinite(Number(c)) ? Number(c) : null
  const store = (o.store ?? null) as string | null
  const isBestSeller = Boolean(o.isBestSeller)
  const buyerRewardBadge =
    typeof o.buyerRewardBadge === "string" && o.buyerRewardBadge.trim()
      ? o.buyerRewardBadge.trim()
      : null
  const soldRaw = o.soldCount
  const soldCount =
    typeof soldRaw === "number" && Number.isFinite(soldRaw) && soldRaw > 0 ? soldRaw : null
  const marginRaw = o.marginCents
  let marginCents =
    typeof marginRaw === "number" && Number.isFinite(marginRaw) && marginRaw > 0 ? marginRaw : null
  if (marginCents == null) {
    const supplierRaw = o.supplierPrice
    const supplierPrice =
      typeof supplierRaw === "number" && Number.isFinite(supplierRaw) ? supplierRaw : null
    marginCents = calcMarginCents(price, supplierPrice)
  }
  const commissionRaw = o.commissionPct
  const commissionPct =
    typeof commissionRaw === "number" && Number.isFinite(commissionRaw) && commissionRaw > 0
      ? Math.round(commissionRaw)
      : null
  const deliveryLabel =
    typeof o.deliveryLabel === "string" && o.deliveryLabel.trim() ? o.deliveryLabel.trim() : null
  const freeShipping = Boolean(o.freeShipping)
  const warrantyLabel =
    typeof o.warrantyLabel === "string" && o.warrantyLabel.trim()
      ? o.warrantyLabel.trim()
      : null
  const warrantyMonths =
    typeof o.warrantyMonths === "number" && Number.isFinite(o.warrantyMonths) && o.warrantyMonths > 0
      ? Math.round(o.warrantyMonths)
      : null
  const stockRaw = o.stock
  const stock =
    typeof stockRaw === "number" && Number.isFinite(stockRaw) ? stockRaw : null
  const averageRating =
    typeof o.averageRating === "number" && Number.isFinite(o.averageRating) ? o.averageRating : null
  const reviewCount =
    typeof o.reviewCount === "number" && Number.isFinite(o.reviewCount) ? o.reviewCount : null
  return {
    title,
    image,
    price,
    compareAt,
    store,
    isBestSeller,
    buyerRewardBadge,
    soldCount,
    marginCents,
    commissionPct,
    deliveryLabel,
    freeShipping,
    warrantyLabel,
    warrantyMonths,
    stock,
    averageRating,
    reviewCount,
    isSponsored: Boolean(o.isSponsored),
    sponsorPlacement:
      typeof o.sponsorPlacement === "string" && o.sponsorPlacement.trim()
        ? o.sponsorPlacement.trim()
        : null,
    offerMode: typeof o.offerMode === "string" ? o.offerMode : "STANDARD",
    minOrderQuantity:
      typeof o.minOrderQuantity === "number" ? Math.max(1, o.minOrderQuantity) : 1,
    offerBadge:
      o.offerBadge && typeof o.offerBadge === "object" ? (o.offerBadge as ProductCardProduct["offerBadge"]) : null,
  }
}

function BusinessBadges({
  mode,
  soldCount,
  marginCents,
  commissionPct,
  deliveryLabel,
}: {
  mode: "affiliate" | "supplier"
  soldCount: number | null
  marginCents: number | null
  commissionPct: number | null
  deliveryLabel: string | null
}) {
  const showMargin = mode === "affiliate"
  const marginBadge = showMargin && marginCents != null ? marginCents : null
  const hasAny =
    soldCount != null || marginBadge != null || commissionPct != null || deliveryLabel
  if (!hasAny) return null
  return (
    <ul className="mt-2 flex flex-wrap gap-1.5">
      {soldCount != null ? (
        <li>
          <span className="inline-flex rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-semibold text-amber-900 dark:bg-amber-950/60 dark:text-amber-200">
            {soldCount} vente{soldCount > 1 ? "s" : ""}
          </span>
        </li>
      ) : null}
      {marginBadge != null ? (
        <li>
          <span className="inline-flex rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-semibold text-emerald-900 dark:bg-emerald-950/60 dark:text-emerald-200">
            Marge {formatStoreCurrencyFromCents(marginBadge, { maximumFractionDigits: 2 })}
          </span>
        </li>
      ) : null}
      {commissionPct != null ? (
        <li>
          <span className="inline-flex rounded-full bg-violet-100 px-2 py-0.5 text-[10px] font-semibold text-violet-900 dark:bg-violet-950/60 dark:text-violet-200">
            Commission {commissionPct}%
          </span>
        </li>
      ) : null}
      {deliveryLabel ? (
        <li>
          <span className="inline-flex rounded-full bg-sky-100 px-2 py-0.5 text-[10px] font-semibold text-sky-900 dark:bg-sky-950/60 dark:text-sky-200">
            Delivery {deliveryLabel}
          </span>
        </li>
      ) : null}
    </ul>
  )
}

/**
 * Trust chips under a buyer-facing card. The Klarna chip mirrors checkout exactly: Stripe Checkout only offers Klarna when
 * BNPL is enabled and the cart reaches the minimum (`isKlarnaEligibleCents`), so the card only advertises it then.
 */
export function CustomerConversionBadges({
  freeShipping,
  warrantyLabel,
  warrantyMonths,
  priceCents,
}: {
  freeShipping: boolean
  warrantyLabel: string | null
  warrantyMonths: number | null
  priceCents: number
}) {
  const t = useTranslations("boutique.productCard")
  const localWarranty =
    warrantyMonths != null
      ? warrantyMonths >= 12 && warrantyMonths % 12 === 0
        ? t("warrantyYears", { count: warrantyMonths / 12 })
        : t("warrantyMonths", { count: warrantyMonths })
      : warrantyLabel
  const klarnaEligible = isKlarnaEligibleCents(priceCents)
  const klarnaLabel = klarnaEligible
    ? t("klarnaTitle", {
        count: MARKETPLACE_BNPL_INSTALLMENTS,
        amount: formatStoreCurrencyFromCents(klarnaInstallmentCents(priceCents)),
      })
    : null
  const hasAny = freeShipping || localWarranty || klarnaEligible
  if (!hasAny) return null
  return (
    <ul className="mt-1.5 flex flex-wrap gap-1 sm:mt-2 sm:gap-1.5">
      {freeShipping ? (
        <li>
          <span className="inline-flex rounded-full bg-sky-100 px-1.5 py-px text-[9px] font-semibold text-sky-900 sm:px-2 sm:py-0.5 sm:text-[10px] dark:bg-sky-950/60 dark:text-sky-200">
            {t("freeShipping")}
          </span>
        </li>
      ) : null}
      {localWarranty ? (
        <li>
          <span className="inline-flex rounded-full bg-emerald-100 px-1.5 py-px text-[9px] font-semibold text-emerald-900 sm:px-2 sm:py-0.5 sm:text-[10px] dark:bg-emerald-950/60 dark:text-emerald-200">
            {localWarranty}
          </span>
        </li>
      ) : null}
      {klarnaLabel ? (
        <li className="max-sm:hidden">
          <span
            data-testid="klarna-chip"
            title={klarnaLabel}
            className="inline-flex items-center rounded-full bg-[#FFB3C7] px-1.5 py-px text-[9px] font-bold tracking-tight text-neutral-950 sm:px-2 sm:py-0.5 sm:text-[10px]"
          >
            Klarna
            <span className="sr-only"> — {klarnaLabel}</span>
          </span>
        </li>
      ) : null}
    </ul>
  )
}

export function ProductCard({ product, mode = "customer", href: hrefProp, imagePriority = false }: ProductCardProps) {
  const o = product as Record<string, unknown>
  const p = coerceProduct(product)
  const listingRaw = o.listingId ?? o.id
  const listingId =
    typeof listingRaw === "string"
      ? listingRaw
      : listingRaw != null && listingRaw !== ""
        ? String(listingRaw)
        : ""
  const pid = o.productId
  const productIdStr =
    typeof pid === "string" ? pid : pid != null && pid !== "" ? String(pid) : ""
  const storeSlugRaw = o.storeSlug
  const storeSlug =
    typeof storeSlugRaw === "string" && storeSlugRaw.trim()
      ? storeSlugRaw.trim()
      : null
  const href =
    hrefProp ??
    (typeof o.href === "string" && o.href
      ? o.href
      : listingId && storeSlug && mode === "customer"
        ? `/shops/${encodeURIComponent(storeSlug)}/product/${encodeURIComponent(listingId)}`
        : listingId
          ? `/marketplace/${encodeURIComponent(listingId)}`
          : mode === "customer"
            ? "/#explorer"
            : "/marketplace")
  const priceN = p.price
  const compareN = p.compareAt
  const remoteImage = typeof p.image === "string" ? p.image.trim() : ""
  const src =
    mode === "customer"
      ? resolveBuyerCardImageHref(remoteImage || null, listingId)
      : remoteImage || PRODUCT_CARD_IMAGE_FALLBACK
  const reward = p.buyerRewardBadge

  const showBusiness = mode === "affiliate" || mode === "supplier"
  const showMargin = mode === "affiliate"
  const isBuyer = mode === "customer"
  const LinkComp = mode === "customer" ? FastLink : Link
  // Full product-page prefetch only on the shopper's intent (`lib/intent-prefetch.ts`); business previews: none.
  const intent = useIntentPrefetch(mode === "customer")

  /** Next source for a card photo that failed: rendition → original → remote (proxy case) → placeholder. */
  const applyImageFallback = (img: HTMLImageElement) => {
    const failed = img.src
    if (failed.endsWith(PRODUCT_CARD_IMAGE_FALLBACK)) return
    // A card-size rendition the source CDN refused → the original photo (`lib/catalog-image-rendition.ts`).
    const original = typeof o.imageOriginal === "string" ? o.imageOriginal.trim() : ""
    if (original && failed !== original && !img.dataset.renditionFallback) {
      img.dataset.renditionFallback = "1"
      img.src = original
      return
    }
    if (
      remoteImage &&
      isUsableProductImageUrl(remoteImage) &&
      failed !== remoteImage &&
      (isListingCardImageProxyUrl(failed) || failed.endsWith("/placeholder.png"))
    ) {
      img.src = remoteImage
      return
    }
    img.src = PRODUCT_CARD_IMAGE_FALLBACK
  }

  /**
   * A server-rendered <img> can fail BEFORE React hydrates: its `error` event is then lost and the card kept a broken
   * image (measured in the perf bench). On mount, an image that already finished as broken gets the same fallback.
   * `currentSrc` is empty for a lazy image that has not been requested yet, so those are left alone.
   */
  const recoverImageFailedBeforeHydration = (img: HTMLImageElement | null) => {
    if (img && img.complete && img.naturalWidth === 0 && img.currentSrc) applyImageFallback(img)
    // Same for a photo that already LOADED before hydration: its blur-up placeholder must still be hidden.
    else if (img && img.complete && img.naturalWidth > 0) markCardPhotoSettled(img)
  }
  const placeholder =
    mode === "customer" && typeof o.imagePlaceholder === "string" ? o.imagePlaceholder : null

  // Ghost guard: never leave an empty grid slot (no title → invisible article).
  if (!p.title.trim()) return null

  return (
    <LinkComp
      href={href}
      ref={intent.ref}
      prefetch={intent.prefetch}
      {...intent.handlers}
      onClick={
        isBuyer
          ? // Hand the photo on screen to the product page (card → page transition, no blank hero).
            (e: MouseEvent<HTMLAnchorElement>) => handOffCardPhotoFromLink(e.currentTarget, listingId)
          : undefined
      }
      className={cn(
        "affisell-product-card-surface group flex h-full w-full touch-manipulation flex-col rounded-[1.35rem] border outline-none ring-offset-2 backdrop-blur-sm transition-[transform,box-shadow,border-color] duration-200 active:scale-[0.99] sm:rounded-3xl",
        isBuyer ? "p-1 sm:p-1.5" : "p-1.5 sm:p-2",
        "affisell-inp-tap border-[color:var(--affisell-premium-border)] shadow-[var(--affisell-premium-shadow-soft)]",
        "hover:border-violet-200/80 hover:shadow-[var(--affisell-premium-shadow-float)] focus-visible:ring-2 focus-visible:ring-violet-500 dark:hover:border-violet-800/60"
      )}
      data-product-card-mode={mode}
      data-show-business-data={showBusiness ? "true" : "false"}
    >
      <div
        className={cn(
          "affisell-product-media relative w-full overflow-hidden rounded-[1.1rem] border border-white/50 bg-gradient-to-br from-violet-50/50 via-white to-sky-50/35 sm:rounded-2xl dark:border-zinc-800/80 dark:from-violet-950/25 dark:via-zinc-950/80 dark:to-teal-950/15",
          isBuyer ? "affisell-product-media--buyer aspect-square" : "aspect-[4/3]"
        )}
      >
        {/* Photo rule: nothing written sits on the product photo — badges live in the info area below.
            Only the like-heart (a control) stays on the photo, top-right. */}
        <div className="pointer-events-auto absolute right-2 top-2 z-20 shrink-0">
          {productIdStr ? (
            <WishlistHeart productId={productIdStr} className="relative" />
          ) : (
            <span className="flex size-8 items-center justify-center rounded-full bg-white/90 shadow-sm backdrop-blur">
              <Heart className="h-4 w-4 text-gray-700" aria-hidden />
            </span>
          )}
        </div>
        <CardPhotoPlaceholder src={placeholder} priority={imagePriority} />
        <ProductPhotoTransition listingId={isBuyer ? listingId : null}>
        {/* eslint-disable-next-line @next/next/no-img-element -- remote URLs + placeholder */}
        <img
          src={src}
          alt={p.title}
          width={isBuyer ? 400 : 300}
          height={isBuyer ? 400 : 225}
          className={cn(
            "pointer-events-none absolute inset-0 h-full w-full select-none object-contain transition-transform duration-300",
            isBuyer
              ? "affisell-product-media-img--buyer group-hover:scale-[1.05]"
              : "p-1 group-hover:scale-[1.02] sm:p-4"
          )}
          loading={imagePriority ? "eager" : "lazy"}
          fetchPriority={imagePriority ? "high" : "low"}
          decoding="async"
          draggable={false}
          onError={(e) => applyImageFallback(e.currentTarget)}
          onLoad={(e) => markCardPhotoSettled(e.currentTarget)}
          ref={recoverImageFailedBeforeHydration}
        />
        </ProductPhotoTransition>
      </div>

      <div className="mt-1.5 px-0.5 pb-0.5 sm:mt-3 sm:px-1 sm:pb-1">
        {p.offerBadge || (!showBusiness && p.soldCount != null) || p.isSponsored || p.isBestSeller ? (
          <div className="mb-1.5 flex flex-wrap items-center gap-1">
            {p.offerBadge ? <ProductOfferBadge badge={p.offerBadge} variant="inline" /> : null}
            {!showBusiness && p.soldCount != null ? <ProductSalesBadge count={p.soldCount} variant="inline" /> : null}
            {p.isSponsored ? (
              <Badge className="gap-1 rounded-full border-0 bg-gradient-to-r from-violet-600 to-cyan-500 px-1.5 py-0.5 text-[9px] font-bold text-white hover:from-violet-500 hover:to-cyan-400 sm:px-2 sm:text-[10px]">
                <Sparkles className="size-3" aria-hidden />
                Promote
              </Badge>
            ) : p.isBestSeller ? (
              <Badge className="rounded-full bg-amber-500 px-1.5 py-0.5 text-[9px] font-bold text-white hover:bg-amber-500 sm:px-2 sm:text-[10px]">
                Best Seller
              </Badge>
            ) : null}
          </div>
        ) : null}
        <h3 className="line-clamp-2 min-h-[2.1rem] text-[12px] font-semibold leading-snug text-gray-900 sm:min-h-[2.5rem] sm:text-sm dark:text-zinc-100">
          {p.title}
        </h3>
        {reward ? (
          <p className="mt-1">
            <span className="inline-flex rounded-full bg-teal-100 px-1.5 py-0.5 text-[9px] font-semibold text-teal-900 sm:px-2 sm:text-[10px]">
              {reward}
            </span>
          </p>
        ) : null}
        <div className="mt-1.5">
          <ProductPriceOffer
            price={priceN}
            compareAt={compareN}
            layout="card"
            offerMode={p.offerMode}
          />
        </div>
        {p.offerMode === "WHOLESALE_ONLY" && p.minOrderQuantity > 1 ? (
          <p className="mt-1 text-[10px] font-semibold text-indigo-700 dark:text-indigo-300">
            MOQ {p.minOrderQuantity} unités
          </p>
        ) : null}

        {showBusiness ? (
          <>
            <BusinessBadges
              mode={showMargin ? "affiliate" : "supplier"}
              soldCount={p.soldCount}
              marginCents={p.marginCents}
              commissionPct={p.commissionPct}
              deliveryLabel={p.deliveryLabel}
            />
            {p.store ? (
              <p className="mt-1 text-xs text-gray-500 dark:text-zinc-400">Supplier · {p.store}</p>
            ) : null}
          </>
        ) : (
          <CustomerConversionBadges
            freeShipping={p.freeShipping}
            warrantyLabel={p.warrantyLabel}
            warrantyMonths={p.warrantyMonths}
            priceCents={Math.round(priceN * 100)}
          />
        )}
      </div>
    </LinkComp>
  )
}
