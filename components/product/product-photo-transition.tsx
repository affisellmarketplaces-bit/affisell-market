"use client"

import * as React from "react"
import { useSyncExternalStore, type ReactNode } from "react"

import { peekCardPhoto, photoTransitionAllowed, productPhotoTransitionName } from "@/lib/product-photo-transition"

/**
 * Wraps the product photo of a card or of the product page in React's `<ViewTransition>` with a name shared by both,
 * so the browser morphs one into the other on navigation (rules: `lib/product-photo-transition.ts`).
 * `ViewTransition` ships with the React build Next uses for the App Router; anywhere else (tests, older builds) the
 * children render unchanged. It renders no DOM of its own: nothing changes in the markup, SEO or accessibility tree.
 */
const ViewTransition = (React as unknown as { ViewTransition?: React.ComponentType<Record<string, unknown>> })
  .ViewTransition

function readAllowed(): boolean {
  if (typeof window === "undefined") return true
  const nav = navigator as Navigator & {
    connection?: { saveData?: boolean }
    deviceMemory?: number
  }
  return photoTransitionAllowed({
    reducedMotion: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false,
    saveData: nav.connection?.saveData === true,
    hardwareConcurrency: nav.hardwareConcurrency ?? null,
    deviceMemoryGb: nav.deviceMemory ?? null,
  })
}

function subscribe(cb: () => void) {
  const mq = typeof window !== "undefined" ? window.matchMedia?.("(prefers-reduced-motion: reduce)") : null
  mq?.addEventListener?.("change", cb)
  return () => mq?.removeEventListener?.("change", cb)
}

export function ProductPhotoTransition({ listingId, children }: { listingId: string | null | undefined; children: ReactNode }) {
  // Server snapshot = allowed: `share` only matters during a client navigation, never in the HTML.
  const allowed = useSyncExternalStore(subscribe, readAllowed, () => true)
  const name = productPhotoTransitionName(listingId)
  if (!ViewTransition || !name) return <>{children}</>
  return (
    <ViewTransition name={name} share={allowed ? "product-photo" : "none"} default="none">
      {children}
    </ViewTransition>
  )
}

/**
 * The product page's hero source: the card photo the shopper just tapped (already decoded) while the full-size photo
 * loads, then the full-size photo. Without a hand-off (direct visit, refresh, another listing) → the hero as before,
 * so a direct visit never downloads two photos. `fromCard` lets the page skip its own entrance animation (the photo is
 * already where it belongs).
 */
export function useCardPhotoHandoff(listingId: string | null | undefined, heroSrc: string) {
  const [initial] = React.useState(() => peekCardPhoto(listingId))
  // Only for the photo the page opened on: picking another thumbnail shows that photo, never the card's.
  const [firstHero] = React.useState(heroSrc)
  const handoff = initial && initial !== heroSrc && heroSrc === firstHero ? initial : null
  const [readyFor, setReadyFor] = React.useState<string | null>(handoff ? null : heroSrc)
  React.useEffect(() => {
    if (!handoff || readyFor === heroSrc) return
    let alive = true
    const img = new Image()
    const done = () => {
      if (alive) setReadyFor(heroSrc)
    }
    img.onload = done
    img.onerror = done // the hero's own error handling takes over
    img.src = heroSrc
    if (img.complete) done()
    return () => {
      alive = false
    }
  }, [handoff, heroSrc, readyFor])
  const showHandoff = Boolean(handoff) && readyFor !== heroSrc
  return { displaySrc: showHandoff ? (handoff as string) : heroSrc, fromCard: Boolean(initial) }
}
