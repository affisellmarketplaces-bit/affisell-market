/**
 * Living catalog cards — real-photo glimpse.
 *
 * Most listings have no video but several REAL photos. On intent (same rules as the video preview, same
 * "one preview per page" store), the card steps through the product's other photos and comes back to the
 * cover. Nothing is generated or retouched: only the seller's own gallery, in the seller's own order.
 *
 * Pure module (no Prisma, no DOM). Rollout switch `CATALOG_CARD_PHOTO_GLIMPSE` = `on` (DEFAULT) | `off`,
 * read from process.env at serialization (on Vercel: change the value + redeploy, no code change); anything but
 * exactly `off` is `on` (real photos only — nothing to disclose).
 *
 * URL rule: https only (no http → no mixed content, no relative/proxy paths), deduplicated, the cover
 * excluded, at most MAX extra photos (payload: ≤ 3 URLs per card).
 */

export const CATALOG_CARD_GLIMPSE_MAX_PHOTOS = 3
const MAX_URL_LENGTH = 2048

export function catalogCardPhotoGlimpseEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return (env.CATALOG_CARD_PHOTO_GLIMPSE ?? "").trim().toLowerCase() !== "off"
}

export function isGlimpsePhotoUrl(raw: unknown): raw is string {
  if (typeof raw !== "string") return false
  const s = raw.trim()
  if (!s || s.length > MAX_URL_LENGTH) return false
  try {
    const u = new URL(s)
    return u.protocol === "https:" && !u.username && !u.password
  } catch {
    return false
  }
}

/** Same comparison key for a cover and a gallery entry (ignores surrounding spaces and a trailing `?`/`#`). */
function sameImageKey(u: string): string {
  return u.trim().replace(/[?#]$/, "")
}

/**
 * Extra photos for the glimpse, in gallery order, cover excluded.
 * `gallery` must already be the listing's displayed gallery (reseller's custom images when present,
 * else the product's — `listingGalleryUrls`), so the glimpse never mixes the two sets.
 */
export function pickCatalogCardGlimpsePhotos(
  gallery: ReadonlyArray<string | null | undefined> | null | undefined,
  cover: string | null | undefined,
  max: number = CATALOG_CARD_GLIMPSE_MAX_PHOTOS
): string[] {
  const coverKey = typeof cover === "string" && cover.trim() ? sameImageKey(cover) : null
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of gallery ?? []) {
    if (out.length >= max) break
    if (!isGlimpsePhotoUrl(raw)) continue
    const key = sameImageKey(raw)
    if (key === coverKey || seen.has(key)) continue
    seen.add(key)
    out.push(raw.trim())
  }
  return out
}

/** Client-side guard for `previewPhotos` coming from the API. */
export function coerceCatalogCardGlimpsePhotos(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return pickCatalogCardGlimpsePhotos(raw.filter((u): u is string => typeof u === "string"), null)
}

/** Interval between photos — long enough to see each one, short enough to show 3 within the 5 s dwell cap. */
export const GLIMPSE_STEP_MS = 1100
