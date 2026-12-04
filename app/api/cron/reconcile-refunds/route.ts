import { type NextRequest, NextResponse } from "next/server"

import { authorizeCronRequest } from "@/lib/cron/authorize-cron-request"
import { reconcileStripeRefunds } from "@/lib/finance/refund-reconcile.server"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const maxDuration = 300

/**
 * Safety net for lost `charge.refunded` webhooks (see lib/finance/refund-reconcile.ts). `REFUND_RECONCILE_MODE` =
 * off | report (default: lists what would be replayed, writes nothing) | apply. Never returns personal data.
 */
export async function GET(req: NextRequest) {
  const denied = authorizeCronRequest(req)
  if (denied) return denied
  const result = await reconcileStripeRefunds()
  return NextResponse.json({ ok: true, ...result })
}
