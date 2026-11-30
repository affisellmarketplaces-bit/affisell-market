import "server-only"

import { unstable_cache } from "next/cache"

import { logBusiness } from "@/lib/business-log"

/**
 * Last-good cache: serve the last successful result while the database is briefly unreachable — for a BOUNDED time.
 *
 * WHY
 *  On 2026-11-30 at 17:57, the first requests of a fresh production deployment could not reach Neon: the Prisma circuit
 *  breaker opened and every home loader of that render failed. Loaders written in the "Safe" style catch the error and
 *  return `[]` / zeros INSIDE `unstable_cache`, so that degraded answer was cached and served as if the catalogue were
 *  empty. Loaders that throw get the opposite problem: Next keeps serving the previous entry after a failed revalidation
 *  (`unstable-cache.js`: "Return the stale value on error") with NO age limit — after a long outage, hours-old prices.
 *
 * WHAT THIS DOES
 *  - The loader runs inside `unstable_cache` and MUST throw on failure: an error is never stored, a legitimate empty
 *    result is.
 *  - Each stored value carries the time it was computed (`generatedAtMs`). Next's own stale-if-error then keeps the
 *    last good entry through an outage, and this wrapper decides at READ time whether it is still acceptable:
 *      fresh       age ≤ revalidateSec (+ grace)        → served
 *      stale       age ≤ maxStaleSec                    → served, logged (outage or normal stale-while-revalidate)
 *      expired     age >  maxStaleSec                   → NOT served: fallback (never present old prices as current)
 *      unavailable nothing stored and the loader failed → fallback, nothing stored
 *  - `maxStaleSec` is per data set: short where prices / stock / deadlines are shown, longer for counts and shop lists.
 *  - Logs `[last_good]` once per key and state per minute per process (an outage does not produce a log storm). Only
 *    `error.name` and a Prisma code are logged — never a message (it can contain query text), a value or a secret.
 *
 * WHAT IT IS NOT
 *  - Not a cross-instance memory: it relies on Next's data cache (shared on Vercel), so a key that was never computed
 *    successfully has nothing to fall back to.
 *  - Not a de-duplication of concurrent misses (see lib/home-bucket-cache.ts for that).
 *  - Never call it from inside another `unstable_cache` callback: nested calls bypass the cache.
 */

export const LAST_GOOD_LOG_MODULE = "last_good"
const FRESH_GRACE_MS = 5_000
const LOG_THROTTLE_MS = 60_000

export type LastGoodState = "fresh" | "stale" | "expired" | "unavailable"

export type LastGoodResult<T> = {
  value: T
  state: LastGoodState
  /** Age of the served (or rejected) entry in seconds; null when nothing was stored. */
  ageSec: number | null
}

type Stored<T> = { v: 1; value: T; generatedAtMs: number }

type CacheFn = typeof unstable_cache

export type LastGoodOptions<A extends unknown[], T> = {
  /** Log label and first key part, e.g. "home_listings". */
  name: string
  /** Bump to abandon every stored entry (shape change). */
  version: string
  /** Key parts that identify the arguments. Default: the JSON of the arguments. */
  keyParts?: (...args: A) => string[]
  revalidateSec: number
  /** Oldest entry still allowed to be shown during an outage. Must be ≥ revalidateSec. */
  maxStaleSec: number
  tags: string[]
  /** The loader that THROWS on failure (never a "Safe" variant). */
  load: (...args: A) => Promise<T>
  /** What to show when nothing acceptable is available (usually an empty list: the section is hidden). */
  fallback: (...args: A) => T
  /** Tests only. */
  cacheFn?: CacheFn
  now?: () => number
}

const lastLogAt = new Map<string, number>()

function describeError(error: unknown): Record<string, string | undefined> {
  try {
    const name = error instanceof Error ? error.name : typeof error
    const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined
    return {
      error_name: String(name).slice(0, 60),
      error_code: typeof code === "string" && /^P\d{4}$/.test(code) ? code : undefined,
    }
  } catch {
    return { error_name: "unknown" }
  }
}

function emitThrottled(
  key: string,
  state: LastGoodState,
  nowMs: number,
  fields: Record<string, string | number | undefined>,
): void {
  const throttleKey = `${key}|${state}`
  const last = lastLogAt.get(throttleKey) ?? 0
  if (nowMs - last < LOG_THROTTLE_MS) return
  lastLogAt.set(throttleKey, nowMs)
  try {
    logBusiness(LAST_GOOD_LOG_MODULE, { event: state, key, ts: new Date(nowMs).toISOString(), ...fields })
  } catch {
    /* a diagnostic failure must never affect the request */
  }
}

function isStored<T>(x: unknown): x is Stored<T> {
  return (
    typeof x === "object" &&
    x !== null &&
    (x as Stored<T>).v === 1 &&
    typeof (x as Stored<T>).generatedAtMs === "number" &&
    Number.isFinite((x as Stored<T>).generatedAtMs) &&
    "value" in (x as object)
  )
}

/** Pure decision, exported for tests: which state an entry of this age is in. */
export function classifyAge(ageMs: number, revalidateSec: number, maxStaleSec: number): Exclude<LastGoodState, "unavailable"> {
  if (ageMs <= revalidateSec * 1000 + FRESH_GRACE_MS) return "fresh"
  if (ageMs <= maxStaleSec * 1000) return "stale"
  return "expired"
}

export function createLastGoodLoader<A extends unknown[], T>(
  options: LastGoodOptions<A, T>,
): (...args: A) => Promise<LastGoodResult<T>> {
  const { name, version, revalidateSec, maxStaleSec, tags, load, fallback } = options
  if (!(maxStaleSec >= revalidateSec)) throw new Error(`[last_good] ${name}: maxStaleSec must be ≥ revalidateSec`)
  const cacheFn = options.cacheFn ?? unstable_cache
  const now = options.now ?? Date.now

  return async (...args: A): Promise<LastGoodResult<T>> => {
    // Every argument must be in the key: explicit parts when given, otherwise the serialised arguments. The loader is
    // closed over its arguments, so the key never depends on how a cache implementation forwards them.
    const argParts = options.keyParts ? options.keyParts(...args) : args.length > 0 ? [JSON.stringify(args)] : []
    const parts = [name, version, ...argParts]
    const key = parts.join(":")
    const compute = async (): Promise<Stored<T>> => ({ v: 1, value: await load(...args), generatedAtMs: now() })
    let entry: unknown
    try {
      entry = await cacheFn(compute, parts, { revalidate: revalidateSec, tags })()
    } catch (error) {
      emitThrottled(key, "unavailable", now(), describeError(error))
      return { value: fallback(...args), state: "unavailable", ageSec: null }
    }
    const t = now()
    if (!isStored<T>(entry)) {
      emitThrottled(key, "expired", t, { reason: "malformed_entry" })
      return { value: fallback(...args), state: "expired", ageSec: null }
    }
    const ageMs = Math.max(0, t - entry.generatedAtMs)
    const state = classifyAge(ageMs, revalidateSec, maxStaleSec)
    const ageSec = Math.round(ageMs / 1000)
    if (state === "expired") {
      emitThrottled(key, "expired", t, { age_s: ageSec, max_stale_s: maxStaleSec })
      return { value: fallback(...args), state, ageSec }
    }
    if (state === "stale") emitThrottled(key, "stale", t, { age_s: ageSec, max_stale_s: maxStaleSec })
    return { value: entry.value, state, ageSec }
  }
}

/** @internal tests only */
export function __resetLastGoodLogThrottleForTests(): void {
  lastLogAt.clear()
}
