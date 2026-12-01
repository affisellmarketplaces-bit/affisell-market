/**
 * Supplier card preview — what the buyer's catalog card will REALLY do with the listing being edited.
 *
 * Pure module (client + server). It reuses the exact functions the catalog uses for buyers — title cleaning
 * (`listingDisplayTitle`), cover pick (`pickListingCardImageUrl`), gallery (`listingGalleryUrls`), living-card media
 * (`resolveCatalogCardVideo`, `pickCatalogCardGlimpsePhotos`) and the strike-through rule (`resolveProductDiscount`) —
 * so the preview cannot drift from the catalog.
 *
 * Checks are language-neutral codes (UI strings in `supplier.cardPreview.*`). They only describe what the card will
 * show and suggest ACTIONS on the supplier's own data (add a real photo, upload the video file, put key words
 * first…). Nothing is generated, guessed or written: no product characteristic is ever invented.
 */

import {
  isDisplayableListingImageUrl,
  listingDisplayTitle,
  listingGalleryUrls,
  pickListingCardImageUrl,
} from "@/lib/affiliate-listing-display"
import { CATALOG_CARD_GLIMPSE_MAX_PHOTOS, pickCatalogCardGlimpsePhotos } from "@/lib/catalog-card-glimpse"
import { isPlayableCardVideoUrl, resolveCatalogCardVideo, type CatalogCardVideo } from "@/lib/catalog-card-video"
import { resolveProductDiscount } from "@/lib/product-discount-display"

export type SupplierCardPreviewInput = {
  name: string
  /** Catalogue price in EUR (as typed; parsed leniently). */
  price: number | string | null | undefined
  compareAt?: number | string | null
  /** Gallery in the order the supplier set (main photo first). */
  images: ReadonlyArray<string | null | undefined>
  /** `videoUrl` of each SKU / variant, in table order. */
  skuVideoUrls?: ReadonlyArray<string | null | undefined>
}

export type CardPreviewCheckSeverity = "blocker" | "improve" | "ok"

export type CardPreviewCheck =
  | { code: "no_photo"; severity: "blocker" }
  | { code: "price_missing"; severity: "blocker" }
  | { code: "photos_not_ready"; severity: "improve"; count: number }
  | { code: "single_photo"; severity: "improve" }
  | { code: "glimpse_ready"; severity: "ok"; count: number }
  | { code: "video_page_link"; severity: "improve"; host: string }
  | { code: "video_not_playable"; severity: "improve"; count: number }
  | { code: "video_ready"; severity: "ok" }
  | { code: "title_missing"; severity: "blocker" }
  | { code: "title_cleaned"; severity: "improve"; shown: string }
  | { code: "title_long"; severity: "improve"; length: number }
  | { code: "compare_at_ignored"; severity: "improve" }
  | { code: "discount_shown"; severity: "ok"; percent: number }

export type SupplierCardPreview = {
  /** Props for the real `ProductCard` (buyer mode). */
  card: {
    title: string
    image: string
    price: number
    compareAt: number | null
    previewVideo: CatalogCardVideo | null
    previewPhotos: string[]
  }
  checks: CardPreviewCheck[]
  /** True when nothing blocks a usable card (improvements may remain). */
  ready: boolean
}

/** Above this, the 2-line card title is cut on a phone-width card (≈ 2 × 32 characters of 12 px text). */
export const CARD_TITLE_COMFORT_MAX = 64

/** Video-sharing PAGES a supplier often pastes: they cannot play inside a <video> element. */
const PAGE_LINK_HOSTS: ReadonlyArray<[RegExp, string]> = [
  [/(^|\.)youtube\.com$|(^|\.)youtu\.be$/i, "YouTube"],
  [/(^|\.)tiktok\.com$/i, "TikTok"],
  [/(^|\.)instagram\.com$/i, "Instagram"],
  [/(^|\.)facebook\.com$|(^|\.)fb\.watch$/i, "Facebook"],
  [/(^|\.)vimeo\.com$/i, "Vimeo"],
  [/(^|\.)aliexpress\.[a-z.]+$/i, "AliExpress"],
]

