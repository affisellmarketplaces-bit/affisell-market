import { NextResponse } from "next/server"
import type { Prisma } from "@prisma/client"

import { auth } from "@/lib/auth"
import { prisma } from "@/lib/prisma"
import { getStripeClient } from "@/lib/stripe"
import { logStripeWebhookInfo } from "@/lib/stripe-webhook-observability"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/**
 * Re-reads the caller's OWN Stripe Connect account and records its capabilities. Signed-in users only, and only for
 * the account stored on their own profile (security fix 2026-12-01: the route was open and took any `accountId`, so
 * anyone could make Affisell query Stripe for arbitrary accounts and read back their transfer capability).
 */
export async function POST(req: Request) {
  const session = await auth()
  const userId = session?.user?.id
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })

  const body = (await req.json().catch(() => ({}))) as { accountId?: string }
  const own = await prisma.user.findUnique({ where: { id: userId }, select: { stripeAccountId: true } })
  const accountId = own?.stripeAccountId?.trim()
  if (!accountId) {
    return NextResponse.json({ error: "no_stripe_account" }, { status: 400 })
  }
  // The client may still send its accountId: it must be the caller's own.
  if (body.accountId?.trim() && body.accountId.trim() !== accountId) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 })
  }

  const stripe = getStripeClient()
  const account = await stripe.accounts.retrieve(accountId)
  const transfersActive = account.capabilities?.transfers === "active"

  let userUpdated = 0
  const capabilities = (account.capabilities ?? undefined) as Prisma.InputJsonValue | undefined
  if (transfersActive) {
    const result = await prisma.user.updateMany({
      where: { id: userId, stripeAccountId: accountId },
      data: {
        stripeOnboardedAt: new Date(),
        stripeCapabilities: capabilities,
      },
    })
    userUpdated = result.count
  } else {
    await prisma.user.updateMany({
      where: { id: userId, stripeAccountId: accountId },
      data: {
        stripeOnboardedAt: null,
        stripeCapabilities: capabilities,
      },
    })
  }

  logStripeWebhookInfo({
    metric: "refresh_onboarding",
    accountId,
    transfers: account.capabilities?.transfers ?? null,
    userUpdated,
  })

  return NextResponse.json({
    accountId,
    transfers: account.capabilities?.transfers ?? null,
    transfersActive,
    userUpdated,
  })
}
