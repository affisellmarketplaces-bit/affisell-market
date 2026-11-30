import { type NextRequest, NextResponse } from "next/server"

import { authorizeCronRequest } from "@/lib/cron/authorize-cron-request"
import { runSubscriptionGraceSweep } from "@/lib/subscription-grace-sweep.server"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const maxDuration = 60

/** Ends expired 7-day grace periods (lib/subscription-grace-sweep.server.ts). CRON_SECRET required. No personal data out. */
export async function GET(req: NextRequest) {
  const denied = authorizeCronRequest(req)
  if (denied) return denied
  const result = await runSubscriptionGraceSweep()
  return NextResponse.json({ ok: true, ...result }, { headers: { "Cache-Control": "no-store" } })
}
