/**
 * Catalog card images at the size a card actually needs — resized by the SOURCE CDN, at no cost to Affisell.
 *
 * Product photos are stored with their source marketplace URL and were served at full size (often 800–1600 px,
 * 100–400 KB) into cards that are ~170 CSS px wide on a phone. Several source CDNs resize on the fly from a URL
 * convention; asking for a card-size rendition is the same photo, re-encoded smaller — no crop, no retouch, no
 * Affisell image service (no Vercel Image Optimization cost).
 *
 *   AliExpress / Alibaba CDN (`*.alicdn.com`, `*.aliexpress-media.com`): `<url>_640x640q75.jpg_.webp`
 *     (suffix rules documented for alicdn: `_WxH.jpg`, quality `qNN`, `_.webp` conversion)
 *   Shopify CDN (`cdn.shopify.com`, `<shop>.myshopify.com/cdn/shop/…`): `?width=640`
 *   Amazon (`m.media-amazon.com/images/I/…`): `._AC_SL640_` size modifier
 *   Unsplash (`images.unsplash.com`): `?w=640&q=75&auto=format`
 *   Anything else (Vercel Blob uploads, Supabase, unknown hosts): unchanged.
 *
 * 640 px covers every common card display (≈170 CSS px × DPR 3 on phones, ≈280 CSS px × DPR 2 on desktop), so the
 * photo is never shown below its native sharpness.
 *
 * Safety: a rendition that fails to load falls back to the ORIGINAL URL (`imageOriginal`, wired in the cards), so the
 * worst case is one failed request, never a broken or replaced photo. Idempotent: a URL that is already a rendition
 * (or already carries a size) is returned unchanged.
 * Switch: `CATALOG_IMAGE_RENDITIONS` = `on` (default) | `off`, read server-side at serialization.
 */

export const CATALOG_CARD_IMAGE_PX = 640

export type CatalogImageRenditionKind = "alicdn" | "shopify" | "amazon" | "unsplash"

export function catalogImageRenditionsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return (env.CATALOG_IMAGE_RENDITIONS ?? "").trim().toLowerCase() !== "off"
}

const ALI_HOST = /(^|\.)alicdn\.com$|(^|\.)aliexpress-media\.com$/i
const ALI_ALREADY_SIZED = /_\d{2,4}x\d{2,4}(q\d{2})?\.(jpe?g|png|webp|avif)(_\.(webp|avif))?$/i
const ALI_SOURCE_EXT = /\.(jpe?g|png|webp)$/i
const AMAZON_PATH = /^(\/images\/I\/[^/.]+)(\._[A-Za-z0-9,_-]+_)?\.(jpe?g|png)$/i

/** The rendition URL for a card, or the input unchanged when the host has no known free resize convention. */
export function catalogCardImageRendition(
  raw: string | null | undefined,
  px: number = CATALOG_CARD_IMAGE_PX,
  quality: number = 75
): { url: string; kind: CatalogImageRenditionKind | null } {
  const input = typeof raw === "string" ? raw.trim() : ""
  if (!input) return { url: input, kind: null }
  let u: URL
  try {
    u = new URL(input)
  } catch {
    return { url: input, kind: null }
  }
  if (u.protocol !== "https:" || u.username || u.password) return { url: input, kind: null }
  const host = u.hostname.toLowerCase()
  const size = Math.max(32, Math.min(2048, Math.round(px)))
  const q = Math.max(30, Math.min(90, Math.round(quality)))

  if (ALI_HOST.test(host)) {
    // The suffix convention applies to the path; a query string would follow the suffix and is not part of it.
    if (u.search || u.hash) return { url: input, kind: null }
    if (ALI_ALREADY_SIZED.test(u.pathname)) return { url: input, kind: null }
    if (!ALI_SOURCE_EXT.test(u.pathname)) return { url: input, kind: null }
    return { url: `${input}_${size}x${size}q${q}.jpg_.webp`, kind: "alicdn" }
  }

  if (host === "cdn.shopify.com" || (host.endsWith(".myshopify.com") && u.pathname.startsWith("/cdn/shop/"))) {
    if (u.searchParams.has("width") || u.searchParams.has("height")) return { url: input, kind: null }
    u.searchParams.set("width", String(size))
    return { url: u.toString(), kind: "shopify" }
  }

  if (host === "m.media-amazon.com") {
    const m = AMAZON_PATH.exec(u.pathname)
    if (!m || u.search) return { url: input, kind: null }
    const modifier = m[2] ?? ""
    if (new RegExp(`_SL${size}_$`).test(modifier.replace(/\.$/, ""))) return { url: input, kind: null }
    u.pathname = `${m[1]}._AC_SL${size}_.${m[3]}`
    return { url: u.toString(), kind: "amazon" }
  }

  if (host === "images.unsplash.com") {
    if (u.searchParams.has("w")) return { url: input, kind: null }
    u.searchParams.set("w", String(size))
    u.searchParams.set("q", String(q))
    u.searchParams.set("auto", "format")
    return { url: u.toString(), kind: "unsplash" }
  }

  return { url: input, kind: null }
}

/**
 * Blur-up placeholder: the SAME photo at 50 px, asked from the same source CDN (≈ 1–2 KB). It is shown blurred under
 * the card photo until the sharp photo has loaded, then hidden (`components/product/card-photo-placeholder.tsx`).
 * Never generated, never a dominant colour or a stock image: when the host has no resize convention there is no
 * placeholder at all (the card keeps its neutral frame). Switch: `CATALOG_IMAGE_PLACEHOLDERS` = `on` (default) | `off`.
 */
export const CATALOG_CARD_PLACEHOLDER_PX = 50
const CATALOG_CARD_PLACEHOLDER_QUALITY = 50

export function catalogImagePlaceholdersEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return (env.CATALOG_IMAGE_PLACEHOLDERS ?? "").trim().toLowerCase() !== "off"
}

/** The 50 px rendition of an ORIGINAL photo URL, or null when the host has no known free resize convention. */
export function catalogCardPlaceholderUrl(original: string | null | undefined): string | null {
  const { url, kind } = catalogCardImageRendition(original, CATALOG_CARD_PLACEHOLDER_PX, CATALOG_CARD_PLACEHOLDER_QUALITY)
  return kind ? url : null
}

/**
 * `{ image, imageOriginal, imagePlaceholder }` for a serialized card: the original is kept only when a rendition
 * replaced it; the placeholder only exists for a host that can resize (same rule).
 */
export function withCatalogCardRendition(
  href: string,
  enabled: boolean = catalogImageRenditionsEnabled(),
  placeholders: boolean = catalogImagePlaceholdersEnabled()
): { image: string; imageOriginal: string | null; imagePlaceholder: string | null } {
  if (!enabled) return { image: href, imageOriginal: null, imagePlaceholder: null }
  const { url, kind } = catalogCardImageRendition(href)
  if (!kind) return { image: href, imageOriginal: null, imagePlaceholder: null }
  return { image: url, imageOriginal: href, imagePlaceholder: placeholders ? catalogCardPlaceholderUrl(href) : null }
}
