import { type NextRequest, NextResponse } from "next/server"

import { authorizeCronRequest } from "@/lib/cron/authorize-cron-request"
import { reconcileStripeDisputes } from "@/lib/finance/dispute-reconcile.server"
import { opsWebhookAlert } from "@/lib/ops-webhook"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const maxDuration = 300

/**
 * Daily safety net for lost dispute webhooks (see lib/finance/dispute-reconcile.ts). `DISPUTE_RECONCILE_MODE` =
 * off | report (default: lists what would be replayed, writes nothing) | apply. Never returns personal data.
 */
export async function GET(req: NextRequest) {
  const denied = authorizeCronRequest(req)
  if (denied) return denied
  const result = await reconcileStripeDisputes()
  // The scheduled run only prints the HTTP status: what was found must reach a person, and a failed replay must turn it
  // red. Stripe ids only, never personal data.
  const failed = result.replayed.filter((r) => r.status === "failed")
  if (result.decisions.length > 0) {
    const ids = result.decisions.slice(0, 10).map((d) => `${d.disputeId} ${d.action}/${d.reason}`)
    console.warn("[reconcile-disputes]", { decisions: result.decisions.length, replayed: result.replayed.length, failed: failed.length, ids })
    await opsWebhookAlert(
      `Dispute reconciliation: ${result.decisions.length} dispute(s) need attention, ${failed.length} replay(s) failed. ${ids.join(", ")}`,
    )
  }
  const ok = failed.length === 0
  return NextResponse.json({ ok, ...result }, { status: ok ? 200 : 500 })
}