function pageLinkHost(raw: string): string | null {
  try {
    const host = new URL(raw.trim()).hostname
    for (const [re, label] of PAGE_LINK_HOSTS) if (re.test(host)) return label
  } catch {
    /* not a URL */
  }
  return null
}

function toNumber(v: number | string | null | undefined): number {
  if (typeof v === "number") return v
  if (typeof v !== "string") return NaN
  const n = Number(v.replace(",", ".").replace(/\s/g, ""))
  return n
}

export function buildSupplierCardPreview(input: SupplierCardPreviewInput): SupplierCardPreview {
  const checks: CardPreviewCheck[] = []
  const rawName = (input.name ?? "").trim()
  const title = rawName ? listingDisplayTitle(null, rawName) : ""

  // --- title
  if (!rawName) checks.push({ code: "title_missing", severity: "blocker" })
  else {
    if (title !== rawName) checks.push({ code: "title_cleaned", severity: "improve", shown: title })
    if (title.length > CARD_TITLE_COMFORT_MAX) checks.push({ code: "title_long", severity: "improve", length: title.length })
  }

  // --- price
  const price = toNumber(input.price)
  const priceOk = Number.isFinite(price) && price > 0
  if (!priceOk) checks.push({ code: "price_missing", severity: "blocker" })
  const compareRaw = input.compareAt
  const compareTyped = compareRaw != null && String(compareRaw).trim() !== ""
  const discount = priceOk ? resolveProductDiscount(price, compareTyped ? toNumber(compareRaw) : null) : null
  if (discount) checks.push({ code: "discount_shown", severity: "ok", percent: discount.percent })
  else if (compareTyped && priceOk) checks.push({ code: "compare_at_ignored", severity: "improve" })

  // --- photos (same pipeline as the buyer catalog: no reseller overlay at this stage)
  const images = (input.images ?? []).filter((u): u is string => typeof u === "string" && u.trim() !== "")
  const cover = pickListingCardImageUrl([], images)
  const gallery = listingGalleryUrls([], images)
  const previewPhotos = cover ? pickCatalogCardGlimpsePhotos(gallery, cover) : []
  if (!cover) checks.push({ code: "no_photo", severity: "blocker" })
  else {
    // Photos the glimpse cannot use yet: still uploading (blob:/data:), or not https.
    const notReady = images.filter((u) => u.trim() !== cover && !/^https:\/\//i.test(u.trim())).length
    if (notReady > 0) checks.push({ code: "photos_not_ready", severity: "improve", count: notReady })
    if (previewPhotos.length === 0 && notReady === 0) checks.push({ code: "single_photo", severity: "improve" })
    if (previewPhotos.length > 0)
      checks.push({
        code: "glimpse_ready",
        severity: "ok",
        count: Math.min(previewPhotos.length, CATALOG_CARD_GLIMPSE_MAX_PHOTOS),
      })
  }

  // --- SKU videos (supplier source only: the AI ad follows the platform setting, not the supplier's form)
  const skuVideos = (input.skuVideoUrls ?? []).filter((u): u is string => typeof u === "string" && u.trim() !== "")
  const previewVideo = resolveCatalogCardVideo({ variantVideoUrls: skuVideos }, "supplier")
  if (previewVideo) checks.push({ code: "video_ready", severity: "ok" })
  const unplayable = skuVideos.filter((u) => !isPlayableCardVideoUrl(u))
  const hosts = new Set<string>()
  let otherUnplayable = 0
  for (const u of unplayable) {
    const host = pageLinkHost(u)
    if (host) hosts.add(host)
    else otherUnplayable++
  }
  for (const host of hosts) checks.push({ code: "video_page_link", severity: "improve", host })
  if (otherUnplayable > 0) checks.push({ code: "video_not_playable", severity: "improve", count: otherUnplayable })

  const card = {
    title: title || rawName,
    image: cover && isDisplayableListingImageUrl(cover) ? cover : "",
    price: priceOk ? price : 0,
    compareAt: discount ? discount.compareAt : null,
    previewVideo,
    previewPhotos,
  }
  const order: Record<CardPreviewCheckSeverity, number> = { blocker: 0, improve: 1, ok: 2 }
  checks.sort((a, b) => order[a.severity] - order[b.severity])
  return { card, checks, ready: !checks.some((c) => c.severity === "blocker") }
}
