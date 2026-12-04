import { NextRequest, NextResponse } from "next/server"
import { after } from "next/server"
import type Stripe from "stripe"

import { prisma } from "@/lib/prisma"
import { processStripeWebhookEvent } from "@/lib/stripe-webhook-processor"
import { eventModeMatchesKey, StripeModeMismatchError, stripeKeyModeOf } from "@/lib/stripe-mode"
import { isDuplicateWebhookRecord } from "@/lib/stripe-webhook-replay"
import { enqueueProcessTransfersJob } from "@/lib/transfers/enqueue-job"
import {
  captureStripeWebhookException,
  logStripeWebhookInfo,
} from "@/lib/stripe-webhook-observability"
import { getStripeClient } from "@/lib/stripe"
import { mustEnforceProductionSecrets } from "@/lib/require-production-secret"

/**
 * Stripe webhooks — Ghost stock re-vérif runs in `ensureMarketplaceCheckoutFulfilled`
 * (lib/marketplace-checkout-fulfill.ts) before order fulfill on checkout.session.completed.
 */

export const runtime = "nodejs"
/** Function budget (s): the platform default of 10s cut long webhook/analysis work mid-flight. */
export const maxDuration = 60
export const dynamic = "force-dynamic"
export const revalidate = 0

export async function POST(req: NextRequest) {
  const started = Date.now()
  let stripe: ReturnType<typeof getStripeClient>
  try {
    stripe = getStripeClient()
  } catch (err) {
    // Test / Live barrier (lib/stripe-mode.ts): an ambiguous or contradictory configuration processes nothing. 503 so
    // Stripe keeps the event and retries once the environment is fixed.
    if (err instanceof StripeModeMismatchError) {
      console.error("[stripe-webhook]", { result: "stripe_mode_refused", reason: err.message })
      return NextResponse.json({ error: "Stripe mode configuration refused" }, { status: 503 })
    }
    throw err
  }
  const signature = req.headers.get("stripe-signature")
  if (!signature) {
    return NextResponse.json({ error: "Missing stripe-signature header" }, { status: 400 })
  }

  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET?.trim() ?? ""
  const isDevFixture =
    process.env.NODE_ENV === "development" && signature === "test"
  if (!webhookSecret && !isDevFixture) {
    console.error("[stripe-webhook]", {
      result: "missing_secret",
      enforce: mustEnforceProductionSecrets(),
    })
    return NextResponse.json(
      { error: "STRIPE_WEBHOOK_SECRET is not configured" },
      { status: mustEnforceProductionSecrets() ? 503 : 500 }
    )
  }

  const body = await req.text()

  let event: Stripe.Event
  try {
    if (isDevFixture) {
      event = JSON.parse(body) as Stripe.Event
    } else {
      event = stripe.webhooks.constructEvent(body, signature, webhookSecret)
    }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Invalid webhook signature"
    return NextResponse.json({ error: message }, { status: 400 })
  }

  // Test / Live separation: an event is processed only by a key of the same mode (lib/stripe-mode.ts). A mismatch is a
  // misconfiguration (wrong signing secret or key): answer 503 so Stripe keeps retrying until it is fixed — the event
  // is neither lost nor processed against the wrong environment.
  if (!isDevFixture && !eventModeMatchesKey(event.livemode, stripeKeyModeOf(process.env.STRIPE_SECRET_KEY))) {
    console.error("[stripe-webhook]", {
      result: "mode_mismatch",
      eventId: event.id,
      type: event.type,
      eventLivemode: event.livemode,
      keyMode: stripeKeyModeOf(process.env.STRIPE_SECRET_KEY),
    })
    return NextResponse.json({ error: "Stripe event mode does not match this environment" }, { status: 503 })
  }

  const existing = await prisma.processedWebhook.findUnique({ where: { id: event.id } })
  if (existing && isDuplicateWebhookRecord(existing)) {
    logStripeWebhookInfo({
      level: "info",
      metric: "webhook_duplicate_early",
      eventId: event.id,
      type: event.type,
      orderId: existing.orderId,
      duration_ms: Date.now() - started,
    })
    return NextResponse.json(
      { received: true, duplicate: true, orderId: existing.orderId, status: existing.status },
      { status: 200 }
    )
  }

  try {
    const result = await processStripeWebhookEvent(event)

    if (
      event.type === "checkout.session.completed" &&
      (event.data.object as Stripe.Checkout.Session).mode === "payment" &&
      result.status !== "failed"
    ) {
      after(() => enqueueProcessTransfersJob())
    }

    logStripeWebhookInfo({
      level: "info",
      metric: "webhook_processed_sync",
      eventId: event.id,
      type: event.type,
      orderId: result.orderId,
      duplicate: result.duplicate,
      status: result.status,
      duration_ms: Date.now() - started,
    })

    if (result.status === "failed") {
      return NextResponse.json(
        { received: false, eventId: event.id, orderId: result.orderId, status: result.status },
        { status: 500 }
      )
    }

    return NextResponse.json(
      { received: true, eventId: event.id, orderId: result.orderId, status: result.status },
      { status: 200 }
    )
  } catch (error) {
    captureStripeWebhookException(error, {
      eventId: event.id,
      type: event.type,
      phase: "webhook_sync",
    })
    return NextResponse.json({ error: "Webhook processing failed" }, { status: 500 })
  }
}
