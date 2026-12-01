import { NextResponse } from "next/server"
import { clientIpFromRequest } from "@/lib/request-client-meta"

import { getRedisUrl } from "@/lib/auto-order/redis"
import { mustEnforceProductionSecrets } from "@/lib/require-production-secret"
import {
  createFailFastIoredis,
  guardStore,
  ioredisCounterStore,
  rateLimitStoreMode,
  storeKey,
  upstashCounterStore,
  upstashRestConfig,
  type CounterResult,
  type GuardedStore,
} from "@/lib/rate-limit-store"

type Bucket = { resetAt: number; count: number }

const buckets = new Map<string, Bucket>()
let warnedMemoryFallbackNoRedis = false

function warnMemoryFallbackNoRedisOnce(): void {
  if (warnedMemoryFallbackNoRedis) return
  if (!mustEnforceProductionSecrets()) return
  warnedMemoryFallbackNoRedis = true
  console.warn("[rate-limit]", {
    result: "memory_fallback_no_redis",
    hint: "Set REDIS_URL for distributed limits on Vercel",
  })
}

/** Test helper — reset one-shot prod warning. */
export function resetRateLimitMemoryFallbackWarnForTests(): void {
  warnedMemoryFallbackNoRedis = false
}

/** Client key: prefer authenticated user id, else first IP from proxies. */
export function rateLimitClientKey(req: Request, userId?: string | null): string {
  if (userId) return `user:${userId}`
  // Behind Cloudflare, x-forwarded-for is the Cloudflare EDGE: one bucket per PoP. clientIpFromRequest uses the
  // firewall's rule (cf-connecting-ip, believed only from a Cloudflare edge).
  return `ip:${clientIpFromRequest(req)}`
}

/**
 * Fixed-window limiter (in-memory). Fine for single-node / dev; in serverless use Redis when REDIS_URL is set.
 * @returns 429 NextResponse or null when allowed.
 */
export function consumeRateLimit(
  key: string,
  opts: { limit: number; windowMs: number; prefix?: string }
): { ok: true } | { ok: false; retrySec: number } {
  const mapKey = `${opts.prefix ?? "rl"}:${key}`
  const now = Date.now()
  const b = buckets.get(mapKey)
  if (!b || now >= b.resetAt) {
    buckets.set(mapKey, { resetAt: now + opts.windowMs, count: 1 })
    return { ok: true }
  }
  if (b.count >= opts.limit) {
    const retrySec = Math.max(1, Math.ceil((b.resetAt - now) / 1000))
    return { ok: false, retrySec }
  }
  b.count += 1
  return { ok: true }
}

export function rateLimitResponse(
  key: string,
  opts: { limit: number; windowMs: number; prefix?: string }
): NextResponse | null {
  const result = consumeRateLimit(key, opts)
  if (result.ok) return null
  return tooManyRequestsResponse(result.retrySec)
}

function tooManyRequestsResponse(retrySec: number): NextResponse {
  return NextResponse.json(
    { error: "rate_limit", retry_after_sec: retrySec },
    {
      status: 429,
      headers: { "Retry-After": String(retrySec) },
    }
  )
}

type StoreSlot = { url: string; guarded: GuardedStore | null }
let ioredisSlot: StoreSlot | null = null
let upstashSlot: StoreSlot | null = null

/** `REDIS_URL` store — its own fail-fast connection, never the BullMQ one (see lib/rate-limit-store.ts). */
async function redisUrlStore(): Promise<GuardedStore | null> {
  const url = getRedisUrl()
  if (!url) return null
  if (ioredisSlot?.url !== url) {
    ioredisSlot = { url, guarded: guardStore(ioredisCounterStore(await createFailFastIoredis(url))) }
  }
  return ioredisSlot.guarded
}

async function upstashStore(): Promise<GuardedStore | null> {
  const cfg = upstashRestConfig()
  if (!cfg) return null
  if (upstashSlot?.url !== cfg.url) {
    const { Redis } = await import("@upstash/redis")
    const client = new Redis({ url: cfg.url, token: cfg.token, retry: false })
    upstashSlot = { url: cfg.url, guarded: guardStore(upstashCounterStore(client)) }
  }
  return upstashSlot.guarded
}

/** Test helper — forget cached store connections. */
export function resetRateLimitStoresForTests(): void {
  ioredisSlot = null
  upstashSlot = null
}

function verdict(hit: CounterResult, limit: number): NextResponse | null {
  if (hit.count <= limit) return null
  return tooManyRequestsResponse(Math.max(1, Math.ceil(hit.resetInMs / 1000)))
}

/**
 * Limit shared by every instance when a store is available; the per-instance memory limiter otherwise.
 * `RATE_LIMIT_STORE` = `legacy` (default: REDIS_URL if set, else memory — today's behaviour) | `shadow` | `shared`;
 * see lib/rate-limit-store.ts. A slow or dead store costs one request ≤ 250 ms, then is skipped for 30 s; it never
 * hangs a request and never turns an outage into 429s.
 */
export async function rateLimitResponseAsync(
  key: string,
  opts: { limit: number; windowMs: number; prefix?: string }
): Promise<NextResponse | null> {
  const prefix = opts.prefix ?? "rl"
  const mode = rateLimitStoreMode()
  const decisionStore = mode === "shared" ? ((await upstashStore()) ?? (await redisUrlStore())) : await redisUrlStore()

  if (!decisionStore) {
    warnMemoryFallbackNoRedisOnce()
    const local = rateLimitResponse(key, opts)
    if (mode === "shadow") {
      const shared = await upstashStore()
      const hit = shared ? await shared.tryHit(storeKey(prefix, key), opts.windowMs) : null
      if (hit && hit.count > opts.limit && !local) {
        console.warn("[rate-limit]", { result: "shadow_would_block", prefix, count: hit.count, limit: opts.limit })
      }
    }
    return local
  }

  const hit = await decisionStore.tryHit(storeKey(prefix, key), opts.windowMs)
  if (!hit) return rateLimitResponse(key, opts)
  return verdict(hit, opts.limit)
}
