/**
 * When may the header's categories mega-menu download the category tree (`/api/categories`, ~50 KiB)?
 *
 * Measured (CI Lighthouse, mobile): the menu sits in a `hidden lg:flex` container, so a phone never sees it — yet it
 * fetched the whole tree at HIGH priority on every public page load, competing with the page's own scripts.
 *
 * Rule: never on a viewport where the menu is hidden; on a large viewport, warm it during idle time (the menu stays
 * instant on hover) unless the visitor asked to save data; and always as soon as the menu is hovered, focused or opened.
 * Pure — unit-tested.
 */

/** Tailwind `lg` breakpoint — the menu's container is `hidden lg:flex`. */
export const CATEGORIES_MENU_MIN_WIDTH_PX = 1024

/** Idle delay before warming the tree on desktop: after the page's own first requests. */
export const CATEGORIES_MENU_IDLE_PREFETCH_MS = 2500

export function shouldIdlePrefetchCategoriesMenu(env: {
  viewportWidth: number
  saveData?: boolean
  effectiveType?: string | null
}): boolean {
  if (!(env.viewportWidth >= CATEGORIES_MENU_MIN_WIDTH_PX)) return false
  if (env.saveData) return false
  const t = typeof env.effectiveType === "string" ? env.effectiveType.toLowerCase() : ""
  if (t === "slow-2g" || t === "2g" || t === "3g") return false
  return true
}
