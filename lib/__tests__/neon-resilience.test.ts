import { readFileSync } from "node:fs"

import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

/* ─────────────── b. post-deploy wake-up: pure core ─────────────── */

import { describeWarmError, warmDatabase } from "@/lib/db-warmup"

describe("warmDatabase — bounded, read-only by contract, never throws", () => {
  const fakeTime = () => {
    let t = 0
    return { now: () => t, sleep: async (ms: number) => void (t += ms), advance: (ms: number) => void (t += ms) }
  }

  it("stops at the first success", async () => {
    const clock = fakeTime()
    const probe = vi.fn().mockResolvedValue([{ "?column?": 1 }])
    const r = await warmDatabase({ runProbe: probe, now: clock.now, sleep: clock.sleep })
    expect(r.ok).toBe(true)
    expect(r.attempts).toHaveLength(1)
    expect(probe).toHaveBeenCalledTimes(1)
  })

  it("cold compute: fails twice, then answers — retried with 1 s / 2 s pauses", async () => {
    const clock = fakeTime()
    const err = Object.assign(new Error("Can't reach database server at ep-x.neon.tech"), { code: "P1001" })
    const probe = vi.fn().mockRejectedValueOnce(err).mockRejectedValueOnce(err).mockResolvedValue([])
    const r = await warmDatabase({ runProbe: probe, now: clock.now, sleep: clock.sleep })
    expect(r.ok).toBe(true)
    expect(r.attempts.map((a) => a.ok)).toEqual([false, false, true])
    expect(r.attempts[0]!.error).toBe("Error:P1001")
    expect(r.totalMs).toBe(3_000) // 1 s + 2 s of pause, probes instantaneous
    expect(JSON.stringify(r)).not.toContain("neon.tech") // no host, no message
  })

  it("database down: gives up after 4 attempts × 5 s with 1/2/4 s pauses (≤ 27 s) and RESOLVES (never throws)", async () => {
    vi.useFakeTimers()
    try {
      const probe = vi.fn(() => new Promise(() => {})) // hangs forever: every attempt must be cut by its timeout
      const pauses: number[] = []
      const p = warmDatabase({ runProbe: probe, sleep: async (ms) => void pauses.push(ms) })
      await vi.advanceTimersByTimeAsync(4 * 5_000)
      const r = await p
      expect(r.ok).toBe(false)
      expect(r.attempts).toHaveLength(4)
      expect(r.attempts.every((a) => a.error === "WarmTimeoutError")).toBe(true)
      expect(pauses).toEqual([1_000, 2_000, 4_000])
      expect(4 * 5_000 + pauses.reduce((a, b) => a + b, 0)).toBeLessThan(30_000) // the route's maxDuration
    } finally {
      vi.useRealTimers()
    }
  })

  it("clamps abusive options (attempts ≤ 6, timeout ≤ 10 s)", async () => {
    const probe = vi.fn().mockRejectedValue(new Error("x"))
    const r = await warmDatabase({ runProbe: probe, attempts: 50, sleep: async () => {} })
    expect(r.attempts).toHaveLength(6)
  })

  it("describeWarmError keeps the error name and a P-code only", () => {
    expect(describeWarmError(Object.assign(new TypeError("secret"), { code: "P1017" }))).toBe("TypeError:P1017")
    expect(describeWarmError(Object.assign(new Error("x"), { code: "postgres://u:p@h" }))).toBe("Error")
    expect(describeWarmError("boom")).toBe("string")
  })
})

/* ─────────────── b. the route: auth, SELECT 1 only, no cache ─────────────── */

const probeSql = vi.hoisted(() => [] as string[])
const db = vi.hoisted(() => ({ fail: 0 }))
vi.mock("@/lib/prisma", () => ({
  prisma: {
    $queryRaw: (strings: TemplateStringsArray) => {
      probeSql.push(strings.join("?"))
      if (db.fail > 0) {
        db.fail--
        return Promise.reject(Object.assign(new Error("unreachable"), { code: "P1001" }))
      }
      return Promise.resolve([{ ok: 1 }])
    },
  },
}))
const circuit = vi.hoisted(() => ({ cleared: 0 }))
vi.mock("@/lib/prisma-circuit-breaker", () => ({ clearPrismaCircuit: () => void circuit.cleared++ }))

import { GET as cronWarmRoute } from "@/app/api/cron/warm-db/route"
import { GET as warmRoute } from "@/app/api/health/warm/route"

