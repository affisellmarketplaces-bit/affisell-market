import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  __resetProviderCreditBreakerForTests,
  AiProviderCreditExhaustedError,
  assertProviderCreditAvailable,
  isCreditExhaustionError,
  noteProviderFailure,
  PROVIDER_CREDIT_HOLD_MS,
  providerCreditPausedUntil,
} from "@/lib/ai/provider-credit-breaker"

const OPENAI_PROD =
  "429 You have no credits remaining. Add credits to continue using the API at https://platform.openai.com/settings/organization/billing/."
const ANTHROPIC_PROD =
  'Anthropic 400: {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API.'

describe("isCreditExhaustionError — only an empty account, never a transient failure", () => {
  it("recognises the exact production messages", () => {
    expect(isCreditExhaustionError(new Error(OPENAI_PROD))).toBe(true)
    expect(isCreditExhaustionError(new Error(ANTHROPIC_PROD))).toBe(true)
    expect(isCreditExhaustionError({ code: "insufficient_quota" })).toBe(true)
    expect(isCreditExhaustionError({ error: { code: "insufficient_quota" } })).toBe(true)
    expect(isCreditExhaustionError(new Error("You exceeded your current quota, please check your plan"))).toBe(true)
  })
  it("ignores rate limits, timeouts, 5xx, bad keys", () => {
    for (const m of [
      "429 Rate limit reached for gpt-4o-mini in organization on tokens per min",
      "Request timed out.",
      "502 Bad Gateway",
      "401 Incorrect API key provided",
      "",
    ])
      expect(isCreditExhaustionError(new Error(m))).toBe(false)
    expect(isCreditExhaustionError(null)).toBe(false)
  })
})

describe("breaker", () => {
  beforeEach(() => {
    __resetProviderCreditBreakerForTests()
    vi.spyOn(console, "error").mockImplementation(() => {})
  })
  afterEach(() => vi.restoreAllMocks())

  it("opens on credit exhaustion, short-circuits, logs once, closes after the hold", () => {
    const t0 = 1_000_000
    expect(noteProviderFailure("openai", new Error(OPENAI_PROD), t0)).toBeInstanceOf(AiProviderCreditExhaustedError)
    noteProviderFailure("openai", new Error(OPENAI_PROD), t0 + 1)
    expect(console.error).toHaveBeenCalledTimes(1)
    expect(() => assertProviderCreditAvailable("openai", t0 + 60_000)).toThrow(AiProviderCreditExhaustedError)
    expect(providerCreditPausedUntil("anthropic", t0)).toBeNull() // per provider
    expect(() => assertProviderCreditAvailable("openai", t0 + 1 + PROVIDER_CREDIT_HOLD_MS)).not.toThrow()
  })

  it("never opens on an ordinary error", () => {
    expect(noteProviderFailure("openai", new Error("Request timed out."), 5)).toBeNull()
    expect(providerCreditPausedUntil("openai", 6)).toBeNull()
  })

  it("the typed error keeps the words existing classifiers match", () => {
    const e = new AiProviderCreditExhaustedError("openai", 0)
    expect(/no credits|insufficient_quota/i.test(e.message)).toBe(true)
    expect(isCreditExhaustionError(e)).toBe(true)
  })
})

describe("openaiChatText — one failed call per instance, not four per item", () => {
  beforeEach(() => {
    __resetProviderCreditBreakerForTests()
    vi.spyOn(console, "error").mockImplementation(() => {})
    vi.spyOn(console, "log").mockImplementation(() => {})
    vi.resetModules()
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    vi.doUnmock("openai")
  })

  it("does not retry the fallback model, then answers later calls without any network call", async () => {
    const create = vi.fn(async () => {
      throw Object.assign(new Error(OPENAI_PROD), { code: "insufficient_quota" })
    })
    vi.doMock("openai", () => ({ default: class { chat = { completions: { create } } } }))
    vi.stubEnv("OPENAI_API_KEY", "sk-test")
    const breaker = await import("@/lib/ai/provider-credit-breaker")
    breaker.__resetProviderCreditBreakerForTests()
    const { openaiChatText } = await import("@/lib/ai/openai-chat-fallback")
    const call = () => openaiChatText({ model: "gpt-4.1", messages: [{ role: "user", content: "x" }] })
    await expect(call()).rejects.toBeInstanceOf(breaker.AiProviderCreditExhaustedError)
    expect(create).toHaveBeenCalledTimes(1) // primary only — no fallback model
    for (let i = 0; i < 40; i++) await expect(call()).rejects.toBeInstanceOf(breaker.AiProviderCreditExhaustedError)
    expect(create).toHaveBeenCalledTimes(1) // 40 more items: zero requests
  })

  it("an ordinary failure still tries the fallback model and opens nothing", async () => {
    const create = vi
      .fn()
      .mockRejectedValueOnce(new Error("model_not_found"))
      .mockResolvedValueOnce({ choices: [{ message: { content: " ok " } }] })
    vi.doMock("openai", () => ({ default: class { chat = { completions: { create } } } }))
    vi.stubEnv("OPENAI_API_KEY", "sk-test")
    const breaker = await import("@/lib/ai/provider-credit-breaker")
    breaker.__resetProviderCreditBreakerForTests()
    const { openaiChatText } = await import("@/lib/ai/openai-chat-fallback")
    await expect(openaiChatText({ model: "gpt-4.1", messages: [{ role: "user", content: "x" }] })).resolves.toBe("ok")
    expect(create).toHaveBeenCalledTimes(2)
    expect(breaker.providerCreditPausedUntil("openai")).toBeNull()
  })
})
