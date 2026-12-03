import { evaluatePayoutPreflight, type PreflightResult } from "@/lib/finance/payout-preflight"
import { gatherPayoutPreflight, stripeKeyMode, type PreflightStripe } from "@/lib/finance/payout-preflight.server"
import type { RawQueryable } from "@/lib/finance/money-invariants.server"
import { opsWebhookAlert } from "@/lib/ops-webhook"
import { declaredStripeMode } from "@/lib/stripe-mode"

/**
 * FIN-07 — the payout preflight runs by itself, hourly, against the live state (Stripe LIST calls + SELECTs only),
 * instead of only when a person launches it from a laptop. A BLOCKED verdict alerts ops with the failing checks
 * (ids and counts only — no personal data, no secret). Observation only: it does not stop the payout job (the job
 * already re-checks each leg at Stripe before paying); gating the job on this verdict is the next step once the
 * verdict has been PASS in production.
 */
export async function runPayoutPreflightCron(deps: {
  stripe: PreflightStripe
  db: RawQueryable
  stripeKey: string | undefined
  sinceDays?: number
  now?: Date
  alert?: (text: string) => Promise<unknown>
  /** Defaults to AFFISELL_STRIPE_MODE. */
  declaredMode?: string
}): Promise<{ verdict: PreflightResult["verdict"]; blocked: string[]; warnings: string[]; alerted: boolean }> {
  const input = await gatherPayoutPreflight({
    stripe: deps.stripe,
    db: deps.db,
    keyMode: stripeKeyMode(deps.stripeKey),
    sinceDays: deps.sinceDays ?? 120,
  })
  const result = evaluatePayoutPreflight(
    { ...input, declaredMode: declaredStripeMode(deps.declaredMode ?? process.env.AFFISELL_STRIPE_MODE) },
    deps.now ?? new Date(),
  )
  const blocked = result.checks.filter((c) => c.status === "BLOCKED").map((c) => c.id)
  const warnings = result.checks.filter((c) => c.status === "WARNING").map((c) => c.id)
  console.log("[payout-preflight]", { verdict: result.verdict, blocked, warnings })
  let alerted = false
  if (result.verdict === "BLOCKED") {
    const lines = result.checks
      .filter((c) => c.status === "BLOCKED")
      .map((c) => `• ${c.id} — ${c.summary}`)
    await (deps.alert ?? opsWebhookAlert)(
      [":rotating_light: *Préflight des versements : BLOCKED*", ...lines, "Détail : GET /api/cron/payout-preflight (CRON_SECRET)."].join("\n"),
    )
    alerted = true
  }
  return { verdict: result.verdict, blocked, warnings, alerted }
}
