/**
 * READ-ONLY report of the 7-day grace periods, straight from Stripe (no database, nothing written anywhere):
 *
 *   STRIPE_SECRET_KEY=sk_test_… npm run report:subscription-grace -- [--json]
 *
 * Lists every `past_due` subscription with its grace start / end, its age and whether `SUBSCRIPTION_GRACE_SWEEP=apply`
 * would suspend it now (lib/subscription-grace.ts). Output = subscription ids and dates only (no customer data); only
 * the key MODE is printed, never the key. Stripe calls: `subscriptions.list` only. Exit 0 = nothing would be suspended,
 * 1 = at least one would be, 3 = usage / Stripe error.
 */
import Stripe from "stripe"
import { assertScriptStripeKey } from "./lib/stripe-script-key.mjs"

import { graceReportRow } from "../lib/subscription-grace"

async function main(): Promise<number> {
  const key = process.env.STRIPE_SECRET_KEY?.trim()
  if (!key || !/^(sk|rk)_(test|live)_/.test(key)) {
    console.error("[report:subscription-grace] STRIPE_SECRET_KEY (sk_/rk_ test or live) is required")
    return 3
  }
  const keyMode = key.includes("_live_") ? "LIVE" : "Test"
  assertScriptStripeKey(key, "read")
  const stripe = new Stripe(key, { maxNetworkRetries: 1, timeout: 20_000 })
  const now = Date.now()
  const rows = []
  for await (const sub of stripe.subscriptions.list({ status: "past_due", limit: 100, expand: ["data.latest_invoice"] })) {
    rows.push(graceReportRow(sub, now))
  }
  const wouldSuspend = rows.filter((r) => r.wouldSuspend).length
  if (process.argv.includes("--json")) console.log(JSON.stringify({ keyMode, rows, wouldSuspend }, null, 2))
  else {
    console.log(`[report:subscription-grace] Stripe ${keyMode} — ${rows.length} past_due, ${wouldSuspend} would be suspended by 'apply'`)
    for (const r of rows) {
      console.log(
        ` ${r.wouldSuspend ? "SUSPEND" : "grace  "} ${r.subscriptionId} ${r.reason} start=${r.graceStart ?? "?"} end=${r.graceEnd ?? "?"} age=${r.ageDays ?? "?"}d`,
      )
    }
  }
  return wouldSuspend > 0 ? 1 : 0
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(`[report:subscription-grace] error: ${err instanceof Error ? err.name : "unknown"}`)
    process.exit(3)
  },
)
