import type Stripe from "stripe"

import { prisma } from "@/lib/prisma"
import { getStripeClient } from "@/lib/stripe"
import {
  graceEnforcementMode,
  graceReportRow,
  type GraceEnforcementMode,
  type GraceReportRow,
} from "@/lib/subscription-grace"

/**
 * Grace sweep: no Stripe event fires when a 7-day grace period ENDS, so this periodic job (every 30 min through
 * .github/workflows/scheduled-crons.yml → /api/cron/subscription-grace) lists the subscriptions that are `past_due` at
 * Stripe and reports their grace dates.
 *
 * `SUBSCRIPTION_GRACE_SWEEP` (lib/subscription-grace.ts `graceEnforcementMode`):
 *   report (DEFAULT) — report every past_due subscription (grace start / end, age, would-suspend); writes NOTHING.
 *   apply            — additionally re-applies each expired one through the webhooks' decision
 *                      (`applySubscriptionStateById`, under the same per-subscription lock): suspension + notice once.
 *   off              — does nothing.
 * Bounded: at most `maxSubscriptions` (200) per run and a 50 s budget; the rest waits for the next run.
 */
export type GraceSweepMode = GraceEnforcementMode
export const graceSweepMode = graceEnforcementMode

export type GraceSweepResult = {
  mode: GraceSweepMode
  seen: number
  inGrace: number
  expired: number
  applied: number
  failed: number
  truncated: boolean
  /** One line per past_due subscription seen (ids and dates only — no customer data). */
  report: GraceReportRow[]
}

export async function runSubscriptionGraceSweep(
  deps: {
    mode?: GraceSweepMode
    listPastDue?: () => AsyncIterable<Stripe.Subscription>
    applyOne?: (subscriptionId: string) => Promise<void>
    maxSubscriptions?: number
    budgetMs?: number
    nowMs?: () => number
  } = {},
): Promise<GraceSweepResult> {
  const mode = deps.mode ?? graceSweepMode(process.env.SUBSCRIPTION_GRACE_SWEEP)
  const result: GraceSweepResult = {
    mode,
    seen: 0,
    inGrace: 0,
    expired: 0,
    applied: 0,
    failed: 0,
    truncated: false,
    report: [],
  }
  if (mode === "off") return result
  const now = deps.nowMs ?? Date.now
  const started = now()
  const max = deps.maxSubscriptions ?? 200
  const budget = deps.budgetMs ?? 50_000
  const list =
    deps.listPastDue ??
    (() =>
      getStripeClient().subscriptions.list({
        status: "past_due",
        limit: 100,
        expand: ["data.latest_invoice"],
      }) as unknown as AsyncIterable<Stripe.Subscription>)
  const applyOne =
    deps.applyOne ??
    (async (subscriptionId: string) => {
      const { lockSubscription } = await import("@/lib/subscription-state")
      const { applySubscriptionStateById } = await import("@/lib/stripe-webhook-processor")
      await prisma.$transaction(
        async (tx) => {
          await lockSubscription(tx, subscriptionId)
          await applySubscriptionStateById({ subscriptionId, eventType: "grace_sweep", deps: { enforcement: "apply" } })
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
    const row = graceReportRow(sub, now())
    result.report.push(row)
    if (!row.wouldSuspend) {
      result.inGrace++
      continue
    }
    result.expired++
    if (mode !== "apply") continue // report: decided and listed, nothing written
    try {
      await applyOne(sub.id)
      result.applied++
    } catch (e) {
      result.failed++
      console.error("[subscription-grace]", { subscriptionId: sub.id, error: e instanceof Error ? e.name : "unknown" })
    }
  }
  console.log("[subscription-grace]", { ...result, report: undefined })
  return result
}
