/**
 * Never pay twice for the same photo during a visit: a SHA-256 of the compressed image keys
 *  - the requests IN FLIGHT (a double tap / double submit shares one call), and
 *  - the last successful results (retry, back-and-forth), at most 8 in all, tab memory only (nothing stored).
 * Failures are not cached: the next attempt calls again (after a rate limit, the shopper retries on purpose).
 */

const MAX_RESULTS = 8
const results = new Map<string, unknown>()
const inflight = new Map<string, Promise<unknown>>()

export async function visionCacheKey(dataUrl: string): Promise<string | null> {
  try {
    if (!dataUrl || typeof crypto === "undefined" || !crypto.subtle) return null
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(dataUrl))
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("")
  } catch {
    return null
  }
}

/**
 * Run `call` once per (scope, image). `call` resolves `{ ok, value }`; only `ok` values are remembered.
 * Without a key (no Web Crypto) the call simply runs.
 */
export async function dedupedVisionCall<T>(
  scope: string,
  key: string | null,
  call: () => Promise<{ ok: boolean; value: T }>
): Promise<{ ok: boolean; value: T; fromCache: boolean }> {
  if (!key) return { ...(await call()), fromCache: false }
  const k = `${scope}:${key}`
  if (results.has(k)) return { ok: true, value: results.get(k) as T, fromCache: true }
  const running = inflight.get(k) as Promise<{ ok: boolean; value: T }> | undefined
  if (running) return { ...(await running), fromCache: true }
  const p = call()
  inflight.set(k, p)
  try {
    const r = await p
    if (r.ok) {
      results.set(k, r.value)
      while (results.size > MAX_RESULTS) {
        const oldest = results.keys().next().value
        if (oldest === undefined) break
        results.delete(oldest)
      }
    }
    return { ...r, fromCache: false }
  } finally {
    inflight.delete(k)
  }
}

/** Test seam. */
export function resetVisionRequestCache() {
  results.clear()
  inflight.clear()
}
