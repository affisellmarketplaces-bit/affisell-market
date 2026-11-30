"use client"

import { useEffect, useRef, useState } from "react"

import { useCardPreviewActivation } from "@/components/product/card-preview-activation"
import { GLIMPSE_STEP_MS } from "@/lib/catalog-card-glimpse"
import { cn } from "@/lib/utils"

/**
 * Real-photo glimpse — the card steps through the product's OTHER real photos, then back to the cover.
 *
 * - Zero bytes before intent: the extra <img> elements only exist while the card is the active preview.
 * - Only photos that have actually decoded are shown (a broken URL is skipped; none decoded → nothing shown).
 * - Same object-fit as the cover, on an opaque surface, so the cover never shows through the edges.
 * - Segment indicator (bottom, away from the like-heart) = a graphic, never text on the photo (Affisell photo rule);
 *   it also shows the progression of a capped touch glimpse, so no separate timer is drawn.
 */
export function CatalogCardPhotoGlimpse({
  photos,
  cardKey,
  fit = "contain",
}: {
  photos: string[]
  cardKey: string
  fit?: "contain" | "cover"
}) {
  const rootRef = useRef<HTMLDivElement>(null)
  const { active, started, markStarted, fail } = useCardPreviewActivation(rootRef, cardKey)
  const [ready, setReady] = useState<Set<number>>(() => new Set())
  const [broken, setBroken] = useState<Set<number>>(() => new Set())
  // Frame 0..n-1 = extra photos; frame n = back to the cover (overlay hidden).
  const [frame, setFrame] = useState(0)

  useEffect(() => {
    if (!active) {
      setFrame(0)
      return
    }
    if (!started) return
    const t = setInterval(() => setFrame((f) => (f + 1) % (photos.length + 1)), GLIMPSE_STEP_MS)
    return () => clearInterval(t)
  }, [active, started, photos.length])

  useEffect(() => {
    if (active && broken.size >= photos.length && photos.length > 0) fail()
  }, [active, broken, photos.length, fail])

  // Show the frame's photo if it decoded; otherwise the next decoded one; the "cover" frame hides the overlay.
  const shown = (() => {
    if (!started || frame >= photos.length) return -1
    for (let i = frame; i < photos.length; i++) if (ready.has(i) && !broken.has(i)) return i
    return -1
  })()

  return (
    <div
      ref={rootRef}
      aria-hidden
      className="pointer-events-none absolute inset-0 z-10"
      data-card-glimpse-state={active ? (started ? "playing" : "loading") : "idle"}
      data-card-glimpse-frame={active && started ? String(shown) : undefined}
    >
      {active ? (
        <>
          {photos.map((src, i) =>
            broken.has(i) ? null : (
              // eslint-disable-next-line @next/next/no-img-element -- remote seller photos, same as the card cover
              <img
                key={src}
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
                  markStarted()
                }}
                onError={() => setBroken((prev) => new Set(prev).add(i))}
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
      ) : null}
    </div>
  )
}
