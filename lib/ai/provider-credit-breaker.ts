/**
 * Provider credit breaker — stop calling an AI provider whose account has run out of credit.
 *
 * Production, 03/12/2026: the OpenAI account had no credit left. The daily legal-guardian cron still fired
 * ~40 vision / scan requests, each retried by the SDK and then once more on the fallback model (up to 4 HTTP
 * calls per item), every one answered `429 You have no credits remaining`, and each failure was logged as an
 * error. Same shape for Anthropic ("Your credit balance is too low").
 *
 * An exhausted credit is not transient: retrying in the same minute never succeeds. So the first such answer
 * opens the breaker for that provider; until it closes, callers get `AiProviderCreditExhaustedError` at once,
 * with no network call, and the opening is logged ONCE. Ordinary rate limits (429 without a quota/credit
 * message), timeouts and 5xx are NOT credit exhaustion and never open it.
 *
 * Scope: per server instance (in memory). A new instance re-learns it with one failed call — that is the
 * accepted cost; nothing here is persisted and nothing is ever charged or retried by this module.
 */

export type AiProvider = "openai" | "anthropic"

/** How long a provider stays closed after an exhausted-credit answer. */
export const PROVIDER_CREDIT_HOLD_MS = 15 * 60_000

export class AiProviderCreditExhaustedError extends Error {
  readonly provider: AiProvider
  readonly retryAtMs: number
  constructor(provider: AiProvider, retryAtMs: number) {
    // Keeps the words existing classifiers match ("insufficient_quota", "no credits remaining").
    super(`${provider} insufficient_quota (no credits remaining) — calls paused until ${new Date(retryAtMs).toISOString()}`)
    this.name = "AiProviderCreditExhaustedError"
    this.provider = provider
    this.retryAtMs = retryAtMs
  }
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message
  if (err && typeof err === "object") {
    const o = err as { message?: unknown; code?: unknown; error?: { code?: unknown; type?: unknown; message?: unknown } }
    return [o.message, o.code, o.error?.code, o.error?.type, o.error?.message].filter((v) => typeof v === "string").join(" ")
  }
  return String(err ?? "")
}

/**
 * True only for "the account has no credit / quota left". Pure.
 * OpenAI: code `insufficient_quota`, "You have no credits remaining", "exceeded your current quota".
 * Anthropic: "Your credit balance is too low".
 */
export function isCreditExhaustionError(err: unknown): boolean {
  if (err && typeof err === "object" && "code" in err && (err as { code?: unknown }).code === "insufficient_quota") {
    return true
  }
  const text = errorText(err)
  return /insufficient_quota|no credits remaining|exceeded your current quota|credit balance is too low/i.test(text)
}

type BreakerState = { openUntilMs: number }

const state = new Map<AiProvider, BreakerState>()

/** The time until which the provider is paused, or null when calls may proceed. */
export function providerCreditPausedUntil(provider: AiProvider, nowMs: number = Date.now()): number | null {
  const s = state.get(provider)
  if (!s) return null
  if (nowMs >= s.openUntilMs) {
    state.delete(provider)
    return null
  }
  return s.openUntilMs
}

/** Throws `AiProviderCreditExhaustedError` while the provider is paused. Call it before any request. */
export function assertProviderCreditAvailable(provider: AiProvider, nowMs: number = Date.now()): void {
  const until = providerCreditPausedUntil(provider, nowMs)
  if (until !== null) throw new AiProviderCreditExhaustedError(provider, until)
}

/**
 * Call it with every failure of a provider request. Opens the breaker on a credit-exhaustion error and returns
 * the typed error to throw instead; returns null for any other error (rethrow the original one).
 */
export function noteProviderFailure(
  provider: AiProvider,
  err: unknown,
  nowMs: number = Date.now(),
): AiProviderCreditExhaustedError | null {
  if (!isCreditExhaustionError(err)) return null
  const alreadyOpen = providerCreditPausedUntil(provider, nowMs) !== null
  const openUntilMs = nowMs + PROVIDER_CREDIT_HOLD_MS
  state.set(provider, { openUntilMs })
  if (!alreadyOpen) {
    console.error("[ai-credit-breaker]", {
      result: "opened",
      provider,
      pausedUntil: new Date(openUntilMs).toISOString(),
      action: `top up the ${provider} account; calls resume by themselves`,
    })
  }
  return new AiProviderCreditExhaustedError(provider, openUntilMs)
}

export function __resetProviderCreditBreakerForTests(): void {
  state.clear()
}
