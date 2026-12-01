"use client"

import { useEffect, useRef } from "react"

/**
 * Blur-up: the SAME product photo at 50 px (`imagePlaceholder`, `lib/catalog-image-rendition.ts`), shown blurred in the
 * card frame while the sharp photo loads, then hidden. It sits UNDER the card photo (rendered just before it, same box,
 * same `object-contain` geometry) so the sharp photo simply paints over it; it is hidden as soon as that photo has
 * loaded or failed (transparent PNGs must not show a blur through), via `markCardPhotoSettled`.
 *
 * - Decorative only: `alt=""` + `aria-hidden`; never a generated, recoloured or stock image.
 * - Data Saver: removed before it is requested when the browser says `saveData` (the only extra bytes this adds).
 * - Reduced motion: no fade, it just disappears.
 * - Buyer frame only: it takes the buyer photo's padding/geometry (`affisell-product-media-img--buyer`).
 * - A placeholder that fails to load hides itself (no broken-image icon).
 */
export function CardPhotoPlaceholder({ src, priority = false }: { src: string | null | undefined; priority?: boolean }) {
  const ref = useRef<HTMLImageElement | null>(null)
  useEffect(() => {
    const img = ref.current
    if (!img) return
    const conn = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection
    if (conn?.saveData === true && !img.complete) {
      img.removeAttribute("src")
      img.dataset.settled = "1"
    }
  }, [])
  const url = typeof src === "string" ? src.trim() : ""
  if (!url) return null
  return (
    // eslint-disable-next-line @next/next/no-img-element -- 50 px source-CDN rendition, decorative
    <img
      ref={ref}
      src={url}
      alt=""
      aria-hidden
      data-card-photo-placeholder=""
      width={50}
      height={50}
      loading={priority ? "eager" : "lazy"}
      decoding="async"
      draggable={false}
      className="affisell-card-photo-placeholder affisell-product-media-img--buyer pointer-events-none absolute inset-0 h-full w-full select-none object-contain"
      onError={(e) => {
        e.currentTarget.dataset.settled = "1"
      }}
    />
  )
}

/** Hide the placeholder that precedes this card photo (call on the photo's load/error, and on mount if already done). */
export function markCardPhotoSettled(img: HTMLImageElement | null | undefined) {
  const prev = img?.previousElementSibling
  if (prev instanceof HTMLImageElement && prev.hasAttribute("data-card-photo-placeholder")) {
    prev.dataset.settled = "1"
  }
}