describe.each([
  ["/api/health/warm", () => warmRoute],
  ["/api/cron/warm-db", () => cronWarmRoute],
])("GET %s", (_path, route) => {
  beforeEach(() => {
    probeSql.length = 0
    db.fail = 0
    circuit.cleared = 0
    process.env.CRON_SECRET = "test-secret-value"
    vi.spyOn(console, "log").mockImplementation(() => {})
  })
  const req = (auth?: string) =>
    new Request("https://affisell.com/api/health/warm", { headers: auth ? { authorization: auth } : {} }) as never

  it("refuses without the cron secret and touches no database", async () => {
    const res = await route()(req())
    expect(res.status).toBe(401)
    expect(probeSql).toEqual([])
  })

  it("with the secret: SELECT 1 only, 200, no-store, circuit cleared on success", async () => {
    const res = await route()(req("Bearer test-secret-value"))
    expect(res.status).toBe(200)
    expect(res.headers.get("cache-control")).toBe("no-store")
    expect(probeSql).toEqual(["SELECT 1"])
    expect(circuit.cleared).toBe(1)
    const body = (await res.json()) as { ok: boolean; attempts: unknown[] }
    expect(body.ok).toBe(true)
    expect(JSON.stringify(body)).not.toContain("test-secret-value")
  })

  it("recovers after a cold-start failure and reports the attempts", async () => {
    db.fail = 1
    const res = await route()(req("Bearer test-secret-value"))
    expect(res.status).toBe(200)
    const body = (await res.json()) as { attempts: Array<{ ok: boolean; error?: string }> }
    expect(body.attempts.map((a) => a.ok)).toEqual([false, true])
    expect(body.attempts[0]!.error).toBe("Error:P1001")
  }, 10_000)

  it("the handler sends no other statement than SELECT 1", () => {
    const src = readFileSync("lib/db-warm-route.ts", "utf8")
    const raw = [...src.matchAll(/\$(queryRaw|executeRaw)\w*`([^`]*)`/g)].map((m) => m[2])
    expect(raw).toEqual(["SELECT 1"])
    expect(src).not.toMatch(/\.(create|update|upsert|delete)\w*\(/)
    expect(src).not.toMatch(/\.count\(/) // the old listings count (a table read nobody needed) is gone
  })
})

/* ─────────────── b. the workflow can never block a deployment ─────────────── */

describe("the post-deploy caller reaches the route (2026-11-30: the bot shield answered 403 to curl)", () => {
  it("the workflow calls /api/cron/warm-db, a prefix the Humanoid Shield exempts", () => {
    const yml = readFileSync(".github/workflows/post-deploy-warm.yml", "utf8")
    expect(yml).toContain('"${BASE}/api/cron/warm-db"')
    const proxy = readFileSync("proxy.ts", "utf8")
    const exempt = proxy.slice(proxy.indexOf("function isShieldExemptPath"), proxy.indexOf("function isShieldExemptPath") + 600)
    expect(exempt).toContain('barePath.startsWith("/api/cron/")')
  })
  it("both routes only delegate to the shared, secret-checking handler", () => {
    for (const f of ["app/api/cron/warm-db/route.ts", "app/api/health/warm/route.ts"]) {
      const src = readFileSync(f, "utf8")
      expect(src, f).toMatch(/return handleDbWarm\(req\)/)
      expect(src, f).not.toMatch(/prisma|\$queryRaw/)
    }
    expect(readFileSync("lib/db-warm-route.ts", "utf8")).toMatch(/const denied = authorizeCronRequest\(req\)\s*\n\s*if \(denied\) return denied/)
  })
  it("a refusal (401/403) stops the workflow at once instead of retrying", () => {
    const yml = readFileSync(".github/workflows/post-deploy-warm.yml", "utf8")
    expect(yml).toMatch(/"\$code" = "401" \] \|\| \[ "\$code" = "403"/)
  })
})

describe(".github/workflows/post-deploy-warm.yml", () => {
  const yml = readFileSync(".github/workflows/post-deploy-warm.yml", "utf8")
  it("runs only after a successful Production deployment", () => {
    expect(yml).toMatch(/on:\s*\n\s*deployment_status:/)
    expect(yml).toContain("github.event.deployment_status.state == 'success'")
    expect(yml).toContain("github.event.deployment.environment == 'Production'")
  })
  it("never fails the run: continue-on-error, every step ends with exit 0, bounded time", () => {
    expect(yml).toMatch(/continue-on-error: true/)
    expect(yml).toMatch(/timeout-minutes: 5/)
    expect(yml.match(/exit 0/g)!.length).toBeGreaterThanOrEqual(3)
    expect(yml).not.toMatch(/exit 1/)
    expect(yml).toMatch(/--max-time \d+/)
  })
  it("read-only: GET requests only, the secret only in a header, never echoed", () => {
    expect(yml).not.toMatch(/-X\s*(POST|PUT|PATCH|DELETE)/)
    expect(yml).not.toMatch(/--data|-d\s/)
    expect(yml).not.toMatch(/echo[^\n]*CRON_SECRET\}/)
    expect(yml).toMatch(/permissions:\s*\n\s*contents: read/)
  })
})

/* ─────────────── c. what is shown must never be misleading ─────────────── */

import { liveFlashDeals } from "@/lib/home-flash-shops.server"

describe("liveFlashDeals — a flash price never outlives its deadline, whatever the cache holds", () => {
  const now = Date.parse("2026-11-30T18:00:00Z")
  const deal = (key: string, endsInMs: number) => ({
    key,
    href: "/x",
    title: "t",
    image: "i",
    flashPriceCents: 800,
    usualPriceCents: 1000,
    pct: 20,
    referenceCents: null,
    endsAt: new Date(now + endsInMs).toISOString(),
  })
  it("drops ended deals and those ending within 20 s; keeps the rest in order", () => {
    const out = liveFlashDeals([deal("ended", -1), deal("soon", 19_999), deal("ok", 20_001), deal("later", 3_600_000)], now)
    expect(out.map((d) => d.key)).toEqual(["ok", "later"])
  })
  it("drops a deal with an unreadable deadline", () => {
    expect(liveFlashDeals([{ ...deal("x", 60_000), endsAt: "not a date" }], now)).toEqual([])
  })
})
