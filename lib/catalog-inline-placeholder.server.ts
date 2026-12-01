import "server-only"

import { catalogCardPlaceholderUrl } from "@/lib/catalog-image-rendition"
import {
  INLINE_PLACEHOLDER_COUNT,
  INLINE_PLACEHOLDER_MAX_BYTES,
  inlinePlaceholdersEnabled,
} from "@/lib/catalog-inline-placeholder"

/**
 * Turns the network blur-up placeholder of the first cards into an inline `data:` URI (see
 * `catalog-inline-placeholder.ts` for why). Called INSIDE the cached list loaders, so a regeneration fetches at most
 * `INLINE_PLACEHOLDER_COUNT` tiny images and every request served from the cache costs nothing.
 *
 * Safety:
 * - only a URL that is exactly `catalogCardPlaceholderUrl(imageOriginal)` is fetched → only the known source CDNs
 *   (AliExpress, Shopify, Amazon, Unsplash) at the 50 px convention: no arbitrary URL, no SSRF surface;
 * - https only, no credentials, no redirects followed, 400 ms timeout, image content-type, ≤ 2 KB, else nothing;
 * - never throws: any failure keeps the network placeholder (= #56 behaviour);
 * - per-instance memory cache (success 24 h, failure 10 min) so a slow CDN is not asked again on every regeneration.
 * Switch: `CATALOG_INLINE_PLACEHOLDERS=off`.
 */

const FETCH_TIMEOUT_MS = 400
const OK_TTL_MS = 24 * 60 * 60 * 1000
const FAIL_TTL_MS = 10 * 60 * 1000
const MAX_ENTRIES = 500
const ALLOWED_TYPES = /^image\/(webp|jpeg|png)\b/i

type Entry = { value: string | null; expires: number }
const memo = new Map<string, Entry>()

function remember(url: string, value: string | null, now: number) {
  memo.set(url, { value, expires: now + (value ? OK_TTL_MS : FAIL_TTL_MS) })
  while (memo.size > MAX_ENTRIES) {
    const oldest = memo.keys().next().value
    if (oldest === undefined) break
    memo.delete(oldest)
  }
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

/** The inline `data:` URI for a placeholder URL, or null (never throws). */
export async function fetchInlinePlaceholder(
  url: string,
  opts: { fetchImpl?: FetchLike; now?: number } = {}
): Promise<string | null> {
  const now = opts.now ?? Date.now()
  const hit = memo.get(url)
  if (hit && hit.expires > now) return hit.value
  const fetchImpl = opts.fetchImpl ?? (fetch as FetchLike)
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS)
  try {
    const res = await fetchImpl(url, { signal: ctrl.signal, redirect: "error", cache: "no-store" })
    const type = res.headers.get("content-type") ?? ""
    const declared = Number(res.headers.get("content-length") ?? "0")
    if (!res.ok || !ALLOWED_TYPES.test(type) || declared > INLINE_PLACEHOLDER_MAX_BYTES) {
      remember(url, null, now)
      return null
    }
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length === 0 || buf.length > INLINE_PLACEHOLDER_MAX_BYTES) {
      remember(url, null, now)
      return null
    }
    const mime = type.split(";")[0].trim().toLowerCase()
    const value = `data:${mime};base64,${buf.toString("base64")}`
    remember(url, value, now)
    return value
  } catch {
    remember(url, null, now)
    return null
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Inline the placeholders of the first `count` products of a serialized list (`imagePlaceholder` + `imageOriginal`,
 * `withCatalogCardRendition`). Returns a new array; products after `count`, or whose placeholder cannot be inlined,
 * are returned unchanged.
 */
export async function inlineLeadingCardPlaceholders<T>(
  products: readonly T[],
  opts: { count?: number; fetchImpl?: FetchLike; enabled?: boolean } = {}
): Promise<T[]> {
  const list = Array.isArray(products) ? [...products] : []
  if (!(opts.enabled ?? inlinePlaceholdersEnabled())) return list
  const count = Math.max(0, Math.min(opts.count ?? INLINE_PLACEHOLDER_COUNT, list.length))
  try {
    await Promise.all(
      list.slice(0, count).map(async (item, i) => {
        if (!item || typeof item !== "object") return
        const o = item as Record<string, unknown>
        const placeholder = typeof o.imagePlaceholder === "string" ? o.imagePlaceholder : ""
        const original = typeof o.imageOriginal === "string" ? o.imageOriginal : ""
        if (!placeholder || !original || catalogCardPlaceholderUrl(original) !== placeholder) return
        const inline = await fetchInlinePlaceholder(placeholder, { fetchImpl: opts.fetchImpl })
        if (inline) list[i] = { ...(item as object), imagePlaceholder: inline } as T
      })
    )
  } catch {
    /* never break a catalogue for a placeholder */
  }
  return list
}

/** Test seam. */
export function clearInlinePlaceholderMemo() {
  memo.clear()
}
