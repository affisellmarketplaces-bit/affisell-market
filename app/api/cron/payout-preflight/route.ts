import { type NextRequest, NextResponse } from "next/server"

import { authorizeCronRequest } from "@/lib/cron/authorize-cron-request"
import { runPayoutPreflightCron } from "@/lib/finance/payout-preflight-cron.server"
import type { PreflightStripe } from "@/lib/finance/payout-preflight.server"
import { prisma } from "@/lib/prisma"
import { getStripeClient } from "@/lib/stripe"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const maxDuration = 300

/** FIN-07: hourly payout preflight (read-only at Stripe and in the database); a BLOCKED verdict alerts ops. */
export async function GET(req: NextRequest) {
  const denied = authorizeCronRequest(req)
  if (denied) return denied
  const result = await runPayoutPreflightCron({
    stripe: getStripeClient() as unknown as PreflightStripe,
    db: prisma,
    stripeKey: process.env.STRIPE_SECRET_KEY,
  })
  return NextResponse.json({ ok: true, ...result })
}
