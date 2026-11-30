"use client"

import { useTranslations } from "next-intl"

import { GlimpseTimer } from "@/components/product/card-preview-activation"
import type { CatalogCardVideo } from "@/lib/catalog-card-video"
import { cn } from "@/lib/utils"

/**
 * Removing a <video> from the DOM does NOT stop its download (measured: 2.4 MB at pointer-leave, 4.5 MB 2.5 s later).
 * Detaching the source and calling load() aborts the request. React 19 ref cleanup runs when the element unmounts.
 */
function abortOnDetach(el: HTMLVideoElement | null) {
  if (!el) return
  return () => {
    try {
      el.pause()
      el.removeAttribute("src")
      el.load()
    } catch {
      /* element already gone — nothing left to abort */
    }
  }
}

/**
 * Video layer of a living card (see `catalog-card-living-preview.tsx`, which owns activation and the media choice).
 * - Mounted only while the card is the active preview: zero bytes before intent.
 * - Fades in on `playing` only (no black frame); the cover photo underneath stays the LCP element and the fallback.
 * - Decorative (aria-hidden on the parent): the card text + the chip carry the meaning.
 */
export function CatalogCardVideoLayer({
  video,
  started,
  showTimer,
  onStarted,
  onError,
}: {
  video: CatalogCardVideo
  started: boolean
  showTimer: boolean
  onStarted: () => void
  onError: () => void
}) {
  return (
    <>
      <video
        ref={abortOnDetach}
        src={video.url}
        muted
        playsInline
        loop
        autoPlay
        preload="auto"
        disablePictureInPicture
        disableRemotePlayback
        tabIndex={-1}
        className={cn(
          "absolute inset-0 h-full w-full object-cover transition-opacity duration-300",
          started ? "opacity-100" : "opacity-0"
        )}
        onPlaying={onStarted}
        onError={onError}
      />
      {showTimer && started ? <GlimpseTimer /> : null}
    </>
  )
}

/**
 * Chip in the card's info area (photo rule: nothing written on the photo). AI clips are always disclosed.
 * The visible label ("Vidéo IA") is what assistive tech reads inside the card link; the longer explanation stays in
 * the tooltip so the link's accessible name remains short (measured: 30+ words before the product title otherwise).
 */
export function CatalogCardVideoChip({ source }: { source: CatalogCardVideo["source"] }) {
  const t = useTranslations("boutique.productCard")
  const isAi = source === "ai_generated"
  return (
    <span
      data-testid="card-video-chip"
      data-source={source}
      title={isAi ? t("videoAiTitle") : t("videoTitle")}
      className={cn(
        "inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[9px] font-semibold sm:px-2 sm:text-[10px]",
        // Brand tokens (`app/globals.css`): `--ai` marks AI-made media everywhere in Affisell; `--brand` the seller's own.
        // Text colours chosen for WCAG AA on the muted fills (raw #06b6d4 on --ai-muted is only ~2.3:1).
        isAi
          ? "border border-ai/40 bg-ai-muted text-cyan-900 dark:border-ai/50 dark:bg-ai/15 dark:text-cyan-100"
          : "border border-brand/20 bg-brand-muted text-brand dark:border-brand-light/30 dark:bg-brand/20 dark:text-brand-light"
      )}
    >
      <svg viewBox="0 0 10 10" className="size-2" aria-hidden>
        <path d="M2 1.2v7.6L8.6 5z" fill="currentColor" />
      </svg>
      {isAi ? t("videoAi") : t("video")}
    </span>
  )
}
