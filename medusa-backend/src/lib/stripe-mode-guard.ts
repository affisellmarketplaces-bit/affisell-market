/**
 * Stripe Test / Live barrier for the Medusa backend (03/12/2026) — same rule as the Next app (`lib/stripe-mode.ts`,
 * `checkStripeMode`), kept dependency-free so `medusa-config.ts` can use it at boot. A parity test in the app repo
 * (`lib/__tests__/stripe-test-live-separation.test.ts`) checks that both decide alike for every key / declaration.
 *
 * - a key whose mode cannot be read is refused;
 * - a LIVE key requires AFFISELL_STRIPE_MODE=live (real money needs an explicit declaration);
 * - a TEST key without declaration is tolerated (warning), as in the app;
 * - a declared mode must match the key.
 * Refused = the payment-stripe module is NOT loaded (Medusa keeps serving the catalogue; no payment can be taken).
 */
export type MedusaStripeModeVerdict =
  | { ok: true; mode: "test" | "live"; declared: boolean }
  | { ok: false; reason: "key_mode_unknown" | "live_requires_declaration" | "key_mode_mismatch"; keyMode: "test" | "live" | "unknown" }

export function medusaStripeModeVerdict(key: string | undefined, declaredRaw: string | undefined): MedusaStripeModeVerdict {
  const keyMode = !key ? "unknown" : /^(sk|rk)_test_/.test(key) ? "test" : /^(sk|rk)_live_/.test(key) ? "live" : "unknown"
  if (keyMode === "unknown") return { ok: false, reason: "key_mode_unknown", keyMode }
  const d = declaredRaw?.trim()
  const declared = d === "test" || d === "live" ? d : null
  if (declared === null) {
    return keyMode === "live" ? { ok: false, reason: "live_requires_declaration", keyMode } : { ok: true, mode: keyMode, declared: false }
  }
  if (declared !== keyMode) return { ok: false, reason: "key_mode_mismatch", keyMode }
  return { ok: true, mode: keyMode, declared: true }
}
