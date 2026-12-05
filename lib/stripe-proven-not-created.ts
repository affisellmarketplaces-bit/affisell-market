/**
 * ONE definition of "Stripe PROVABLY created nothing" for every money call (A's review of #79, R1).
 *
 * Same rule as `isProvenNotCreated` in lib/stripe-lightning.ts (session A's file, not modified here — A is asked to
 * import this module instead; until then `lib/__tests__/stripe-proven-not-created.test.ts` fails if the two diverge):
 *   - a 4xx refusal of type InvalidRequest / Card / Permission / Authentication → nothing created;
 *   - a 429 (rate limit) → nothing created;
 *   - NOT proof: 409 (conflict), any idempotency error, 5xx, no status (network, timeout), anything else.
 * A caller may give money back / release a lock ONLY when this returns true; otherwise the outcome is uncertain.
 */
export function isStripeProvenNotCreated(err: unknown): boolean {
  const e = (err ?? {}) as { type?: unknown; statusCode?: unknown; rawType?: unknown }
  const type = typeof e.type === "string" ? e.type : ""
  const status = typeof e.statusCode === "number" ? e.statusCode : null
  if (type === "StripeIdempotencyError" || e.rawType === "idempotency_error") return false
  if (type === "StripeRateLimitError" || status === 429) return true
  if (status === null || status === 409 || status < 400 || status >= 500) return false
  return ["StripeInvalidRequestError", "StripeCardError", "StripePermissionError", "StripeAuthenticationError"].includes(type)
}
