import { readFileSync } from "node:fs"

import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))
const logs = vi.hoisted(() => [] as Array<{ module: string; payload: Record<string, unknown> }>)
vi.mock("@/lib/business-log", () => ({
  logBusiness: (module: string, payload: Record<string, unknown>) => logs.push({ module, payload }),
}))

import { __resetLastGoodLogThrottleForTests, classifyAge, createLastGoodLoader } from "@/lib/cache/last-good"

/**
 * A faithful model of Next's `unstable_cache` (node_modules/next/dist/server/web/spec-extension/unstable-cache.js):
 *  - fresh entry → returned, callback not run;
 *  - stale entry → callback re-run; on success the entry is replaced, on ERROR the STALE value is returned
 *    ("Return the stale value on error") and the entry is kept;
 *  - no entry → callback run; an error propagates and nothing is stored.
 * Values round-trip through JSON like the real data cache.
 */
function makeNextCache(clock: { t: number }) {
  const store = new Map<string, { body: string; at: number; revalidate: number }>()
  const calls = { cb: 0 }
  function unstable_cache<T>(cb: () => Promise<T>, keyParts: string[], options: { revalidate?: number | false }) {
    const key = keyParts.join("\u0000")
    const revalidate = typeof options.revalidate === "number" ? options.revalidate : Infinity
    return async (): Promise<T> => {
      const hit = store.get(key)
      if (hit && clock.t - hit.at < hit.revalidate * 1000) return JSON.parse(hit.body) as T
      calls.cb++
      try {
        const value = await cb()
        store.set(key, { body: JSON.stringify(value), at: clock.t, revalidate })
        return JSON.parse(JSON.stringify(value)) as T
      } catch (error) {
        if (hit) return JSON.parse(hit.body) as T
        throw error
      }
    }
  }
  return { store, calls, unstable_cache: unstable_cache as never }
}

const outage = () => Object.assign(new Error("Can't reach database server at ep-secret-host.neon.tech"), { code: "P1001" })

describe("classifyAge", () => {
  it("fresh within revalidate (+5 s grace), stale up to maxStale, expired beyond", () => {
    expect(classifyAge(0, 60, 900)).toBe("fresh")
    expect(classifyAge(65_000, 60, 900)).toBe("fresh")
    expect(classifyAge(65_001, 60, 900)).toBe("stale")
    expect(classifyAge(900_000, 60, 900)).toBe("stale")
    expect(classifyAge(900_001, 60, 900)).toBe("expired")
  })
})

