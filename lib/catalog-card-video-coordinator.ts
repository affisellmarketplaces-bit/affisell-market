/**
 * Living catalog cards — "one preview at a time" coordination.
 *
 * Rules (a grid of 24 cards must never start 24 downloads):
 * - at most ONE card video is active on the page, whatever the device;
 * - fine pointer (desktop): the card under the pointer or holding keyboard focus, after a short intent delay;
 * - touch: the card the visitor has stopped on — the most visible card (≥ 70 %) whose centre sits in the
 *   middle band of the viewport, once scrolling has settled;
 * - never when the visitor asked for less motion or less data (reduced motion, Save-Data, 2G, reduced data).
 *
 * Pure helpers + a tiny framework-free store (testable without a DOM).
 */

export type PreviewCandidate = {
  id: string
  /** Bounding box relative to the viewport, in CSS px. */
  top: number
  bottom: number
  /** IntersectionObserver ratio (0..1). */
  ratio: number
  /**
   * Richer preview first when two cards tie (same row of a 2-column grid): 2 = video, 1 = real photos.
   * The visitor's gaze is unknown, so the tie goes to what tells most about a product, then left to right.
   */
  priority?: number
}

export const DWELL_MIN_VISIBLE_RATIO = 0.7
/** Centre of the card must sit inside this fraction of the viewport height, around its middle. */
export const DWELL_CENTRE_BAND = 0.6

/** The card a touch visitor is looking at, or null when nothing qualifies (e.g. mid-scroll between rows). */
export function pickDwellCandidate(
  candidates: ReadonlyArray<PreviewCandidate>,
  viewportHeight: number
): string | null {
  if (!Number.isFinite(viewportHeight) || viewportHeight <= 0) return null
  const mid = viewportHeight / 2
  const halfBand = (viewportHeight * DWELL_CENTRE_BAND) / 2
  let best: { id: string; distance: number; ratio: number; priority: number } | null = null
  for (const c of candidates) {
    if (!(c.ratio >= DWELL_MIN_VISIBLE_RATIO)) continue
    const centre = (c.top + c.bottom) / 2
    const distance = Math.abs(centre - mid)
    if (distance > halfBand) continue
    const priority = c.priority ?? 0
    const sameRow = best != null && Math.abs(distance - best.distance) <= 0.5
    if (
      !best ||
      (!sameRow && distance < best.distance) ||
      (sameRow &&
        (priority > best.priority ||
          (priority === best.priority && (c.ratio > best.ratio || (c.ratio === best.ratio && c.id < best.id)))))
    ) {
      best = { id: c.id, distance, ratio: c.ratio, priority }
    }
  }
  return best?.id ?? null
}

export type MotionDataPreferences = {
  prefersReducedMotion?: boolean
  prefersReducedData?: boolean
  saveData?: boolean
  effectiveType?: string | null
}

/** False when the visitor asked for less motion or less data — the card then stays a photo. */
export function allowsCardVideoPreview(prefs: MotionDataPreferences): boolean {
  if (prefs.prefersReducedMotion) return false
  if (prefs.prefersReducedData) return false
  if (prefs.saveData) return false
  const t = typeof prefs.effectiveType === "string" ? prefs.effectiveType.toLowerCase() : ""
  if (t === "slow-2g" || t === "2g") return false
  return true
}

/**
 * Which medium a card should use when it has both: the video only on a link that can carry it (Network Information
 * API says 4g — or is unavailable, as in Safari/Firefox), otherwise the lighter real photos.
 */
export function prefersVideoMedium(prefs: Pick<MotionDataPreferences, "saveData" | "effectiveType">): boolean {
  if (prefs.saveData) return false
  const t = typeof prefs.effectiveType === "string" ? prefs.effectiveType.toLowerCase() : ""
  return t === "" || t === "4g"
}

/**
 * Seconds a preview that started WITHOUT a gesture (touch dwell) may play before going back to the photo.
 * ≤ 5 s keeps auto-started motion within WCAG 2.2.2 (no pause control needed); a hover/focus preview follows the pointer.
 */
export const AUTO_PREVIEW_MAX_SECONDS = 5

/**
 * An auto-started (touch dwell) preview that shows nothing within this delay is abandoned for this pass and its
 * download is cancelled: on a slow link, a 5-second glimpse that needs 10 s to start is only data spent.
 * (A hover/focus preview keeps loading while the pointer stays: the visitor is still asking for it.)
 */
export const AUTO_PREVIEW_START_TIMEOUT_MS = 3000

export type PreviewStore = {
  getActive(): string | null
  /** Activates `id` (or clears with null). Returns true when the active card changed. */
  setActive(id: string | null): boolean
  /** Clears only if `id` is still the active one (a card leaving must not cancel its successor). */
  release(id: string): void
  subscribe(listener: (active: string | null) => void): () => void
}

export function createPreviewStore(): PreviewStore {
  let active: string | null = null
  const listeners = new Set<(active: string | null) => void>()
  const emit = () => {
    for (const l of Array.from(listeners)) l(active)
  }
  return {
    getActive: () => active,
    setActive(id) {
      if (id === active) return false
      active = id
      emit()
      return true
    },
    release(id) {
      if (active !== id) return
      active = null
      emit()
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}
