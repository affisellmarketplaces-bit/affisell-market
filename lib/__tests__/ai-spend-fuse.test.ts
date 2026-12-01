import { spawnSync } from "node:child_process"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import {
  aiSpendFuseMode,
  checkAiSpend,
  memorySpendStore,
  SPEND_SCRIPT,
  validateFuseConfig,
  type FuseRouteConfig,
  type SpendStore,
  type TrustTier,
} from "@/lib/ai-spend-fuse"

const silent = () => undefined
const cfg: FuseRouteConfig = { budgetMicroEur: 10_000, windowMs: 3_600_000, costMicroEur: 1_000 } // 10 calls of 1 000

describe("AI_SPEND_FUSE switch — default off, typo = off", () => {
  it.each([[undefined, "off"], ["shadow", "shadow"], [" ENFORCE ", "enforce"], ["on", "off"], ["enforced", "off"]])(
    "%s → %s",
    (raw, mode) => expect(aiSpendFuseMode({ AI_SPEND_FUSE: raw } as unknown as NodeJS.ProcessEnv)).toBe(mode),
  )
})

describe("checkAiSpend — trust tiers, explanations, failure policy", () => {
  const run = (store: SpendStore, tier: TrustTier, mode: "shadow" | "enforce" = "enforce") =>
    checkAiSpend({ route: "agent", tier, config: cfg, store, mode, log: silent })

  it("anonymous traffic is cut at 60 % of the budget, signed-in at 85 %, trusted users last", async () => {
    const store = memorySpendStore()
    const served: Record<TrustTier, number> = { anonymous: 0, signed_in: 0, trusted: 0 }
    for (const tier of ["anonymous", "signed_in", "trusted"] as TrustTier[]) {
      for (let i = 0; i < 20; i++) if ((await run(store, tier)).allowed) served[tier] += 1
    }
    expect(served).toEqual({ anonymous: 6, signed_in: 2, trusted: 2 }) // 6 → 60 %, +2 → 80 % (< 85 %), +2 → 100 %
  })

  it("explains a refusal without any personal data", async () => {
    const store = memorySpendStore()
    for (let i = 0; i < 6; i++) await run(store, "anonymous")
    const d = await run(store, "anonymous")
    expect(d).toEqual({
      route: "agent",
      tier: "anonymous",
      allowed: false,
      wouldAllow: false,
      reason: "tier_ceiling_reached",
      spentRatio: 0.6,
      ceiling: 0.6,
      retryAfterSec: 3600,
    })
  })

  it("shadow: decides and logs, but always allows", async () => {
    const store = memorySpendStore()
    const logs: Record<string, unknown>[] = []
    for (let i = 0; i < 7; i++) await checkAiSpend({ route: "agent", tier: "anonymous", config: cfg, store, mode: "shadow", log: (l) => logs.push(l) })
    const d = await checkAiSpend({ route: "agent", tier: "anonymous", config: cfg, store, mode: "shadow", log: silent })
    expect(d.allowed).toBe(true)
    expect(d.wouldAllow).toBe(false)
    expect(logs[0]).toMatchObject({ result: "shadow_would_refuse", reason: "tier_ceiling_reached" })
  })

  it("store down → allowed (second layer: an outage of the fuse never takes the AI features down)", async () => {
    const broken: SpendStore = { tryAdd: async () => Promise.reject(new Error("down")) }
    expect(await run(broken, "anonymous")).toMatchObject({ allowed: true, reason: "store_unavailable" })
  })

  it("off: no store call at all; missing or inconsistent config → allowed + logged, never a crash", async () => {
    let calls = 0
    const spy: SpendStore = { tryAdd: async () => (calls++, { added: true, total: 0, resetInMs: 1 }) }
    expect((await checkAiSpend({ route: "a", tier: "anonymous", config: cfg, store: spy, mode: "off" })).reason).toBe("fuse_off")
    expect(calls).toBe(0)
    const badCfg = { ...cfg, ceilings: { anonymous: 0.9, signed_in: 0.5 } }
    expect(validateFuseConfig(badCfg)).toBe("ceilings_order")
    expect((await checkAiSpend({ route: "a", tier: "anonymous", config: badCfg, store: spy, mode: "enforce", log: silent })).reason).toBe("bad_config")
    expect((await checkAiSpend({ route: "a", tier: "anonymous", config: undefined, store: spy, mode: "enforce", log: silent })).reason).toBe("bad_config")
  })

  it("the window resets: service resumes by itself", async () => {
    let t = 0
    const store = memorySpendStore(() => t)
    for (let i = 0; i < 6; i++) await run(store, "anonymous")
    expect((await run(store, "anonymous")).allowed).toBe(false)
    t = 3_600_001
    expect((await run(store, "anonymous")).allowed).toBe(true)
  })
})

// --------------------------------------------------------------------------------------------- measured value
/**
 * One hour, minute by minute. Legitimate traffic: 300 anonymous visitors (2 calls/h), 60 signed-in buyers (6/h),
 * 20 suppliers (20/h) ≈ 1 360 calls. From minute 10, a botnet of 3 000 addresses each makes 10 calls/min — exactly the
 * per-visitor limit, so the existing limiter lets ALL of it through. Cost 2 000 µ€ (0.002 €) per call, budget 20 €/h.
 * Deterministic: a fixed-seed shuffle mixes legitimate and abusive calls inside each minute.
 */
