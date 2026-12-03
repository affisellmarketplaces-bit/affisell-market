/**
 * Test / Live barrier for standalone scripts (03/12/2026).
 *
 * The application gets its Stripe client ONLY through `getStripeClient()` (lib/stripe.ts → lib/stripe-mode.ts). Scripts
 * run outside Next with a key passed explicitly on the command line, so they cannot use it; this module applies the
 * same rules to them. Plain .mjs so that both the .mjs and the tsx scripts can import it. `lib/__tests__/
 * stripe-test-live-separation.test.ts` checks that the "app" purpose decides exactly like `checkStripeMode`, and that
 * every script constructing a Stripe client calls `assertScriptStripeKey` first.
 *
 * Purposes:
 *  - "read":    LIST / RETRIEVE only (reports, preflight). An unreadable key is refused; a live key is allowed because
 *               reading moves nothing (the mode is always printed, never the key).
 *  - "fixture": creates TEST objects (test orders, connected accounts, checkout sessions). Only a TEST key, whatever
 *               the environment declares: a fixture script must never be able to create a live object.
 *  - "app":     same rule as the application — unreadable refused, LIVE requires AFFISELL_STRIPE_MODE=live, a declared
 *               mode must match the key.
 */

/** @returns {"test"|"live"|"unknown"} */
export function scriptStripeKeyMode(key) {
  if (!key) return "unknown"
  if (/^(sk|rk)_test_/.test(key)) return "test"
  if (/^(sk|rk)_live_/.test(key)) return "live"
  return "unknown"
}

/**
 * Pure decision. Never receives more than the key's MODE in its result (the key itself is never echoed).
 * @param {string|null|undefined} key
 * @param {Record<string,string|undefined>} env
 * @param {"read"|"fixture"|"app"} purpose
 * @returns {{ ok: true, mode: "test"|"live" } | { ok: false, reason: string, keyMode: "test"|"live"|"unknown" }}
 */
export function scriptStripeKeyVerdict(key, env, purpose) {
  const keyMode = scriptStripeKeyMode(key)
  if (keyMode === "unknown") return { ok: false, reason: "key_mode_unknown", keyMode }
  if (purpose === "read") return { ok: true, mode: keyMode }
  if (purpose === "fixture") {
    return keyMode === "test" ? { ok: true, mode: keyMode } : { ok: false, reason: "fixture_requires_test_key", keyMode }
  }
  if (purpose !== "app") return { ok: false, reason: "unknown_purpose", keyMode }
  const raw = env?.AFFISELL_STRIPE_MODE?.trim()
  const declared = raw === "test" || raw === "live" ? raw : null
  if (declared === null) {
    return keyMode === "live" ? { ok: false, reason: "live_requires_declaration", keyMode } : { ok: true, mode: keyMode }
  }
  if (declared !== keyMode) return { ok: false, reason: "key_mode_mismatch", keyMode }
  return { ok: true, mode: keyMode }
}

const MESSAGES = {
  key_mode_unknown: "the key's mode cannot be read (expected sk_/rk_ test or live)",
  fixture_requires_test_key: "this script creates test objects and only accepts a TEST key",
  live_requires_declaration: "a LIVE key requires AFFISELL_STRIPE_MODE=live",
  key_mode_mismatch: "the key's mode differs from AFFISELL_STRIPE_MODE",
  unknown_purpose: "unknown script purpose",
}

/**
 * Throws (without the key in the message) when the key may not be used for `purpose`; returns the key's mode.
 * Call it BEFORE constructing the Stripe client.
 * @param {string|null|undefined} key
 * @param {"read"|"fixture"|"app"} purpose
 * @param {Record<string,string|undefined>} [env]
 * @returns {"test"|"live"}
 */
export function assertScriptStripeKey(key, purpose, env = process.env) {
  const v = scriptStripeKeyVerdict(key, env, purpose)
  if (!v.ok) {
    const err = new Error(`[stripe-mode] refused: ${MESSAGES[v.reason] ?? v.reason} (key mode: ${v.keyMode}).`)
    err.name = "StripeModeMismatchError"
    throw err
  }
  return v.mode
}
