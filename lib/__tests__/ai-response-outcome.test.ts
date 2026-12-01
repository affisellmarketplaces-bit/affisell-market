import { beforeEach, describe, expect, it, vi } from "vitest"

import { aiOutcomeMessageFr, interpretAiResponse } from "@/lib/ai/ai-response-outcome"
import { dedupedVisionCall, resetVisionRequestCache, visionCacheKey } from "@/lib/ai/vision-request.client"

describe("interpretAiResponse — one reading of every paid-AI answer", () => {
  it("reads the 429 that #53's limiter sends (body first, then Retry-After, then a default)", () => {
    expect(interpretAiResponse(429, { error: "rate_limit", retry_after_sec: 42 })).toEqual({
      kind: "rate_limited",
      retryAfterSec: 42,
      signInRaisesLimit: false,
    })
    expect(interpretAiResponse(429, null, "17")).toMatchObject({ kind: "rate_limited", retryAfterSec: 17 })
    expect(interpretAiResponse(429, {})).toMatchObject({ retryAfterSec: 60 })
    expect(interpretAiResponse(429, { retry_after_sec: 999999 })).toMatchObject({ retryAfterSec: 3600 })
    expect(interpretAiResponse(429, { retry_after_sec: -3 }, "abc")).toMatchObject({ retryAfterSec: 60 })
  })

  it("the proposed budget contract and the sign-in hint", () => {
    expect(interpretAiResponse(503, { error: "ai_budget_exhausted", signInRaisesLimit: true })).toEqual({
      kind: "budget_exhausted",
      signInRaisesLimit: true,
    })
  })

  it("platform errors (non-JSON bodies included) never surface as raw codes", () => {
    expect(interpretAiResponse(200, {})).toEqual({ kind: "ok" })
    expect(interpretAiResponse(413, null)).toEqual({ kind: "too_large" })
    expect(interpretAiResponse(400, { error: "Invalid image payload." })).toEqual({ kind: "invalid" })
    for (const s of [500, 502, 503, 504]) expect(interpretAiResponse(s, null)).toEqual({ kind: "unavailable" })
  })

  it("every non-ok message offers a way forward and never shows the raw error code", () => {
    for (const o of [
      interpretAiResponse(429, { retry_after_sec: 30 }),
      interpretAiResponse(429, { retry_after_sec: 600 }),
      interpretAiResponse(503, { error: "ai_budget_exhausted" }),
      interpretAiResponse(413, null),
      interpretAiResponse(500, null),
    ]) {
      const m = aiOutcomeMessageFr(o)!
      expect(m).toBeTruthy()
      expect(m).not.toMatch(/rate_limit|ai_budget|429|503/)
    }
    expect(aiOutcomeMessageFr(interpretAiResponse(429, { retry_after_sec: 30 }))).toMatch(/30 s/)
    expect(aiOutcomeMessageFr(interpretAiResponse(429, { retry_after_sec: 600 }))).toMatch(/10 min/)
    expect(aiOutcomeMessageFr(interpretAiResponse(500, null))).toMatch(/recherche texte/)
  })
})

describe("dedupedVisionCall — one paid call per photo per visit", () => {
  beforeEach(() => resetVisionRequestCache())

  it("a double submit shares the call in flight; a later retry is served from memory", async () => {
    const key = await visionCacheKey("data:image/jpeg;base64,AAAA")
    expect(key).toMatch(/^[0-9a-f]{64}$/)
    const call = vi.fn(async () => ({ ok: true, value: "robe rouge" }))
    const [a, b] = await Promise.all([dedupedVisionCall("s", key, call), dedupedVisionCall("s", key, call)])
    const c = await dedupedVisionCall("s", key, call)
    expect(call).toHaveBeenCalledTimes(1)
    expect([a.value, b.value, c.value]).toEqual(["robe rouge", "robe rouge", "robe rouge"])
    expect(c.fromCache).toBe(true)
  })

  it("a failure (quota, error) is not remembered: the next attempt calls again", async () => {
    const key = await visionCacheKey("data:image/jpeg;base64,BBBB")
    const call = vi.fn().mockResolvedValueOnce({ ok: false, value: "x" }).mockResolvedValueOnce({ ok: true, value: "y" })
    expect((await dedupedVisionCall("s", key, call)).ok).toBe(false)
    expect((await dedupedVisionCall("s", key, call)).value).toBe("y")
    expect(call).toHaveBeenCalledTimes(2)
  })

  it("scopes are separate, memory is bounded, and no key just runs the call", async () => {
    const key = await visionCacheKey("data:image/jpeg;base64,CCCC")
    const call = vi.fn(async () => ({ ok: true, value: 1 }))
    await dedupedVisionCall("a", key, call)
    await dedupedVisionCall("b", key, call)
    expect(call).toHaveBeenCalledTimes(2)
    for (let i = 0; i < 12; i++) await dedupedVisionCall("fill", await visionCacheKey(`data:${i}`), call)
    await dedupedVisionCall("a", key, call) // evicted by the 12 newer entries → called again
    expect(call).toHaveBeenCalledTimes(2 + 12 + 1)
    const nokey = vi.fn(async () => ({ ok: true, value: 2 }))
    await dedupedVisionCall("a", null, nokey)
    await dedupedVisionCall("a", null, nokey)
    expect(nokey).toHaveBeenCalledTimes(2)
  })
})
