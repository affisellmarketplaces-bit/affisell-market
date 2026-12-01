/**
 * Shared counter store for `rateLimitResponseAsync` — one quota across every serverless instance.
 *
 * Why this exists (2026-12-01, reproduced on a real redis-server):
 *  1. The old path reused the BullMQ ioredis connection (`maxRetriesPerRequest: null`): with Redis unreachable a command
 *     waits FOREVER, so the try/catch "fallback to memory" never ran and the request hung until the function timeout.
 *  2. `INCR` then `EXPIRE` were two round-trips: a failure between them left a counter with NO expiry, i.e. a visitor
 *     blocked for good (429 "Retry-After: 60" forever).
 *  3. Production uses Upstash REST (try-on, firewall bans), not `REDIS_URL`: there the async limiter was in-memory per
 *     instance, so the real ceiling grew with the number of warm instances.
 *
 * Contract:
 *  - One atomic Lua script (INCR + PTTL + PEXPIRE): a counter can never outlive its window, and a counter left without
 *    a TTL by the old code heals itself on its next hit.
 *  - Hard deadline per check (default 250 ms) and a 30 s circuit breaker after a failure: a slow or dead store costs one
 *    request at most 250 ms, then nothing, until it answers again.
 *  - On any store failure the caller falls back to the per-instance memory limiter (never fail-OPEN — the route keeps a
 *    limit — and never fail-CLOSED — a Redis outage never turns into 429s for real buyers).
 *  - Keys are hashed before they leave the process: no raw IP or user id is stored at the Redis provider.
 *
 * Rollout switch `RATE_LIMIT_STORE` (read per call, flip it on Vercel without a deploy):
 *  - `legacy` (DEFAULT) — exactly today's choice of store: `REDIS_URL` when set (now fail-fast + atomic), else memory.
 *    Upstash is NOT used, so merging this changes nothing on a deployment without `REDIS_URL`.
 *  - `shadow` — decides like `legacy`, ALSO counts in the shared store and logs `[rate-limit] shadow_would_block` when
 *    the shared quota would have refused a request that memory let through. Measures the effect before enforcing.
 *  - `shared` — decides with the shared store (Upstash REST first, then `REDIS_URL`), memory on failure.
 *  Anything else = `legacy` (a typo never tightens limits).
 */
import { createHash } from "node:crypto"

export type CounterResult = { count: number; resetInMs: number }

export type CounterStore = {
  readonly name: "upstash" | "redis"
  /** Atomically increments `key` and returns the new count + time left in the window. */
  hit(key: string, windowMs: number): Promise<CounterResult>
}

export type RateLimitStoreMode = "legacy" | "shadow" | "shared"

export function rateLimitStoreMode(env: NodeJS.ProcessEnv = process.env): RateLimitStoreMode {
  const v = env.RATE_LIMIT_STORE?.trim().toLowerCase()
  return v === "shadow" || v === "shared" ? v : "legacy"
}

/**
 * INCR + PTTL + PEXPIRE in one round-trip. A key without TTL (left by the old two-step code) gets one now; a key holding
 * garbage (non-integer, wrong type) is reset instead of failing — one corrupted counter used to open the breaker and
 * disable the shared quota for EVERY visitor for 30 s (reproduced on a real redis-server, 2026-12-01).
 */
export const HIT_SCRIPT = `local ok, c = pcall(redis.call, 'INCR', KEYS[1])
if not ok then
  redis.call('DEL', KEYS[1])
  c = redis.call('INCR', KEYS[1])
end
local t = redis.call('PTTL', KEYS[1])
if c == 1 or t < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  t = tonumber(ARGV[1])
end
return {c, t}`

export function storeKey(prefix: string, key: string): string {
  const digest = createHash("sha256").update(`${prefix}\u0000${key}`).digest("hex").slice(0, 32)
  return `rl2:${prefix}:${digest}`
}

function parseHit(raw: unknown, windowMs: number): CounterResult {
  if (!Array.isArray(raw) || raw.length < 2) throw new Error("rate-limit store: unexpected script reply")
  const count = Number(raw[0])
  const ttl = Number(raw[1])
  if (!Number.isFinite(count) || count < 1) throw new Error("rate-limit store: bad count")
  return { count, resetInMs: Number.isFinite(ttl) && ttl > 0 ? ttl : windowMs }
}

// ---------------------------------------------------------------------------------------------------------- Upstash

type UpstashLike = { eval(script: string, keys: string[], args: string[]): Promise<unknown> }

