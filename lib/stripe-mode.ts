/**
 * Stripe Test / Live separation (03/12/2026). Affisell production currently runs on a Stripe TEST key (every order,
 * refund and transfer in its database is a test object). The day a LIVE key is set, nothing may silently mix the two:
 * a test event processed as a real one, a reconciler running a test key against a database holding live orders, a
 * live key paying legs recorded from test charges.
 *
 * Rule: each environment DECLARES its mode in `AFFISELL_STRIPE_MODE` = test | live. Every money path obtains its
 * Stripe client through `getStripeClient()`, which compares the key's own mode with the declaration and FAILS CLOSED
 * on a mismatch. The webhook additionally refuses an event whose `livemode` differs from the key's mode.
 *
 * Rollout: while `AFFISELL_STRIPE_MODE` is unset the comparison only logs (`[stripe-mode] undeclared`) — setting it is
 * a one-line Vercel change, then a mismatch blocks. A key whose mode cannot be read is refused once a mode is declared.
 */

export type StripeMode = "test" | "live"

export class StripeModeMismatchError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "StripeModeMismatchError"
  }
}

/** Mode of a secret / restricted key from its prefix. Never logs or returns the key. */
export function stripeKeyModeOf(key: string | null | undefined): StripeMode | "unknown" {
  if (!key) return "unknown"
  if (/^(sk|rk)_test_/.test(key)) return "test"
  if (/^(sk|rk)_live_/.test(key)) return "live"
  return "unknown"
}

/** `AFFISELL_STRIPE_MODE`: exactly `test` or `live`; anything else = undeclared. */
export function declaredStripeMode(raw: string | undefined): StripeMode | null {
  const v = raw?.trim()
  return v === "test" || v === "live" ? v : null
}

export type StripeModeVerdict =
  | { ok: true; mode: StripeMode; declared: boolean }
  | { ok: false; reason: "key_mode_unknown" | "key_mode_mismatch"; keyMode: StripeMode | "unknown"; declared: StripeMode }
  | { ok: true; mode: "unknown"; declared: false }

/** Pure decision: may this key be used in an environment that declared `declared` (or nothing)? */
export function checkStripeMode(keyMode: StripeMode | "unknown", declared: StripeMode | null): StripeModeVerdict {
  if (declared === null) return keyMode === "unknown" ? { ok: true, mode: "unknown", declared: false } : { ok: true, mode: keyMode, declared: false }
  if (keyMode === "unknown") return { ok: false, reason: "key_mode_unknown", keyMode, declared }
  if (keyMode !== declared) return { ok: false, reason: "key_mode_mismatch", keyMode, declared }
  return { ok: true, mode: keyMode, declared: true }
}

let warnedUndeclared = false

/** Throws `StripeModeMismatchError` on a declared mismatch; logs once while undeclared. Returns the key's mode. */
export function assertStripeKeyMode(key: string, env: Record<string, string | undefined> = process.env): StripeMode | "unknown" {
  const verdict = checkStripeMode(stripeKeyModeOf(key), declaredStripeMode(env.AFFISELL_STRIPE_MODE))
  if (!verdict.ok) {
    throw new StripeModeMismatchError(
      verdict.reason === "key_mode_unknown"
        ? `Stripe key mode cannot be read but AFFISELL_STRIPE_MODE=${verdict.declared}: refused.`
        : `Stripe ${verdict.keyMode} key in an environment declared AFFISELL_STRIPE_MODE=${verdict.declared}: refused.`,
    )
  }
  if (!verdict.declared && !warnedUndeclared) {
    warnedUndeclared = true
    console.warn("[stripe-mode]", { result: "undeclared", keyMode: verdict.mode, hint: "set AFFISELL_STRIPE_MODE" })
  }
  return verdict.mode
}

/**
 * An event (or object) may only be processed by a key of the same mode. `livemode` missing = cannot tell = refused
 * when the key's mode is known (fail closed); when the key's mode is unknown there is nothing to compare.
 */
export function eventModeMatchesKey(eventLivemode: boolean | null | undefined, keyMode: StripeMode | "unknown"): boolean {
  if (keyMode === "unknown") return true
  if (typeof eventLivemode !== "boolean") return false
  return eventLivemode === (keyMode === "live")
}

/** Test only. */
export function __resetStripeModeWarningForTests() {
  warnedUndeclared = false
}
