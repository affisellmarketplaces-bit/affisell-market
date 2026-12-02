/**
 * Is this listing payable RIGHT NOW? — what the product page and the other "buy" buttons show BEFORE the shopper tries
 * to pay (pure decision + a client reader of the advisory endpoint).
 *
 * Context (#35 / #76): when the automatic supplier purchase a product depends on is closed (e.g. the AutoDS channel),
 * the payment paths refuse it (`409 PRODUCT_TEMPORARILY_UNAVAILABLE`). Without this, the product page still offered
 * "Add to cart" / "Buy now" and the shopper only learnt it at the very end — the worst moment. The source of truth stays
 * the server gate at payment; this only reads the ADVISORY endpoint `GET /api/checkout/deliverability?ids=` that #35
 * adds, so the page says the same thing as the payment step.
 *
 * Fail-OPEN on purpose for display only: if the endpoint does not exist yet (before #35), errors, or times out, the
 * listing is shown as before (`unknown`) — the server still refuses an undeliverable payment. It never says
 * "available" on its own authority, and it never says "out of stock": an unpayable listing is NOT a stock-out.
 */

export type ListingPurchasability = "payable" | "temporarily_unavailable" | "unknown"

/** Pure: the verdict for one listing from the endpoint's answer (null = no usable answer). */
export function purchasabilityFromAdvisory(
  listingId: string,
  answer: { unavailableProductIds?: unknown } | null
): ListingPurchasability {
  if (!answer || !Array.isArray(answer.unavailableProductIds)) return "unknown"
  return answer.unavailableProductIds.includes(listingId) ? "temporarily_unavailable" : "payable"
}

/** Pure: stock the buy buttons may use — 0 only when the listing is known to be unpayable. */
export function purchasableStock(stock: number, p: ListingPurchasability): number {
  return p === "temporarily_unavailable" ? 0 : stock
}

const TTL_MS = 60_000
const TIMEOUT_MS = 4_000
const memo = new Map<string, { at: number; value: ListingPurchasability }>()

/** Client: read the advisory endpoint (memoised 60 s per listing; never throws). */
export async function readListingPurchasability(
  listingId: string,
  fetchImpl: typeof fetch = fetch,
  now = Date.now(),
  /** `fresh`: skip the memo (after a refused payment — the page may have been open for a while). */
  options: { fresh?: boolean } = {}
): Promise<ListingPurchasability> {
  const id = listingId.trim()
  if (!id || id.length > 64) return "unknown"
  const hit = options.fresh ? undefined : memo.get(id)
  if (hit && now - hit.at < TTL_MS) return hit.value
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null
  const timer = ctrl ? setTimeout(() => ctrl.abort(), TIMEOUT_MS) : null
  try {
    const res = await fetchImpl(`/api/checkout/deliverability?ids=${encodeURIComponent(id)}`, {
      credentials: "include",
      signal: ctrl?.signal,
    })
    if (!res.ok) return "unknown" // 404 before #35 merges, 5xx: display as before, the payment gate decides
    const value = purchasabilityFromAdvisory(id, (await res.json().catch(() => null)) as { unavailableProductIds?: unknown } | null)
    if (value !== "unknown") memo.set(id, { at: now, value })
    return value
  } catch {
    return "unknown"
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** Test seam. */
export function clearListingPurchasabilityMemo() {
  memo.clear()
}