function simulate(withFuse: boolean) {
  let seed = 42
  const rand = () => ((seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31)
  const config: FuseRouteConfig = { budgetMicroEur: 20_000_000, windowMs: 3_600_000, costMicroEur: 2_000 }
  let t = 0
  const store = memorySpendStore(() => t)
  const stats = { spentEur: 0, legit: { anonymous: [0, 0], signed_in: [0, 0], trusted: [0, 0] } as Record<TrustTier, [number, number]>, botServed: 0 }
  return (async () => {
    for (let minute = 0; minute < 60; minute++) {
      t = minute * 60_000
      const calls: { tier: TrustTier; bot: boolean }[] = []
      const legit: [TrustTier, number, number][] = [["anonymous", 300, 2], ["signed_in", 60, 6], ["trusted", 20, 20]]
      for (const [tier, n, perHour] of legit) for (let i = 0; i < n; i++) if (rand() < perHour / 60) calls.push({ tier, bot: false })
      if (minute >= 10) for (let i = 0; i < 3_000 * 10; i++) calls.push({ tier: "anonymous", bot: true })
      for (let i = calls.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1))
        ;[calls[i], calls[j]] = [calls[j]!, calls[i]!]
      }
      for (const c of calls) {
        const allowed = withFuse
          ? (await checkAiSpend({ route: "agent", tier: c.tier, config, store, mode: "enforce", log: silent })).allowed
          : true
        if (allowed) stats.spentEur += config.costMicroEur / 1_000_000
        if (c.bot) stats.botServed += allowed ? 1 : 0
        else {
          stats.legit[c.tier][1] += 1
          if (allowed) stats.legit[c.tier][0] += 1
        }
      }
    }
    return stats
  })()
}

describe("SIMULATION — botnet under the per-visitor limit", () => {
  it("per-visitor limits alone: the bill follows the botnet; with the fuse: capped, paying users still served", async () => {
    const before = await simulate(false)
    const after = await simulate(true)
    const rate = (s: Awaited<ReturnType<typeof simulate>>, t: TrustTier) => s.legit[t][0] / s.legit[t][1]
    const table = {
      spentEur: [Math.round(before.spentEur), Math.round(after.spentEur)],
      trustedServed: [rate(before, "trusted"), Math.round(rate(after, "trusted") * 1000) / 1000],
      signedInServed: [rate(before, "signed_in"), Math.round(rate(after, "signed_in") * 1000) / 1000],
      anonymousServed: [rate(before, "anonymous"), Math.round(rate(after, "anonymous") * 1000) / 1000],
    }
    console.log("[ai-spend-fuse simulation] [per-visitor limit only, with fuse]", JSON.stringify(table))
    expect(before.spentEur).toBeGreaterThan(2_500) // 1.5 M abusive calls × 0.002 €
    expect(after.spentEur).toBeLessThanOrEqual(20.000001)
    expect(rate(after, "trusted")).toBeGreaterThan(0.95)
    expect(rate(after, "signed_in")).toBeGreaterThan(0.2)
  })
})

// --------------------------------------------------------------------- real Redis: the cap holds under concurrency
const hasRedis = spawnSync("redis-server", ["--version"]).status === 0
const PORT = 56700 + Math.floor(Math.random() * 200)

describe.skipIf(!hasRedis)("SPEND_SCRIPT on a real redis-server", () => {
  let pid = 0
  beforeAll(async () => {
    spawnSync("redis-server", ["--port", String(PORT), "--save", "", "--daemonize", "yes", "--pidfile", `/tmp/fuse-${PORT}.pid`])
    await new Promise((r) => setTimeout(r, 300))
    pid = Number(spawnSync("cat", [`/tmp/fuse-${PORT}.pid`]).stdout.toString().trim())
  })
  afterAll(() => {
    if (pid) process.kill(pid, "SIGTERM")
  })

  it("500 concurrent adds never overshoot the cap, and the key always expires", async () => {
    const { default: IORedis } = await import("ioredis")
    const r = new IORedis(`redis://127.0.0.1:${PORT}`)
    const results = await Promise.all(
      Array.from({ length: 500 }, () => r.eval(SPEND_SCRIPT, 1, "aifuse:t", 7, 1_000, 60_000) as Promise<[number, number, number]>),
    )
    const added = results.filter((x) => x[0] === 1).length
    expect(added).toBe(142) // floor(1000 / 7)
    expect(Number(await r.get("aifuse:t"))).toBe(994)
    expect(await r.pttl("aifuse:t")).toBeGreaterThan(55_000)
    for (const [cmd, ...args] of [["set", "aifuse:bad", "garbage"], ["set", "aifuse:bad", "1.5"], ["rpush", "aifuse:bad", "x"]]) {
      await r.del("aifuse:bad")
      await r.call(cmd!, ...args)
      expect(((await r.eval(SPEND_SCRIPT, 1, "aifuse:bad", 7, 1_000, 60_000)) as number[]).slice(0, 2)).toEqual([1, 7])
    }
    r.disconnect()
  })
})

describe("trustTierFromSession", () => {
  it("maps sessions to tiers", async () => {
    const { trustTierFromSession } = await import("@/lib/ai-spend-fuse")
    expect(trustTierFromSession(null)).toBe("anonymous")
    expect(trustTierFromSession({ user: { id: "", role: "ADMIN" } })).toBe("anonymous")
    expect(trustTierFromSession({ user: { id: "u", role: "CUSTOMER" } })).toBe("signed_in")
    expect(trustTierFromSession({ user: { id: "u", role: "supplier" } })).toBe("trusted")
    expect(trustTierFromSession({ user: { id: "u", role: "AFFILIATE", isPro: true } })).toBe("trusted")
  })
})
