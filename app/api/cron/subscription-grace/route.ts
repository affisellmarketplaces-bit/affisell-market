import { type NextRequest, NextResponse } from "next/server"

import { authorizeCronRequest } from "@/lib/cron/authorize-cron-request"
import { cronTriggerOf, runSubscriptionGraceSweep } from "@/lib/subscription-grace-sweep.server"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const maxDuration = 60

/**
 * 7-day grace report (default) or enforcement (`SUBSCRIPTION_GRACE_SWEEP=apply` only) — lib/subscription-grace-sweep.server.ts.
 * Triggered by the Vercel cron in vercel.json (minutes 7 and 37) — its ONLY scheduler. CRON_SECRET required.
 * Ids and dates only, no personal data.
 */
export async function GET(req: NextRequest) {
  const denied = authorizeCronRequest(req)
  if (denied) return denied
  const result = await runSubscriptionGraceSweep({ trigger: cronTriggerOf(req.headers.get("user-agent")) })
  return NextResponse.json({ ok: true, ...result }, { headers: { "Cache-Control": "no-store" } })
}
