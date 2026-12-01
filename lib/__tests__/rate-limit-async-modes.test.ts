import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * rateLimitResponseAsync + RATE_LIMIT_STORE. The default (`legacy`) must keep today's behaviour on a deployment without
 * REDIS_URL — memory only, Upstash untouched — so merging changes nothing until the owner flips the switch.
 */
const up = vi.hoisted(() => ({
  calls: 0,
  fail: false,
  data: new Map<string, number>(),
}))
vi.mock("@upstash/redis", () => ({
  Redis: class {
    async eval(_s: string, keys: string[], args: string[]) {
      up.calls += 1
      if (up.fail) throw new Error("upstash down")
      const c = (up.data.get(keys[0]!) ?? 0) + 1
      up.data.set(keys[0]!, c)
      return [c, Number(args[0])]
    }
  },
}))

import { rateLimitResponseAsync, resetRateLimitStoresForTests } from "@/lib/api-rate-limit"

const ENV = { ...process.env }
beforeEach(() => {
  up.calls = 0
  up.fail = false
  up.data.clear()
  resetRateLimitStoresForTests()
  delete process.env.REDIS_URL
  process.env.UPSTASH_REDIS_REST_URL = "https://example.upstash.io"
  process.env.UPSTASH_REDIS_REST_TOKEN = "t"
})
afterEach(() => {
  process.env = { ...ENV }
  vi.restoreAllMocks()
})

const opts = (prefix: string) => ({ limit: 2, windowMs: 60_000, prefix })
const key = () => `ip:${Math.random()}`

describe("RATE_LIMIT_STORE", () => {
  it("legacy (default): memory only, Upstash is never called", async () => {
    delete process.env.RATE_LIMIT_STORE
    const k = key()
    expect(await rateLimitResponseAsync(k, opts("a"))).toBeNull()
    expect(await rateLimitResponseAsync(k, opts("a"))).toBeNull()
    expect((await rateLimitResponseAsync(k, opts("a")))?.status).toBe(429)
    expect(up.calls).toBe(0)
  })

  it("shared: the quota lives in the store, so another instance's hits count (simulated by pre-filling it)", async () => {
    process.env.RATE_LIMIT_STORE = "shared"
    const k = key()
    expect(await rateLimitResponseAsync(k, opts("b"))).toBeNull()
    for (const v of up.data.keys()) up.data.set(v, 5) // 5 hits made on other instances
    const res = await rateLimitResponseAsync(k, opts("b"))
    expect(res?.status).toBe(429)
    expect(res?.headers.get("retry-after")).toBe("60")
  })

  it("shared + store down: memory limiter takes over (route still limited, buyers not blocked)", async () => {
    process.env.RATE_LIMIT_STORE = "shared"
    up.fail = true
    vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const k = key()
    expect(await rateLimitResponseAsync(k, opts("c"))).toBeNull()
    expect(await rateLimitResponseAsync(k, opts("c"))).toBeNull()
    expect((await rateLimitResponseAsync(k, opts("c")))?.status).toBe(429)
    expect(up.calls).toBe(1) // breaker: the dead store is not hit again for 30 s
  })

  it("shadow: decides with memory, logs what the shared quota would have refused", async () => {
    process.env.RATE_LIMIT_STORE = "shadow"
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const k = key()
    expect(await rateLimitResponseAsync(k, opts("d"))).toBeNull()
    for (const v of up.data.keys()) up.data.set(v, 5)
    expect(await rateLimitResponseAsync(k, opts("d"))).toBeNull() // memory still allows
    expect(warn).toHaveBeenCalledWith("[rate-limit]", expect.objectContaining({ result: "shadow_would_block", prefix: "d" }))
    expect(JSON.stringify(warn.mock.calls)).not.toContain(k)
  })

  it("typo in the switch = legacy", async () => {
    process.env.RATE_LIMIT_STORE = "sharde"
    await rateLimitResponseAsync(key(), opts("e"))
    expect(up.calls).toBe(0)
  })
})