describe("createLastGoodLoader — outage and recovery scenarios", () => {
  const clock = { t: Date.parse("2026-11-30T17:00:00Z") }
  let next: ReturnType<typeof makeNextCache>
  const load = vi.fn<(limit: number) => Promise<Array<{ id: string; priceCents: number }>>>()
  const make = () =>
    createLastGoodLoader<[number], Array<{ id: string; priceCents: number }>>({
      name: "test_listings",
      version: "v1",
      keyParts: (limit) => [String(limit)],
      revalidateSec: 60,
      maxStaleSec: 900,
      tags: ["home"],
      load,
      fallback: () => [],
      cacheFn: next.unstable_cache,
      now: () => clock.t,
    })

  beforeEach(() => {
    clock.t = Date.parse("2026-11-30T17:00:00Z")
    next = makeNextCache(clock)
    load.mockReset()
    logs.length = 0
    __resetLastGoodLogThrottleForTests()
  })

  it("normal operation: computed once, then served fresh from the cache", async () => {
    load.mockResolvedValue([{ id: "a", priceCents: 1999 }])
    const get = make()
    expect(await get(4)).toEqual({ value: [{ id: "a", priceCents: 1999 }], state: "fresh", ageSec: 0 })
    clock.t += 30_000
    expect((await get(4)).state).toBe("fresh")
    expect(load).toHaveBeenCalledTimes(1)
    expect(logs).toEqual([])
  })

  it("cold start + outage (the 2026-11-30 case): fallback shown, NOTHING stored, next call asks again", async () => {
    load.mockRejectedValueOnce(outage())
    const get = make()
    expect(await get(4)).toEqual({ value: [], state: "unavailable", ageSec: null })
    expect(next.store.size).toBe(0)

    load.mockResolvedValueOnce([{ id: "a", priceCents: 1999 }]) // recovery
    expect((await get(4)).state).toBe("fresh")
    expect(load).toHaveBeenCalledTimes(2)
  })

  it("outage after a good load: the last good value is served while it is younger than maxStale", async () => {
    load.mockResolvedValueOnce([{ id: "a", priceCents: 1999 }])
    const get = make()
    await get(4)
    load.mockRejectedValue(outage())

    clock.t += 5 * 60_000
    expect(await get(4)).toEqual({ value: [{ id: "a", priceCents: 1999 }], state: "stale", ageSec: 300 })
    clock.t += 9 * 60_000 // 14 min old
    expect((await get(4)).state).toBe("stale")
  })

  it("outage longer than maxStale: old prices are NOT shown any more, the fallback is", async () => {
    load.mockResolvedValueOnce([{ id: "a", priceCents: 1999 }])
    const get = make()
    await get(4)
    load.mockRejectedValue(outage())

    clock.t += 15 * 60_000 + 1_000
    expect(await get(4)).toEqual({ value: [], state: "expired", ageSec: 901 })
    // and the stale entry is still not overwritten by the failure (Next keeps it): on recovery, fresh data replaces it
    load.mockResolvedValueOnce([{ id: "a", priceCents: 2499 }])
    expect(await get(4)).toEqual({ value: [{ id: "a", priceCents: 2499 }], state: "fresh", ageSec: 0 })
  })

  it("a legitimate empty result IS cached (an empty catalogue is not an outage)", async () => {
    load.mockResolvedValue([])
    const get = make()
    await get(4)
    await get(4)
    expect(load).toHaveBeenCalledTimes(1)
    expect(next.store.size).toBe(1)
  })

  it("arguments are part of the key: two limits never share an entry", async () => {
    load.mockImplementation(async (limit) => Array.from({ length: limit }, (_, i) => ({ id: `p${i}`, priceCents: 1 })))
    const get = make()
    expect((await get(2)).value).toHaveLength(2)
    expect((await get(5)).value).toHaveLength(5)
    expect(load).toHaveBeenCalledTimes(2)
  })

  it("an entry of an older shape (no timestamp) is never served as current", async () => {
    const get = make()
    next.store.set(["test_listings", "v1", "4"].join("\u0000"), {
      body: JSON.stringify([{ id: "old", priceCents: 1 }]),
      at: clock.t,
      revalidate: 60,
    })
    expect(await get(4)).toEqual({ value: [], state: "expired", ageSec: null })
  })

  it("logs: one line per key and state per minute, with error name and Prisma code only — never the message", async () => {
    load.mockRejectedValue(outage())
    const get = make()
    for (let i = 0; i < 20; i++) await get(4) // a burst like 17:57:12
    expect(logs).toHaveLength(1)
    expect(logs[0]!.module).toBe("last_good")
    expect(logs[0]!.payload).toMatchObject({ event: "unavailable", key: "test_listings:v1:4", error_name: "Error", error_code: "P1001" })
    expect(JSON.stringify(logs)).not.toContain("neon.tech")
    clock.t += 61_000
    await get(4)
    expect(logs).toHaveLength(2)
  })

  it("refuses a configuration where maxStale is shorter than the refresh period", () => {
    expect(() =>
      createLastGoodLoader({ name: "x", version: "v1", revalidateSec: 120, maxStaleSec: 60, tags: [], load: async () => 1, fallback: () => 0 }),
    ).toThrow(/maxStaleSec/)
  })
})

describe("every home loader that shows data goes through the last-good cache (static)", () => {
  const files: Array<[string, RegExp]> = [
    ["lib/cache/home-products.ts", /maxStaleSec: HOME_LISTINGS_MAX_STALE_SEC/],
    ["lib/public-home-cache.ts", /name: "buyer_discover_cards"/],
    ["lib/home-flash-shops.server.ts", /name: "home_flash"/],
    ["lib/home-selection.server.ts", /name: "home_selection"/],
    ["lib/home-discovery.server.ts", /name: "home_discovery"/],
  ]
  it.each(files)("%s", (file, marker) => {
    const code = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "")
    expect(code).toMatch(marker)
    expect(code).not.toMatch(/\bunstable_cache\(/) // no unbounded cache left beside it
  })

  it("prices are never kept more than 15 min, flash deals 2 min", () => {
    const priced = ["lib/cache/home-products.ts", "lib/home-selection.server.ts", "lib/public-home-cache.ts"]
    for (const f of priced) {
      for (const m of readFileSync(f, "utf8").matchAll(/maxStaleSec:\s*(\d+)\s*\*\s*60\b/g)) {
        if (f.endsWith("public-home-cache.ts")) continue // its constants are checked below
        expect(Number(m[1]), f).toBeLessThanOrEqual(15)
      }
    }
    const bento = readFileSync("lib/public-home-cache.ts", "utf8")
    expect(bento).toMatch(/HOME_BENTO_PRICED_MAX_STALE_SEC = 15 \* 60/)
    for (const name of ["home_best_sellers_7d_bento", "buyer_discover_cards"]) {
      const block = bento.slice(bento.indexOf(`name: "${name}"`), bento.indexOf(`name: "${name}"`) + 400)
      expect(block, name).toMatch(/maxStaleSec: HOME_BENTO_PRICED_MAX_STALE_SEC/)
    }
    expect(readFileSync("lib/home-flash-shops.server.ts", "utf8")).toMatch(/HOME_FLASH_MAX_STALE_SEC = 120/)
  })
})
