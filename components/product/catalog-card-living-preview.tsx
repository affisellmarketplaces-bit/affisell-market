"use client"

import { useCallback, useEffect, useRef, useState } from "react"

import { currentPreviewPreferences, useCardPreviewActivation } from "@/components/product/card-preview-activation"
import { CatalogCardPhotoLayer } from "@/components/product/catalog-card-photo-glimpse"
import { CatalogCardVideoLayer } from "@/components/product/catalog-card-video-preview"
import type { CatalogCardVideo } from "@/lib/catalog-card-video"
import { prefersVideoMedium } from "@/lib/catalog-card-video-coordinator"

type Medium = "video" | "photos"

/**
 * One living preview per card — owns activation (`useCardPreviewActivation`) and picks the medium WHEN it activates:
 *
 *   video   if the card has one, it has not failed on this page, and the link can carry it (4g / unknown, no Save-Data);
 *   photos  otherwise, when the card has other real photos — also the fallback when the video errors or, on touch,
 *           shows nothing within the start timeout (it will not be retried on this page);
 *   none    else: the card stays a photo, and it yields the "active" slot immediately.
 *
 * Absolute overlay inside the card's fixed-ratio media box (zero layout shift); aria-hidden (decorative).
 */
export function CatalogCardLivingPreview({
  video,
  photos,
  cardKey,
}: {
  video: CatalogCardVideo | null
  photos: string[]
  cardKey: string
}) {
  const rootRef = useRef<HTMLDivElement>(null)
  const [videoBroken, setVideoBroken] = useState(false)
  const [medium, setMedium] = useState<Medium | null>(null)
  const mediumRef = useRef<Medium | null>(null)
  mediumRef.current = medium

  const hasVideo = Boolean(video) && !videoBroken
  const onStartTimeout = useCallback(() => {
    if (mediumRef.current === "video") setVideoBroken(true)
  }, [])
  const activation = useCardPreviewActivation(rootRef, cardKey, { priority: hasVideo ? 2 : 1, onStartTimeout })
  const { active, isDwell, started, markStarted, fail, skip } = activation

  useEffect(() => {
    if (!active) {
      setMedium(null)
      return
    }
    const videoOk = hasVideo && prefersVideoMedium(currentPreviewPreferences())
    const next: Medium | null = videoOk ? "video" : photos.length > 0 ? "photos" : null
    setMedium(next)
    // No medium fits (e.g. a video-only card on a 3g-class link): yield the slot at once so a neighbour can preview.
    if (next === null) skip()
    // The medium is chosen once per activation (a network change mid-preview does not swap it).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active])

  const onVideoError = useCallback(() => {
    setVideoBroken(true)
    if (photos.length > 0) setMedium("photos")
    else fail()
  }, [photos.length, fail])

  const state = active ? (started ? "playing" : "loading") : "idle"
  return (
    <div
      ref={rootRef}
      aria-hidden
      className="pointer-events-none absolute inset-0 z-10"
      data-card-preview-medium={medium ?? undefined}
      data-card-video-source={video?.source}
      data-card-video-state={video ? (medium === "video" ? state : videoBroken ? "fallback" : "idle") : undefined}
      data-card-glimpse-state={photos.length > 0 ? (medium === "photos" ? state : "idle") : undefined}
    >
      {active && medium === "video" && video ? (
        <CatalogCardVideoLayer
          video={video}
          started={started}
          showTimer={isDwell}
          onStarted={markStarted}
          onError={onVideoError}
        />
      ) : null}
      {active && medium === "photos" ? (
        <CatalogCardPhotoLayer photos={photos} started={started} onStarted={markStarted} onAllBroken={fail} />
      ) : null}
    </div>
  )
}
