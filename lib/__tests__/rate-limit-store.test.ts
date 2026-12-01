import { spawnSync } from "node:child_process"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  createFailFastIoredis,
  guardStore,
  HIT_SCRIPT,
  ioredisCounterStore,
  rateLimitStoreMode,
  storeKey,
  upstashCounterStore,
  type CounterStore,
} from "@/lib/rate-limit-store"

/**
 * Rate-limit store (2026-12-01). Two defects were reproduced on a real redis-server before this fix:
 *  - the old path used the BullMQ connection (`maxRetriesPerRequest: null`): Redis paused → the request was still
 *    pending after 8 s, the "memory fallback" never ran;
 *  - INCR then EXPIRE in two round-trips: a counter left without TTL answered 429 forever.
 */

// ---------------------------------------------------------------- a Lua-less model of the script, for unit tests
function fakeRedis() {
  const data = new Map<string, { v: number; expAt: number | null }>()
  let now = 0
  const run = (key: string, windowMs: number): [number, number] => {
    const cur = data.get(key)
    const alive = cur && (cur.expAt === null || cur.expAt > now) ? cur : undefined
    const c = (alive?.v ?? 0) + 1
    let expAt = alive?.expAt ?? null
    let t = expAt === null ? -1 : expAt - now
    if (c === 1 || t < 0) {
      expAt = now + windowMs
      t = windowMs
    }
    data.set(key, { v: c, expAt })
    return [c, t]
  }
  return { data, run, advance: (ms: number) => (now += ms) }
}

describe("rateLimitStoreMode — a typo never tightens limits", () => {
  it.each([
    [undefined, "legacy"],
    ["", "legacy"],
    ["shadow", "shadow"],
    [" SHARED ", "shared"],
    ["share", "legacy"],
    ["on", "legacy"],
  ])("%s → %s", (raw, mode) => {
    expect(rateLimitStoreMode({ RATE_LIMIT_STORE: raw } as unknown as NodeJS.ProcessEnv)).toBe(mode)
  })
})

describe("storeKey — no raw IP or user id leaves the process", () => {
  it("hashes, keeps the route prefix readable, separates routes", () => {
    const k = storeKey("dona-public", "ip:203.0.113.5")
    expect(k).toMatch(/^rl2:dona-public:[0-9a-f]{32}$/)
    expect(k).not.toContain("203.0.113.5")
    expect(storeKey("dona-public", "ip:203.0.113.5")).toBe(k)
    expect(storeKey("visual-search", "ip:203.0.113.5")).not.toBe(k)
  })
})

describe("Upstash store — script contract", () => {
  it("sends the atomic script with the window and parses [count, ttl]", async () => {
    const r = fakeRedis()
    const client = { eval: vi.fn(async (_s: string, keys: string[], args: string[]) => r.run(keys[0]!, Number(args[0]))) }
    const store = upstashCounterStore(client)
    expect(await store.hit("k", 60_000)).toEqual({ count: 1, resetInMs: 60_000 })
    r.advance(10_000)
    expect(await store.hit("k", 60_000)).toEqual({ count: 2, resetInMs: 50_000 })
    expect(client.eval.mock.calls[0]![0]).toBe(HIT_SCRIPT)
  })

  it("a counter left without TTL by the old code heals on its next hit", async () => {
    const r = fakeRedis()
    r.data.set("k", { v: 99, expAt: null })
    const store = upstashCounterStore({ eval: async (_s, keys, args) => r.run(keys[0]!, Number(args[0])) })
    const hit = await store.hit("k", 60_000)
    expect(hit.resetInMs).toBe(60_000)
    r.advance(60_001)
    expect((await store.hit("k", 60_000)).count).toBe(1)
  })

  it("a malformed reply is a store failure, never a count", async () => {
    const store = upstashCounterStore({ eval: async () => "OK" })
    await expect(store.hit("k", 1000)).rejects.toThrow(/unexpected script reply/)
  })
})

