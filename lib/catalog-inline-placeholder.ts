/**
 * Blur-up placeholders INLINED in the HTML for the first cards of a list (zero extra request).
 *
 * #56 asks the source CDN for a 50 px copy of each card photo. Measured cost: the 4 priority placeholders are 4 more
 * requests at the very start of the page, which delayed the slow-3G LCP by ~170 ms (+2.7 %). Inlining exactly those 4
 * as `data:` URIs (≈ 0.4–1.5 KB each) removes the requests: measured LCP back to baseline, first visual earlier still.
 *
 * Shared, pure part (client + server): what a valid inline placeholder is. Fetching lives in
 * `catalog-inline-placeholder.server.ts`.
 */

export const INLINE_PLACEHOLDER_COUNT = 4
/** Hard cap of the encoded image (bytes before base64): a 50 px WebP/JPEG is well under this. */
export const INLINE_PLACEHOLDER_MAX_BYTES = 2048
const INLINE_PREFIX = /^data:image\/(webp|jpeg|png);base64,[A-Za-z0-9+/]+={0,2}$/

/** A `data:` URI this module could have produced (image type, base64, size-capped). Anything else is refused. */
export function isInlinePlaceholderDataUri(value: unknown): value is string {
  if (typeof value !== "string") return false
  const v = value.trim()
  if (v.length > 64 + Math.ceil((INLINE_PLACEHOLDER_MAX_BYTES * 4) / 3)) return false
  return INLINE_PREFIX.test(v)
}

export function inlinePlaceholdersEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return (env.CATALOG_INLINE_PLACEHOLDERS ?? "").trim().toLowerCase() !== "off"
}
