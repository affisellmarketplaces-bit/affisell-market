"use client"

import { CardPhotoPlaceholder, markCardPhotoSettled } from "@/components/product/card-photo-placeholder"
import { ProductPhotoTransition } from "@/components/product/product-photo-transition"
import { PRODUCT_CARD_IMAGE_FALLBACK } from "@/lib/affiliate-listing-display"

type Props = {
  src: string
  alt: string
  /** First visible grid cards — eager + high priority for LCP. */
  priority?: boolean
  /** Raw gallery URL (e.g. base64) when card `src` is the listing thumbnail proxy. */
  fallbackSrc?: string | null
  /** Buyer home grid uses square hero frame (matches ProductCard customer mode). */
  variant?: "buyer" | "legacy"
  /** 50 px rendition of the same photo, shown blurred until the photo loads (`card-photo-placeholder.tsx`). */
  placeholderSrc?: string | null
  /** Listing shown: names the photo for the card → product page transition. */
  transitionListingId?: string | null
}

/** Grid card image with CDN-safe referrer + lightweight fallback on load error. */
export function CatalogCardImage({
  src,
  alt,
  priority = false,
  fallbackSrc,
  variant = "buyer",
  placeholderSrc,
  transitionListingId,
}: Props) {
  const isBuyer = variant === "buyer"
  const applyFallback = (img: HTMLImageElement) => {
    const failed = img.src
    if (failed.endsWith(PRODUCT_CARD_IMAGE_FALLBACK)) return
    const fb = fallbackSrc?.trim()
    if (fb && failed !== fb) {
      img.src = fb
      return
    }
    img.src = PRODUCT_CARD_IMAGE_FALLBACK
  }
  return (
    <>
    {isBuyer ? <CardPhotoPlaceholder src={placeholderSrc} priority={priority} /> : null}
    <ProductPhotoTransition listingId={isBuyer ? transitionListingId : null}>
    {/* eslint-disable-next-line @next/next/no-img-element */}
    <img
      src={src || PRODUCT_CARD_IMAGE_FALLBACK}
      alt={alt}
      width={isBuyer ? 400 : 300}
      height={isBuyer ? 400 : 225}
      className={
        isBuyer
          ? "affisell-product-media-img--buyer pointer-events-none absolute inset-0 z-[1] h-full w-full select-none object-contain transition-transform duration-300 group-hover:scale-[1.05]"
          : "pointer-events-none absolute inset-0 h-full w-full select-none object-contain p-1 sm:p-4"
      }
      loading={priority ? "eager" : "lazy"}
      fetchPriority={priority ? "high" : "auto"}
      decoding={priority ? "sync" : "async"}
      sizes={isBuyer ? "(max-width: 768px) 50vw, 25vw" : undefined}
      draggable={false}
      onError={(e) => applyFallback(e.currentTarget)}
      onLoad={(e) => markCardPhotoSettled(e.currentTarget)}
      // A server-rendered image that failed (or loaded) before hydration lost its event: recover it on mount.
      ref={(img) => {
        if (img && img.complete && img.naturalWidth === 0 && img.currentSrc) applyFallback(img)
        else if (img && img.complete && img.naturalWidth > 0) markCardPhotoSettled(img)
      }}
    />
    </ProductPhotoTransition>
    </>
  )
}
