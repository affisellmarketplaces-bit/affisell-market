/**
 * Product pages are fetched IN FULL only when the shopper shows intent — never just because a card scrolled by.
 *
 * Before: every product card link used `prefetch={true}` (ProductCard through `FastLink`'s default, the home grid's
 * `CatalogCard`, the glass shell). For a dynamic route Next.js then renders the WHOLE product page on the server for
 * each card that enters the viewport (database reads included) and streams its payload to the phone during the very
 * seconds the catalogue photos are loading. A shopper scrolling 24 cards triggered up to 24 product-page renders and
 * opened one.
 *
 * Now (documented Next.js API only — `prefetch={null}` is the default "auto" mode):
 *   - in the viewport: `null` → Next prefetches the route down to its `loading.tsx` boundary (layouts + skeleton, no
 *     product data), so a tap still shows the page frame instantly;
 *   - on intent: `true` → the full page (data included) is prefetched. Intent = the mouse RESTING on the card
 *     (`INTENT_HOVER_MS`; a pointer crossing the grid is not intent — measured: a zig-zag over 3 rows upgraded 5 cards),
 *     keyboard focus,
 *     a mouse/pen press, a finger lifted WITHOUT having moved (a tap or a press, not the start of a scroll), or — on
 *     touch screens, where nothing hovers — a DWELL: the scroll has stopped for `INTENT_DWELL_MS` with one card
 *     clearly in the middle of the screen.
 *     A finger DOWN is not intent on a phone: every scroll starts with a touchstart on whatever card is under the
 *     finger. Measured (bench, 8 finger flicks): counting touchstart upgraded 6 cards that were only scrolled past.
 *   - dwell is bounded (`INTENT_DWELL_BUDGET` per page) and off with Data Saver or a 2G/3G connection (the shopper's
 *     bandwidth goes to the photos first). Pointer / focus / touch intents are always honoured: the shopper is
 *     about to open that page.
 */

export const INTENT_DWELL_MS = 1200
export const INTENT_DWELL_BUDGET = 6
/** Fraction of the card's height that must be on screen. */
export const INTENT_DWELL_MIN_VISIBLE = 0.6
/** The card's centre must sit in the middle band of the viewport (fraction of its height). */
export const INTENT_DWELL_CENTER_BAND = 0.5

/** The mouse must rest this long on a card before hover counts as intent (a pointer crossing the grid does not). */
export const INTENT_HOVER_MS = 120

/** Max finger travel (px) for a touch to count as a tap/press rather than the start of a scroll. */
export const INTENT_TAP_SLOP_PX = 10

/** A touch that ended within `INTENT_TAP_SLOP_PX` of where it started is a tap/press (intent), otherwise a scroll. */
export function touchIsTap(start: { x: number; y: number } | null, end: { x: number; y: number } | null): boolean {
  if (!start || !end) return false
  return Math.hypot(end.x - start.x, end.y - start.y) <= INTENT_TAP_SLOP_PX
}

export type ConnectionHints = {
  saveData?: boolean | null
  effectiveType?: string | null
}

/** Dwell (a guess, not an action) is skipped when the shopper asked to save data or the link is slow. */
export function allowsDwellPrefetch(conn: ConnectionHints | null | undefined): boolean {
  if (!conn) return true
  if (conn.saveData === true) return false
  const type = (conn.effectiveType ?? "").toLowerCase()
  return !(type === "slow-2g" || type === "2g" || type === "3g")
}

export type DwellCandidate = { key: string; top: number; bottom: number }

/**
 * The card a still screen is "looking at": at least `INTENT_DWELL_MIN_VISIBLE` of it visible and its centre in the
 * middle band; nearest to the viewport centre wins, ties → the earlier one in the list (document order).
 */
export function pickDwellTarget(cards: readonly DwellCandidate[], viewportHeight: number): string | null {
  if (!(viewportHeight > 0)) return null
  const mid = viewportHeight / 2
  const half = (viewportHeight * INTENT_DWELL_CENTER_BAND) / 2
  let best: { key: string; d: number } | null = null
  for (const c of cards) {
    const h = c.bottom - c.top
    if (!(h > 0)) continue
    const visible = Math.min(c.bottom, viewportHeight) - Math.max(c.top, 0)
    if (visible / h < INTENT_DWELL_MIN_VISIBLE) continue
    const center = (c.top + c.bottom) / 2
    const d = Math.abs(center - mid)
    if (d > half) continue
    if (!best || d < best.d) best = { key: c.key, d }
  }
  return best?.key ?? null
}

/** The `prefetch` prop of a product link: shell in the viewport, full page once the shopper showed intent. */
export function intentPrefetchProp(intent: boolean): true | null {
  return intent ? true : null
}
