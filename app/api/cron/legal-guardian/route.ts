import { type NextRequest, NextResponse } from "next/server"

import { runLegalGuardianScan } from "@/lib/legal/run-legal-scan"
import { sendLegalSlackAlert } from "@/lib/slack/send-legal-alert"
import { authorizeCronRequest } from "@/lib/cron/authorize-cron-request"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const maxDuration = 120


/**
 * Daily 08:00 UTC — Legal Guardian scan (products + suppliers) + Slack #juridique if risk > 70.
 * Dry-run: `GET /api/cron/legal-guardian?dry=1`
 */
export async function GET(req: NextRequest) {
  // Same gate as every other cron (Bearer / x-cron-secret = CRON_SECRET, timing-safe; refused on Vercel when the
  // secret is missing). A client-supplied x-vercel-cron header is NOT proof of anything: it used to open this route.
  const denied = authorizeCronRequest(req)
  if (denied) return denied

  const dryRun = req.nextUrl.searchParams.get("dry") === "1"
  console.log("[cron:legal-guardian]", { result: "request", dryRun })

  const { stats, highRisk } = await runLegalGuardianScan({ dryRun })

  if (dryRun) {
    return NextResponse.json({
      dryRun: true,
      stats,
      highRisk,
    })
  }

  const slack = await sendLegalSlackAlert({ rows: highRisk, dryRun: false })

  return NextResponse.json({
    ok: true,
    ...stats,
    slackSent: slack.sent,
    highRisk,
  })
}
