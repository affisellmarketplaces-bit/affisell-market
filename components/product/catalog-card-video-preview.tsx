"use client"

import { useRef } from "react"
import { useTranslations } from "next-intl"

import { GlimpseTimer, useCardPreviewActivation } from "@/components/product/card-preview-activation"
import type { CatalogCardVideo } from "@/lib/catalog-card-video"
import { cn } from "@/lib/utils"

/**
 * Living catalog card — a muted, looping glimpse of the product, layered over the card photo.
 *
 * - Zero network before intent: the <video> element only exists while the card is the active preview.
 * - Zero layout shift: absolute overlay inside the card's fixed-ratio media box; fades in on `playing` only
 *   (no black frame), and the photo underneath stays the LCP element and the fallback.
 * - Activation rules (one preview per page, hover/focus, touch dwell capped at 5 s, reduced motion / data
 *   respected) live in `card-preview-activation.tsx`, shared with the real-photo glimpse.
 * - Decorative (aria-hidden): the card's text + the chip rendered by the card carry the meaning.
 */
export function CatalogCardVideoPreview({ video, cardKey }: { video: CatalogCardVideo; cardKey: string }) {
  const rootRef = useRef<HTMLDivElement>(null)
  const { active, isDwell, started, markStarted, fail, failed } = useCardPreviewActivation(rootRef, cardKey)

  return (
    <div
      ref={rootRef}
      aria-hidden
      className="pointer-events-none absolute inset-0 z-10"
      data-card-video-source={video.source}
      data-card-video-state={failed ? "failed" : active ? (started ? "playing" : "loading") : "idle"}
    >
      {active ? (
        <>
          <video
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
            onPlaying={markStarted}
            onError={fail}
          />
          {isDwell && started ? <GlimpseTimer /> : null}
        </>
      ) : null}
    </div>
  )
}

/** Chip in the card's info area (photo rule: nothing written on the photo). AI clips are always disclosed. */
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
      <span className="sr-only"> — {isAi ? t("videoAiTitle") : t("videoTitle")}</span>
    </span>
  )
}
