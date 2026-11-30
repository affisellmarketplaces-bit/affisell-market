"use client"

import { useEffect, useState } from "react"

import { GLIMPSE_STEP_MS } from "@/lib/catalog-card-glimpse"
import { cn } from "@/lib/utils"

/**
 * Real-photo layer of a living card (see `catalog-card-living-preview.tsx`, which owns activation and the media
 * choice). Steps through the product's OTHER real photos, then back to the cover.
 *
 * - Mounted only while the card is the active preview: zero bytes before intent.
 * - Photos are requested ONE AT A TIME (the next only once the previous has loaded or failed): on a slow link the
 *   first photo arrives ~3× sooner than with three parallel downloads, and leaving early costs one photo, not three.
 * - Only photos that have actually decoded are shown; a broken URL is skipped; none at all → `onAllBroken`.
 * - Same object-fit as the cover, on an opaque surface, so the cover never shows through the edges.
 * - Segment indicator (bottom, away from the like-heart) = a graphic, never text on the photo (Affisell photo rule);
 *   it also shows the progression of a capped touch glimpse, so no separate timer is drawn.
 */
export function CatalogCardPhotoLayer({
  photos,
  started,
  onStarted,
  onAllBroken,
  fit = "contain",
}: {
  photos: string[]
  started: boolean
  onStarted: () => void
  onAllBroken: () => void
  fit?: "contain" | "cover"
}) {
  const [ready, setReady] = useState<ReadonlySet<number>>(() => new Set())
  const [broken, setBroken] = useState<ReadonlySet<number>>(() => new Set())
  /** Highest photo index allowed to download (sequential loading). */
  const [loadUpTo, setLoadUpTo] = useState(0)
  // Frame 0..n-1 = extra photos; frame n = back to the cover (overlay hidden).
  const [frame, setFrame] = useState(0)

  useEffect(() => {
    if (!started) return
    const t = setInterval(() => setFrame((f) => (f + 1) % (photos.length + 1)), GLIMPSE_STEP_MS)
    return () => clearInterval(t)
  }, [started, photos.length])

  useEffect(() => {
    if (photos.length > 0 && broken.size >= photos.length) onAllBroken()
  }, [broken, photos.length, onAllBroken])

  const shown = (() => {
    if (!started || frame >= photos.length) return -1
    for (let i = frame; i < photos.length; i++) if (ready.has(i)) return i
    return -1
  })()

  return (
    <>
      <span hidden data-card-glimpse-frame={started ? String(shown) : undefined} />
      {photos.map((src, i) =>
        i > loadUpTo || broken.has(i) ? null : (
          // eslint-disable-next-line @next/next/no-img-element -- remote seller photos, same as the card cover
          <img
            key={src}
            ref={abortImageOnDetach}
            src={src}
            alt=""
            decoding="async"
            loading="eager"
            draggable={false}
            className={cn(
              "absolute inset-0 h-full w-full bg-white transition-opacity duration-300 dark:bg-zinc-950",
              fit === "cover" ? "object-cover" : "object-contain",
              shown === i ? "opacity-100" : "opacity-0"
            )}
            onLoad={() => {
              setReady((prev) => new Set(prev).add(i))
              setLoadUpTo((n) => Math.max(n, i + 1))
              onStarted()
            }}
            onError={() => {
              setBroken((prev) => new Set(prev).add(i))
              setLoadUpTo((n) => Math.max(n, i + 1))
            }}
          />
        )
      )}
      {started ? (
        <span className="absolute inset-x-3 bottom-2 flex gap-1" data-glimpse-segments>
          {Array.from({ length: photos.length + 1 }, (_, i) => (
            <span
              key={i}
              className={cn(
                "h-0.5 flex-1 rounded-full transition-colors duration-300",
                (i === photos.length ? frame === photos.length : shown === i)
                  ? "bg-brand"
                  : "bg-zinc-900/15 dark:bg-white/25"
              )}
            />
          ))}
        </span>
      ) : null}
    </>
  )
}

/** A detached <img> keeps downloading; dropping its source cancels the request when the preview stops. */
function abortImageOnDetach(el: HTMLImageElement | null) {
  if (!el) return
  return () => {
    if (!el.complete) el.removeAttribute("src")
  }
}
