"use client"

import { useEffect, useRef, useState, useSyncExternalStore } from "react"
import { useTranslations } from "next-intl"

import type { CatalogCardVideo } from "@/lib/catalog-card-video"
import {
  AUTO_PREVIEW_MAX_SECONDS,
  AUTO_PREVIEW_START_TIMEOUT_MS,
  allowsCardVideoPreview,
  createPreviewStore,
  pickDwellCandidate,
  type PreviewCandidate,
} from "@/lib/catalog-card-video-coordinator"
import { cn } from "@/lib/utils"

/**
 * Living catalog card — a muted, looping glimpse of the product, layered over the card photo.
 *
 * - Zero network before intent: the <video> element only exists while the card is the active preview.
 * - Zero layout shift: absolute overlay inside the card's fixed-ratio media box; fades in on `playing` only
 *   (no black frame), and the photo underneath stays the LCP element and the fallback.
 * - One preview at a time on the whole page (shared store), hover/focus on desktop, scroll-dwell on touch.
 * - Off for reduced motion, Save-Data, 2G and reduced data; paused when the tab is hidden.
 * - Decorative (aria-hidden): the card's text + the chip rendered by the card carry the meaning.
 */

const store = createPreviewStore()

type ActivationKind = "intent" | "dwell"
const activationKind = new Map<string, ActivationKind>()

function currentPreferences() {
  if (typeof window === "undefined") return { prefersReducedMotion: true }
  const mm = (q: string) => {
    try {
      return window.matchMedia(q).matches
    } catch {
      return false
    }
  }
  const conn = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection
  return {
    prefersReducedMotion: mm("(prefers-reduced-motion: reduce)"),
    prefersReducedData: mm("(prefers-reduced-data: reduce)"),
    saveData: Boolean(conn?.saveData),
    effectiveType: conn?.effectiveType ?? null,
  }
}

function activate(id: string, kind: ActivationKind) {
  if (!allowsCardVideoPreview(currentPreferences())) return
  activationKind.set(id, kind)
  store.setActive(id)
}

/* ---------- touch: scroll-dwell engine (one observer + one scroll listener for the whole page) ---------- */

type DwellEntry = { el: HTMLElement; ratio: number; exhausted: boolean }
const dwellEntries = new Map<string, DwellEntry>()
let dwellObserver: IntersectionObserver | null = null
let dwellTimer: ReturnType<typeof setTimeout> | null = null
let dwellListening = false
const DWELL_SETTLE_MS = 450
/**
 * Touch dwell needs a gesture first: a card that merely sits mid-screen when the page opens is not something the
 * visitor "stopped on" (measured: a 4.5 MB video started at page load, before any interaction).
 */
let userHasScrolled = false

function evaluateDwell() {
  dwellTimer = null
  if (!userHasScrolled) return
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return
  const candidates: PreviewCandidate[] = []
  for (const [id, entry] of dwellEntries) {
    if (entry.ratio <= 0 || entry.exhausted) continue
    const r = entry.el.getBoundingClientRect()
    candidates.push({ id, top: r.top, bottom: r.bottom, ratio: entry.ratio })
  }
  const picked = pickDwellCandidate(candidates, window.innerHeight)
  if (picked) activate(picked, "dwell")
  else {
    const active = store.getActive()
    if (active && activationKind.get(active) === "dwell") store.release(active)
  }
}

function scheduleDwell() {
  if (dwellTimer) clearTimeout(dwellTimer)
  dwellTimer = setTimeout(evaluateDwell, DWELL_SETTLE_MS)
}

function onDwellScroll() {
  userHasScrolled = true
  // Moving again: a dwell preview whose card is leaving stops at once; the next pick waits for the scroll to settle.
  const active = store.getActive()
  if (active && activationKind.get(active) === "dwell") {
    const entry = dwellEntries.get(active)
    if (!entry || entry.ratio < 0.5) store.release(active)
  }
  scheduleDwell()
}

function registerDwell(id: string, el: HTMLElement): () => void {
  if (typeof IntersectionObserver === "undefined") return () => {}
  if (!dwellObserver) {
    dwellObserver = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const id = (e.target as HTMLElement).dataset.cardVideoId
          if (!id) continue
          const entry = dwellEntries.get(id)
          if (!entry) continue
          entry.ratio = e.isIntersecting ? e.intersectionRatio : 0
          // Leaving the screen re-arms a card that already played its 5-second glimpse.
          if (entry.ratio < 0.3) entry.exhausted = false
        }
        scheduleDwell()
      },
      { threshold: [0, 0.3, 0.5, 0.7, 0.85, 1] }
    )
  }
  if (!dwellListening) {
    window.addEventListener("scroll", onDwellScroll, { passive: true })
    dwellListening = true
  }
  el.dataset.cardVideoId = id
  dwellEntries.set(id, { el, ratio: 0, exhausted: false })
  dwellObserver.observe(el)
  return () => {
    dwellObserver?.unobserve(el)
    dwellEntries.delete(id)
    store.release(id)
    if (dwellEntries.size === 0) {
      dwellObserver?.disconnect()
      dwellObserver = null
      window.removeEventListener("scroll", onDwellScroll)
      dwellListening = false
      if (dwellTimer) clearTimeout(dwellTimer)
      dwellTimer = null
    }
  }
}