export function upstashRestConfig(env: NodeJS.ProcessEnv = process.env): { url: string; token: string } | null {
  const url = (env.UPSTASH_REDIS_REST_URL || env.KV_REST_API_URL)?.trim()
  const token = (env.UPSTASH_REDIS_REST_TOKEN || env.KV_REST_API_TOKEN)?.trim()
  return url && token ? { url, token } : null
}

export function upstashCounterStore(client: UpstashLike): CounterStore {
  return {
    name: "upstash",
    async hit(key, windowMs) {
      return parseHit(await client.eval(HIT_SCRIPT, [key], [String(windowMs)]), windowMs)
    },
  }
}

// ------------------------------------------------------------------------------------------------------ REDIS_URL

type IoRedisLike = {
  status: string
  connect(): Promise<unknown>
  eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown>
}

export function ioredisCounterStore(conn: IoRedisLike): CounterStore {
  // One shared connect() for concurrent first hits: without an offline queue, a command sent while the socket is still
  // connecting fails ("Stream isn't writeable") — found by the real-Redis test with 50 concurrent hits.
  let connecting: Promise<unknown> | null = null
  const ready = async () => {
    if (conn.status === "ready") return
    if (conn.status === "wait" || conn.status === "end" || conn.status === "close") {
      connecting ??= conn.connect().finally(() => {
        connecting = null
      })
    }
    if (connecting) await connecting
  }
  return {
    name: "redis",
    async hit(key, windowMs) {
      await ready()
      return parseHit(await conn.eval(HIT_SCRIPT, 1, key, windowMs), windowMs)
    },
  }
}

/**
 * A connection of its own — NOT the BullMQ one: BullMQ needs `maxRetriesPerRequest: null` (wait forever), a limiter
 * needs the opposite. No offline queue, short timeouts: a command fails fast instead of waiting for a reconnect.
 */
export async function createFailFastIoredis(url: string): Promise<IoRedisLike> {
  const { default: IORedis } = await import("ioredis")
  const conn = new IORedis(url, {
    lazyConnect: true,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 0,
    connectTimeout: 1_000,
    commandTimeout: 300,
    retryStrategy: (times: number) => Math.min(times * 200, 2_000),
  })
  conn.on("error", () => undefined) // reported by the caller's fallback log, never an unhandled 'error' event
  return conn as unknown as IoRedisLike
}

// ------------------------------------------------------------------------------------------- deadline + breaker

export class StoreDeadlineError extends Error {
  constructor(ms: number) {
    super(`rate-limit store: no answer within ${ms} ms`)
    this.name = "StoreDeadlineError"
  }
}

export function withDeadline<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new StoreDeadlineError(ms)), ms)
  })
  return Promise.race([p, deadline]).finally(() => clearTimeout(timer))
}

/** Deadline, refused/reset/closed connection, DNS, fetch failure → the store is unavailable. */
export function isTransportFailure(err: unknown): boolean {
  if (!(err instanceof Error)) return true
  if (err instanceof StoreDeadlineError) return true
  if (err.name === "ReplyError" || /^(ERR|WRONGTYPE|NOSCRIPT)\b/.test(err.message)) return false
  if (/unexpected script reply|bad count/.test(err.message)) return false
  return true
}

export type GuardedStore = {
  readonly name: CounterStore["name"]
  /** null = the store did not answer (failure, deadline or breaker open): use the local fallback. */
  tryHit(key: string, windowMs: number): Promise<CounterResult | null>
}

export function guardStore(
  store: CounterStore,
  opts: { deadlineMs?: number; breakerMs?: number; now?: () => number; log?: (line: Record<string, unknown>) => void } = {},
): GuardedStore {
  const deadlineMs = opts.deadlineMs ?? 250
  const breakerMs = opts.breakerMs ?? 30_000
  const now = opts.now ?? Date.now
  const log = opts.log ?? ((line) => console.warn("[rate-limit]", line))
  let openUntil = 0
  return {
    name: store.name,
    async tryHit(key, windowMs) {
      if (now() < openUntil) return null
      try {
        return await withDeadline(store.hit(key, windowMs), deadlineMs)
      } catch (err) {
        // Only a transport failure (deadline, connection) says the STORE is sick. A command error concerns one key:
        // fall back for this call, never switch the shared quota off for everyone.
        if (!isTransportFailure(err)) {
          log({ result: "store_command_error_local_fallback", store: store.name, error: err instanceof Error ? err.name : "unknown" })
          return null
        }
        openUntil = now() + breakerMs
        log({
          result: "store_unavailable_local_fallback",
          store: store.name,
          error: err instanceof Error ? err.name : "unknown",
          retryInSec: Math.round(breakerMs / 1000),
        })
        return null
      }
    },
  }
}