describe("guardStore — deadline + breaker: never hang, never hammer a dead store", () => {
  it("a store that never answers costs one request ≤ deadline, then is skipped until the breaker closes", async () => {
    let t = 0
    const hang: CounterStore = { name: "upstash", hit: vi.fn(() => new Promise<never>(() => undefined)) }
    const logs: Record<string, unknown>[] = []
    const g = guardStore(hang, { deadlineMs: 30, breakerMs: 30_000, now: () => t, log: (l) => logs.push(l) })
    const t0 = Date.now()
    expect(await g.tryHit("k", 1000)).toBeNull()
    expect(Date.now() - t0).toBeLessThan(500)
    expect(await g.tryHit("k", 1000)).toBeNull()
    expect(hang.hit).toHaveBeenCalledTimes(1)
    expect(logs).toEqual([
      { result: "store_unavailable_local_fallback", store: "upstash", error: "StoreDeadlineError", retryInSec: 30 },
    ])
    t = 30_001
    await g.tryHit("k", 1000)
    expect(hang.hit).toHaveBeenCalledTimes(2)
  })

  it("an error is a fallback (null), never a thrown error and never a 'blocked'", async () => {
    const g = guardStore({ name: "redis", hit: async () => Promise.reject(new Error("ECONNREFUSED")) }, { log: () => undefined })
    await expect(g.tryHit("k", 1000)).resolves.toBeNull()
  })
})

// --------------------------------------------------------------------------- real redis-server (when available)
const hasRedis = spawnSync("redis-server", ["--version"]).status === 0
// a fresh port per test: a server stopped by the previous test may still hold its port for a moment
let PORT = 56390 + Math.floor(Math.random() * 500)

describe.skipIf(!hasRedis)("REDIS_URL store against a real redis-server", () => {
  let pid = 0
  beforeEach(async () => {
    PORT += 1
    const r = spawnSync("redis-server", ["--port", String(PORT), "--save", "", "--daemonize", "yes", "--pidfile", `/tmp/rl-test-${PORT}.pid`])
    expect(r.status).toBe(0)
    await new Promise((res) => setTimeout(res, 300))
    pid = Number(spawnSync("cat", [`/tmp/rl-test-${PORT}.pid`]).stdout.toString().trim())
  })
  afterEach(() => {
    if (pid) {
      try {
        process.kill(pid, "SIGCONT")
        process.kill(pid, "SIGTERM")
      } catch {
        /* already gone */
      }
    }
  })

  it("counts atomically across 50 concurrent hits and always sets the TTL", async () => {
    const store = ioredisCounterStore(await createFailFastIoredis(`redis://127.0.0.1:${PORT}`))
    const hits = await Promise.all(Array.from({ length: 50 }, () => store.hit("rl2:t:a", 60_000)))
    expect(hits.map((h) => h.count).sort((a, b) => a - b)).toEqual(Array.from({ length: 50 }, (_, i) => i + 1))
    const ttl = Number(spawnSync("redis-cli", ["-p", String(PORT), "pttl", "rl2:t:a"]).stdout.toString())
    expect(ttl).toBeGreaterThan(55_000)
  })

  it("heals a key the old two-step code left without TTL (the forever-429)", async () => {
    spawnSync("redis-cli", ["-p", String(PORT), "set", "rl2:t:stuck", "99"])
    const store = ioredisCounterStore(await createFailFastIoredis(`redis://127.0.0.1:${PORT}`))
    expect((await store.hit("rl2:t:stuck", 2_000)).resetInMs).toBe(2_000)
    const ttl = Number(spawnSync("redis-cli", ["-p", String(PORT), "pttl", "rl2:t:stuck"]).stdout.toString())
    expect(ttl).toBeGreaterThan(0)
  })

  it("Redis frozen (SIGSTOP): the guarded check returns within the deadline instead of hanging", async () => {
    const g = guardStore(ioredisCounterStore(await createFailFastIoredis(`redis://127.0.0.1:${PORT}`)), {
      deadlineMs: 250,
      log: () => undefined,
    })
    expect(await g.tryHit("rl2:t:b", 60_000)).toEqual({ count: 1, resetInMs: 60_000 })
    process.kill(pid, "SIGSTOP")
    const t0 = Date.now()
    expect(await g.tryHit("rl2:t:b", 60_000)).toBeNull()
    expect(Date.now() - t0).toBeLessThan(1_000)
  })
})
