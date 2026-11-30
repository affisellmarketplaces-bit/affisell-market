import type Stripe from "stripe"

import { prisma } from "@/lib/prisma"
import { getStripeClient } from "@/lib/stripe"

/**
 * Grace sweep: no Stripe event fires when a 7-day grace period ENDS, so this periodic job (every 30 min through
 * .github/workflows/scheduled-crons.yml → /api/cron/subscription-grace) lists the subscriptions that are `past_due` at
 * Stripe and re-applies each one through the same decision as the webhooks (`applySubscriptionStateById`), under the
 * same per-subscription lock: an expired grace suspends the paid plan (and sends the notice once); a subscription
 * paid in the meantime is simply re-granted. Idempotent: running it twice changes nothing more.
 *
 * `SUBSCRIPTION_GRACE_SWEEP` = apply (default) | report (decide and log, write nothing) | off.
 * Bounded: at most `maxSubscriptions` (200) per run and a 50 s budget; the rest waits for the next run.
 */
export type GraceSweepMode = "apply" | "report" | "off"

export function graceSweepMode(raw: string | undefined): GraceSweepMode {
  return raw === "off" || raw === "report" ? raw : "apply"
}

export type GraceSweepResult = {
  mode: GraceSweepMode
  seen: number
  applied: number
  wouldApply: Array<{ subscriptionId: string; reason: string }>
  failed: number
  truncated: boolean
}

export async function runSubscriptionGraceSweep(
  deps: {
    mode?: GraceSweepMode
    listPastDue?: () => AsyncIterable<Stripe.Subscription>
    applyOne?: (subscriptionId: string) => Promise<void>
    decide?: (sub: Stripe.Subscription) => { entitled: boolean; reason: string }
    maxSubscriptions?: number
    budgetMs?: number
    nowMs?: () => number
  } = {},
): Promise<GraceSweepResult> {
  const mode = deps.mode ?? graceSweepMode(process.env.SUBSCRIPTION_GRACE_SWEEP)
  const result: GraceSweepResult = { mode, seen: 0, applied: 0, wouldApply: [], failed: 0, truncated: false }
  if (mode === "off") return result
  const now = deps.nowMs ?? Date.now
  const started = now()
  const max = deps.maxSubscriptions ?? 200
  const budget = deps.budgetMs ?? 50_000
  const { entitlementFor } = await import("@/lib/subscription-grace")
  const decide = deps.decide ?? ((s: Stripe.Subscription) => entitlementFor(s, now()))
  const list =
    deps.listPastDue ??
    (() =>
      getStripeClient().subscriptions.list({ status: "past_due", limit: 100, expand: ["data.latest_invoice"] }) as unknown as AsyncIterable<Stripe.Subscription>)
  const applyOne =
    deps.applyOne ??
    (async (subscriptionId: string) => {
      const { lockSubscription } = await import("@/lib/subscription-state")
      const { applySubscriptionStateById } = await import("@/lib/stripe-webhook-processor")
      await prisma.$transaction(
        async (tx) => {
          await lockSubscription(tx, subscriptionId)
          await applySubscriptionStateById({ subscriptionId, eventType: "grace_sweep" })
        },
        { timeout: 25_000 },
      )
    })

  for await (const sub of list()) {
    if (result.seen >= max || now() - started > budget) {
      result.truncated = true
      break
    }
    result.seen++
    const d = decide(sub)
    // In grace and still entitled: nothing to change (the plan was kept). Only an expired grace needs a write.
    if (d.entitled) continue
    if (mode === "report") {
      result.wouldApply.push({ subscriptionId: sub.id, reason: d.reason })
      continue
    }
    try {
      await applyOne(sub.id)
      result.applied++
    } catch (e) {
      result.failed++
      console.error("[subscription-grace]", { subscriptionId: sub.id, error: e instanceof Error ? e.name : "unknown" })
    }
  }
  console.log("[subscription-grace]", { ...result, wouldApply: result.wouldApply.length })
  return result
}