let visibilityHooked = false
function hookVisibility() {
  if (visibilityHooked || typeof document === "undefined") return
  visibilityHooked = true
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") store.setActive(null)
  })
}

/* ---------- component ---------- */

const INTENT_DELAY_MS = 220
let previewSeq = 0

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

export function CatalogCardVideoPreview({ video, cardKey }: { video: CatalogCardVideo; cardKey: string }) {
  const rootRef = useRef<HTMLDivElement>(null)
  const idRef = useRef<string>("")
  if (!idRef.current) idRef.current = `${cardKey || "card"}#${++previewSeq}`
  const id = idRef.current

  const active = useSyncExternalStore(
    store.subscribe,
    () => store.getActive() === id,
    () => false
  )
  const [failed, setFailed] = useState(false)
  const [playing, setPlaying] = useState(false)

  useEffect(() => {
    if (failed) return
    const root = rootRef.current
    const card = (root?.closest("[data-product-card-mode]") as HTMLElement | null) ?? root?.parentElement ?? null
    if (!root || !card) return
    hookVisibility()

    const finePointer = (() => {
      try {
        return window.matchMedia("(hover: hover) and (pointer: fine)").matches
      } catch {
        return false
      }
    })()

    let intentTimer: ReturnType<typeof setTimeout> | null = null
    const clearIntent = () => {
      if (intentTimer) clearTimeout(intentTimer)
      intentTimer = null
    }
    const onEnter = () => {
      clearIntent()
      intentTimer = setTimeout(() => activate(id, "intent"), INTENT_DELAY_MS)
    }
    const onLeave = () => {
      clearIntent()
      if (card.contains(document.activeElement)) return
      store.release(id)
    }
    const onFocusOut = (e: FocusEvent) => {
      if (e.relatedTarget instanceof Node && card.contains(e.relatedTarget)) return
      if (card.matches(":hover")) return
      clearIntent()
      store.release(id)
    }

    card.addEventListener("focusin", onEnter)
    card.addEventListener("focusout", onFocusOut)
    let unregisterDwell: () => void = () => {}
    if (finePointer) {
      card.addEventListener("pointerenter", onEnter)
      card.addEventListener("pointerleave", onLeave)
    } else {
      unregisterDwell = registerDwell(id, root)
    }
    return () => {
      clearIntent()
      card.removeEventListener("focusin", onEnter)
      card.removeEventListener("focusout", onFocusOut)
      card.removeEventListener("pointerenter", onEnter)
      card.removeEventListener("pointerleave", onLeave)
      unregisterDwell()
      store.release(id)
    }
  }, [id, failed])

  // Glimpse cap for previews that started without a gesture (touch dwell).
  const isDwell = active && activationKind.get(id) === "dwell"
  useEffect(() => {
    if (!active) {
      setPlaying(false)
      return
    }
    if (!isDwell || !playing) return
    const t = setTimeout(() => {
      const entry = dwellEntries.get(id)
      if (entry) entry.exhausted = true
      store.release(id)
    }, AUTO_PREVIEW_MAX_SECONDS * 1000)
    return () => clearTimeout(t)
  }, [active, isDwell, playing, id])

  // Start timeout for auto-started previews: nothing on screen after AUTO_PREVIEW_START_TIMEOUT_MS → give up this pass.
  useEffect(() => {
    if (!active || !isDwell || playing) return
    const t = setTimeout(() => {
      const entry = dwellEntries.get(id)
      if (entry) entry.exhausted = true
      store.release(id)
    }, AUTO_PREVIEW_START_TIMEOUT_MS)
    return () => clearTimeout(t)
  }, [active, isDwell, playing, id])

  return (
    <div
      ref={rootRef}
      aria-hidden
      className="pointer-events-none absolute inset-0 z-10"
      data-card-video-source={video.source}
      data-card-video-state={failed ? "failed" : active ? (playing ? "playing" : "loading") : "idle"}
    >
      {active && !failed ? (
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
              playing ? "opacity-100" : "opacity-0"
            )}
            onPlaying={() => setPlaying(true)}
            onError={() => {
              setFailed(true)
              store.release(id)
            }}
          />
          {isDwell && playing ? (
            <span className="absolute inset-x-3 bottom-2 h-0.5 overflow-hidden rounded-full bg-white/35">
              <span
                className="block h-full origin-left scale-x-0 rounded-full bg-white/90"
                ref={(el) => {
                  // Web Animations API: no global CSS keyframes needed; compositor-only (transform).
                  if (!el || el.dataset.started) return
                  el.dataset.started = "1"
                  el.animate?.([{ transform: "scaleX(0)" }, { transform: "scaleX(1)" }], {
                    duration: AUTO_PREVIEW_MAX_SECONDS * 1000,
                    easing: "linear",
                    fill: "forwards",
                  })
                }}
              />
            </span>
          ) : null}
        </>
      ) : null}
    </div>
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
