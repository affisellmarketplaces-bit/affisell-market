/**
 * Card → product page: the SAME photo travels from the card to the page (View Transitions, React `<ViewTransition>`).
 *
 * When it runs (measured in a real Next 16 build, docs/perf/CARD-TO-PDP-2026-12.md):
 *   - the product page was prefetched IN FULL before the tap — i.e. the shopper showed intent (#56: rest on the card,
 *     focus, dwell). The navigation then commits the real page at once and the browser morphs the photo;
 *   - otherwise Next shows the page's `loading.tsx` skeleton first, React does not start a view transition, and the
 *     navigation is exactly what it was before (no animation, nothing to flash).
 * It never runs: with `prefers-reduced-motion`, Data Saver, or a low-end device (≤ 2 cores or ≤ 2 GB announced) —
 * the photo is then simply there, without movement. Browsers without the API navigate normally.
 */

/** A CSS <custom-ident> from a listing id (view-transition names must be identifiers). */
export function productPhotoTransitionName(listingId: string | null | undefined): string | null {
  const id = typeof listingId === "string" ? listingId.trim() : ""
  if (!id) return null
  const safe = id.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80)
  return `product-photo-${safe}`
}

export type DeviceMotionHints = {
  reducedMotion?: boolean
  saveData?: boolean
  hardwareConcurrency?: number | null
  deviceMemoryGb?: number | null
}

/** Whether the photo may travel (a pure decision; the hook reads the hints from the browser). */
export function photoTransitionAllowed(h: DeviceMotionHints): boolean {
  if (h.reducedMotion || h.saveData) return false
  if (typeof h.hardwareConcurrency === "number" && h.hardwareConcurrency > 0 && h.hardwareConcurrency <= 2) return false
  if (typeof h.deviceMemoryGb === "number" && h.deviceMemoryGb > 0 && h.deviceMemoryGb <= 2) return false
  return true
}

/**
 * The card photo the shopper just tapped, handed to the product page so the page can paint the SAME (already
 * decoded) image under its full-size hero: the transition never morphs into an empty frame, and the hero never shows
 * a blank box while its larger photo loads. Tab memory only, one entry, consumed by the page that matches; ignored
 * after `CARD_PHOTO_HANDOFF_TTL_MS` (a back/forward much later must not reuse it).
 */
export const CARD_PHOTO_HANDOFF_TTL_MS = 10_000
type Handoff = { listingId: string; src: string; at: number }
let handoff: Handoff | null = null

export function rememberCardPhoto(listingId: string, src: string, now = Date.now()) {
  if (!listingId || !src || !/^https:\/\//.test(src)) return
  handoff = { listingId, src, at: now }
}

/** The handed-off photo for this listing, or null (wrong listing, too old, nothing). Does not consume. */
export function peekCardPhoto(listingId: string | null | undefined, now = Date.now()): string | null {
  if (!handoff || !listingId || handoff.listingId !== listingId) return null
  if (now - handoff.at > CARD_PHOTO_HANDOFF_TTL_MS) return null
  return handoff.src
}

/** Test seam. */
export function clearCardPhotoHandoff() {
  handoff = null
}

/** From a click on a card link: hand off its photo if it is on screen and loaded (no-op otherwise). */
export function handOffCardPhotoFromLink(link: Element | null, listingId: string | null | undefined) {
  if (!link || !listingId) return
  const img = link.querySelector<HTMLImageElement>("img:not([data-card-photo-placeholder])")
  if (img?.complete && img.naturalWidth > 0) rememberCardPhoto(listingId, img.currentSrc)
}
