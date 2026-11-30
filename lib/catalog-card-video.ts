/**
 * Living catalog cards — which video (if any) a catalog card may preview.
 *
 * Pure module (no Prisma, no DOM): shared by the listing serializer (server) and the card (client).
 *
 * Two sources, never mixed up:
 * - `supplier`: a video the supplier attached to one of the product's SKUs (`ProductVariant.videoUrl`).
 * - `ai_generated`: the AI ad (`Product.videoAdUrl`, written ONLY by the Veo / Meta AI generation flows and
 *   only once the supplier put it on the gallery). Always labelled as AI on the card — a buyer must never
 *   take a synthetic clip for footage of the real product.
 *
 * Rollout switch `CATALOG_CARD_VIDEO_MODE`, read from process.env when a listing is serialized. On Vercel an env
 * value is fixed per deployment: changing it needs a REDEPLOY (no code change), then catalog caches expire (~4 min).
 * - `off`       → no card video at all;
 * - `supplier`  → (DEFAULT) supplier videos only;
 * - `all`       → supplier videos first, then the labelled AI ad. Showing AI clips in the catalog is an owner decision.
 * Anything else falls back to the default, so a typo never turns AI clips on.
 *
 * URL rule (fail closed): https only, no credentials, and either a direct media file (.mp4 / .webm / .m4v / .mov)
 * or a Vercel Blob object. A YouTube / TikTok page link typed into the SKU table cannot play in a <video>
 * element, so it is dropped instead of painting a black frame.
 */

export type CatalogCardVideoSource = "supplier" | "ai_generated"

export type CatalogCardVideo = {
  url: string
  source: CatalogCardVideoSource
}

export type CatalogCardVideoMode = "off" | "supplier" | "all"

export const CATALOG_CARD_VIDEO_DEFAULT_MODE: CatalogCardVideoMode = "supplier"

export function parseCatalogCardVideoMode(raw: string | null | undefined): CatalogCardVideoMode {
  const v = typeof raw === "string" ? raw.trim().toLowerCase() : ""
  if (v === "off" || v === "supplier" || v === "all") return v
  return CATALOG_CARD_VIDEO_DEFAULT_MODE
}

export function catalogCardVideoModeFromEnv(
  env: Record<string, string | undefined> = process.env
): CatalogCardVideoMode {
  return parseCatalogCardVideoMode(env.CATALOG_CARD_VIDEO_MODE)
}

const MEDIA_EXTENSION = /\.(mp4|webm|m4v|mov)$/i
const MAX_URL_LENGTH = 2048

/** True for a URL a muted inline <video> can actually play. */
export function isPlayableCardVideoUrl(raw: unknown): raw is string {
  if (typeof raw !== "string") return false
  const s = raw.trim()
  if (!s || s.length > MAX_URL_LENGTH) return false
  let u: URL
  try {
    u = new URL(s)
  } catch {
    return false
  }
  if (u.protocol !== "https:") return false
  if (u.username || u.password) return false
  const host = u.hostname.toLowerCase()
  if (host.endsWith(".blob.vercel-storage.com")) return true
  return MEDIA_EXTENSION.test(u.pathname)
}

export type CatalogCardVideoInput = {
  /** `ProductVariant.videoUrl` values, in variant order. */
  variantVideoUrls?: ReadonlyArray<string | null | undefined> | null
  /** `Product.videoAdUrl` (AI ad on the gallery). */
  videoAdUrl?: string | null
  /** `Product.videoAdStatus` — only `ready` counts. */
  videoAdStatus?: string | null
}

export function resolveCatalogCardVideo(
  input: CatalogCardVideoInput,
  mode: CatalogCardVideoMode
): CatalogCardVideo | null {
  if (mode === "off") return null

  for (const raw of input.variantVideoUrls ?? []) {
    if (isPlayableCardVideoUrl(raw)) return { url: raw.trim(), source: "supplier" }
  }

  if (mode !== "all") return null

  const status = typeof input.videoAdStatus === "string" ? input.videoAdStatus.trim().toLowerCase() : ""
  if (status === "ready" && isPlayableCardVideoUrl(input.videoAdUrl)) {
    return { url: input.videoAdUrl.trim(), source: "ai_generated" }
  }
  return null
}

/** Client-side guard: the card only trusts a well-formed `previewVideo` object (re-checks the URL). */
export function coerceCatalogCardVideo(raw: unknown): CatalogCardVideo | null {
  if (!raw || typeof raw !== "object") return null
  const o = raw as Record<string, unknown>
  if (o.source !== "supplier" && o.source !== "ai_generated") return null
  if (!isPlayableCardVideoUrl(o.url)) return null
  return { url: o.url.trim(), source: o.source }
}
