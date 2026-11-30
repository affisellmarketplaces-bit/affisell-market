"use client"

import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react"

import {
  AUTO_PREVIEW_MAX_SECONDS,
  allowsCardVideoPreview,
  createPreviewStore,
  pickDwellCandidate,
  type PreviewCandidate,
} from "@/lib/catalog-card-video-coordinator"

/**
 * Shared activation engine for every "living card" preview (video, real-photo glimpse…).
 *
 * One store for the whole page → at most ONE card preview is active, whatever its kind.
 * - fine pointer: hover / keyboard focus after a short intent delay; leaves → released;
 * - touch: scroll-dwell (most visible card in the middle band once scrolling settles), capped at
 *   AUTO_PREVIEW_MAX_SECONDS, not re-armed until the card has left the screen;
 * - never for reduced motion / reduced data / Save-Data / 2G; released when the tab is hidden.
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

function evaluateDwell() {
  dwellTimer = null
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
          const key = (e.target as HTMLElement).dataset.cardPreviewId
          if (!key) continue
          const entry = dwellEntries.get(key)
          if (!entry) continue
          entry.ratio = e.isIntersecting ? e.intersectionRatio : 0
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
  el.dataset.cardPreviewId = id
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

const INTENT_DELAY_MS = 220
let previewSeq = 0

export type CardPreviewActivation = {
  /** True while this card is THE active preview of the page. */
  active: boolean
  /** True when the activation came from touch dwell (capped, shows the glimpse timer). */
  isDwell: boolean
  /** Call once the preview really shows something (video `playing`, first photo decoded): starts the dwell cap. */
  markStarted: () => void
  started: boolean
  /** The preview cannot play (media error): released for good, the card stays a photo. */
  fail: () => void
  failed: boolean
}

export function useCardPreviewActivation(rootRef: RefObject<HTMLElement | null>, cardKey: string): CardPreviewActivation {
  const idRef = useRef<string>("")
  if (!idRef.current) idRef.current = `${cardKey || "card"}#${++previewSeq}`
  const id = idRef.current

  const active = useSyncExternalStore(
    store.subscribe,
    () => store.getActive() === id,
    () => false
  )
  const [failed, setFailed] = useState(false)
  const [started, setStarted] = useState(false)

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
  }, [id, failed, rootRef])

  const isDwell = active && activationKind.get(id) === "dwell"

  useEffect(() => {
    if (!active) {
      setStarted(false)
      return
    }
    if (!isDwell || !started) return
    const t = setTimeout(() => {
      const entry = dwellEntries.get(id)
      if (entry) entry.exhausted = true
      store.release(id)
    }, AUTO_PREVIEW_MAX_SECONDS * 1000)
    return () => clearTimeout(t)
  }, [active, isDwell, started, id])

  const markStarted = useCallback(() => setStarted(true), [])
  const fail = useCallback(() => {
    setFailed(true)
    store.release(id)
  }, [id])

  return { active: active && !failed, isDwell, markStarted, started, fail, failed }
}

/** Thin progress line shown during a capped (touch dwell) glimpse — a graphic, never text on the photo. */
export function GlimpseTimer() {
  return (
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
  )
}
