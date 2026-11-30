import { ensureCheckoutFulfilledForPaymentIntent } from "@/lib/marketplace-checkout-fulfill-before-settle"
import type { Prisma } from "@prisma/client"
import type Stripe from "stripe"
import StripeSdk from "stripe"

import { prisma } from "@/lib/prisma"
import {
  ensureMarketplaceCheckoutFulfilled,
  marketplaceCheckoutNeedsFulfillment,
} from "@/lib/marketplace-checkout-fulfill"
import {
  findOrderIdsForCheckoutSession,
  processMarketplaceCommissionForPaymentIntent,
} from "@/lib/stripe-marketplace-commission-split"
import { scheduleMarketplaceTransferAttempts } from "@/lib/transfers/schedule-from-checkout"
import { isDuplicateWebhookRecord, isReplayableWebhookRecord } from "@/lib/stripe-webhook-replay"
import { isInsufficientCapabilitiesError } from "@/lib/stripe-connect-transfer"
import {
  captureStripeWebhookException,
  logStripeWebhookError,
  logStripeWebhookInfo,
  stripeErrorFields,
} from "@/lib/stripe-webhook-observability"
import { getStripeClient } from "@/lib/stripe"
import { createBlindDropshipPaidNotifications } from "@/lib/blind-dropship-notifications"
import { handleStripeChargeRefunded } from "@/lib/stripe-charge-refunded"
import { handleStripeInvoicePaymentFailed } from "@/lib/stripe-invoice-payment-failed"
import {
  activateProFromCheckoutSession,
  deactivateProFromSubscription,
  syncProFromSubscriptionUpdate,
} from "@/lib/stripe-pro"
import {
  activateSponsorCampaignFromCheckout,
  isSponsorCheckoutSession,
} from "@/lib/sponsor/activate-sponsor-campaign"
import { inngest } from "@/inngest/client"
import { autoAcceptBaseLegalOnStripeKyc } from "@/lib/legal/stripe-kyc-legal-acceptance"

export type WebhookProcessResult = {
  orderId: string | null
  duplicate: boolean
  handled: boolean
  status?: string
  deferred?: boolean
}

type WebhookStatus = "success" | "failed" | "skipped"

async function syncUserCapabilitiesFromStripe(
  tx: Prisma.TransactionClient,
  stripeAccountId: string
) {
  const stripe = getStripeClient()
  const account = await stripe.accounts.retrieve(stripeAccountId)
  await tx.user.updateMany({
    where: { stripeAccountId },
    data: {
      stripeOnboardedAt: null,
      stripeCapabilities: account.capabilities as Prisma.InputJsonValue,
    },
  })
}

async function handleStripeTransferError(
  error: unknown,
  orderId: string | null,
  tx: Prisma.TransactionClient
) {
  const fields = stripeErrorFields(error)

  if (isInsufficientCapabilitiesError(error)) {
    const accountId = fields.accountId
    if (accountId) {
      await syncUserCapabilitiesFromStripe(tx, accountId)
    }
    logStripeWebhookError({
      level: "error",
      metric: "insufficient_capabilities_for_transfer",
      orderId,
      accountId: accountId ?? null,
      errorCode: "insufficient_capabilities_for_transfer",
      param: fields.param,
    })
    return
  }

  if (error instanceof Error && error.message.startsWith("AFFILIATE_ONBOARDING_REQUIRED:")) {
    const accountId = error.message.split(":")[1]?.trim()
    if (accountId) {
      await syncUserCapabilitiesFromStripe(tx, accountId)
    }
    logStripeWebhookError({
      level: "error",
      metric: "affiliate_onboarding_required",
      orderId,
      accountId: accountId ?? null,
    })
    return
  }

  if (error instanceof StripeSdk.errors.StripeError) {
    logStripeWebhookError({
      level: "error",
      metric: "stripe_error",
      orderId,
      errorCode: error.code ?? error.type,
      param: error.param ?? null,
      accountId: fields.accountId,
    })
    captureStripeWebhookException(error, { orderId, ...fields })
    return
  }

  captureStripeWebhookException(error, { orderId, phase: "webhook", ...fields })
}

async function processCheckoutSessionCompleted(
  event: Stripe.Event,
  tx: Prisma.TransactionClient
): Promise<{ orderId: string | null; status: WebhookStatus; error: string | null }> {
  const session = event.data.object as Stripe.Checkout.Session

  logStripeWebhookInfo({
    metric: "checkout.session.completed",
    eventId: event.id,
    sessionId: session.id,
    mode: session.mode,
    payment_status: session.payment_status,
    metadata: session.metadata,
  })

  if (session.mode === "subscription" && session.payment_status === "paid") {
    const { activateRadarFromCheckoutSession } = await import("@/lib/stripe-radar")
    const radarResult = await activateRadarFromCheckoutSession(session)
    if (radarResult.activated) {
      console.log("[radar-paywall]", {
        sessionId: session.id,
        activated: true,
        plan: radarResult.plan,
      })
      return { orderId: session.metadata?.orderId ?? null, status: "success", error: null }
    }

    const { activateGrowthFromCheckoutSession } = await import("@/lib/stripe-growth")
    const growthResult = await activateGrowthFromCheckoutSession(session)
    if (growthResult.activated) {
      console.log("[growth-paywall]", {
        sessionId: session.id,
        activated: true,
        plan: growthResult.plan,
      })
      return { orderId: session.metadata?.orderId ?? null, status: "success", error: null }
    }

    const proResult = await activateProFromCheckoutSession(session)
    console.log("[video-paywall]", {
      sessionId: session.id,
      activated: proResult.activated,
      reason: proResult.activated ? null : proResult.reason,
      radarSkip: radarResult.reason,
      growthSkip: growthResult.reason,
    })
    return { orderId: session.metadata?.orderId ?? null, status: "success", error: null }
  }

  if (session.mode === "payment" && session.payment_status === "paid" && isSponsorCheckoutSession(session)) {
    await activateSponsorCampaignFromCheckout(session, tx)
    return { orderId: null, status: "success", error: null }
  }

  if (session.mode === "payment" && session.payment_status === "paid") {
    const orderIds = await findOrderIdsForCheckoutSession(session.id)
    if (orderIds.length === 0) {
      logStripeWebhookError({
        metric: "checkout_orders_not_found",
        eventId: event.id,
        sessionId: session.id,
      })
      return { orderId: null, status: "skipped", error: "orders_not_found" }
    }

    const checkoutStarted = Date.now()
    let primaryOrderId = orderIds[0]!
    let scheduledAny = false
    let lastReason: string | null = null

    try {
      for (const orderId of orderIds) {
        const scheduled = await scheduleMarketplaceTransferAttempts(session, orderId, tx)
        if (scheduled.scheduled) {
          scheduledAny = true
          primaryOrderId = orderId
        } else {
          lastReason = scheduled.reason ?? null
          if (scheduled.reason === "already_settled") {
            scheduledAny = true
            primaryOrderId = orderId
          }
        }
      }

      if (!scheduledAny) {
        logStripeWebhookInfo({
          metric: "checkout_transfers_not_scheduled",
          orderId: primaryOrderId,
          orderCount: orderIds.length,
          reason: lastReason,
        })
        return {
          orderId: primaryOrderId,
          status: "success",
          error: lastReason,
        }
      }

      logStripeWebhookInfo({
        level: "info",
        metric: "webhook_checkout_completed",
        orderId: primaryOrderId,
        orderCount: orderIds.length,
        duration_ms: Date.now() - checkoutStarted,
        supplierTransferId: null,
        affiliateTransferId: null,
        phase: "scheduled",
      })

      return { orderId: primaryOrderId, status: "success", error: null }
    } catch (error) {
      await handleStripeTransferError(error, primaryOrderId, tx)
      const msg = error instanceof Error ? error.message : String(error)
      return { orderId: primaryOrderId, status: "failed", error: msg }
    }
  }

  return { orderId: null, status: "skipped", error: null }
}

async function dispatchStripeEvent(
  event: Stripe.Event,
  tx: Prisma.TransactionClient
): Promise<{ orderId: string | null; status: WebhookStatus; error: string | null }> {
  switch (event.type) {
    case "checkout.session.completed":
      return processCheckoutSessionCompleted(event, tx)
    case "customer.subscription.updated":
    case "customer.subscription.deleted": {
      // Both events are applied from the subscription's CURRENT state at Stripe (lib/subscription-state.ts): a delayed
      // "updated: active" arriving after "deleted" can no longer re-grant a cancelled plan, and a repeated or
      // concurrent delivery converges on the same result.
      // Serialised per subscription for the rest of this transaction: two deliveries for the same subscription can no
      // longer read Stripe in one order and write in the other (read "active" → a "deleted" reads and removes → the
      // first one re-grants).
      const { lockSubscription } = await import("@/lib/subscription-state")
      await lockSubscription(tx, (event.data.object as Stripe.Subscription).id)
      await applySubscriptionEventFromCurrentState(event)
      return { orderId: null, status: "success", error: null }
    }
    case "invoice.payment_failed": {
      await handleStripeInvoicePaymentFailed(event.data.object as Stripe.Invoice)
      return { orderId: null, status: "success", error: null }
    }
    case "charge.refunded": {
      await handleStripeChargeRefunded(event.data.object as Stripe.Charge)
      return { orderId: null, status: "success", error: null }
    }
    case "charge.dispute.created":
    case "charge.dispute.updated":
    case "charge.dispute.closed":
    case "charge.dispute.funds_withdrawn":
    case "charge.dispute.funds_reinstated": {
      // Finalisation master doc, D7. Handled by the dispute's status (see lib/stripe-dispute.ts): an open dispute HOLDS
      // every payout of the charge, a lost one is applied with the refund mechanisms.
      const { processStripeDisputeEvent } = await import("@/lib/stripe-dispute")
      return processStripeDisputeEvent(event, tx)
    }
    case "checkout.session.expired": {
      const { handleStripeCheckoutSessionExpired } = await import(
        "@/lib/stripe-checkout-session-expired"
      )
      await handleStripeCheckoutSessionExpired(event.data.object as Stripe.Checkout.Session)
      return { orderId: null, status: "success", error: null }
    }
    case "payment_intent.succeeded": {
      const pi = event.data.object as Stripe.PaymentIntent
      const blindId = pi.metadata?.blindDropshipOrderId?.trim()
      if (!blindId || pi.metadata?.flow !== "blind_dropship") {
        try {
          const { triggerAutoBuyForPaymentIntent } = await import("@/lib/fulfillment/auto-buy")
          await triggerAutoBuyForPaymentIntent(pi)
        } catch (e) {
          logStripeWebhookError({
            metric: "auto_buy_payment_intent_trigger_failed",
            paymentIntentId: pi.id,
          })
          captureStripeWebhookException(e, { paymentIntentId: pi.id })
        }
        try {
          await processMarketplaceCommissionForPaymentIntent(pi)
        } catch (error) {
          await handleStripeTransferError(error, null, tx)
          return {
            orderId: null,
            status: "failed",
            error: error instanceof Error ? error.message : String(error),
          }
        }
      } else {
        const paid = Math.round(pi.amount_received ?? pi.amount ?? 0)
        const order = await tx.blindDropshipOrder.findUnique({ where: { id: blindId } })
        if (order && order.status === "pending_payment" && paid >= order.totalPaidCents - 1) {
          await tx.blindDropshipOrder.update({
            where: { id: blindId },
            data: { status: "paid" },
          })
          try {
            await createBlindDropshipPaidNotifications(blindId)
          } catch (e) {
            logStripeWebhookError({ metric: "blind_dropship_notifications_failed", blindId })
            captureStripeWebhookException(e, { blindId })
          }
          try {
            await inngest.send({ name: "blind/order.fulfill", data: { orderId: blindId } })
          } catch (e) {
            logStripeWebhookError({ metric: "blind_dropship_inngest_failed", blindId })
            captureStripeWebhookException(e, { blindId })
          }
        }
      }
      return { orderId: null, status: "success", error: null }
    }
    case "account.updated": {
      const account = event.data.object as Stripe.Account
      await autoAcceptBaseLegalOnStripeKyc(account, tx)
      try {
        const { handleSupplierKycTransfersActive } = await import(
          "@/lib/emails/supplier-kyc-webhook"
        )
        await handleSupplierKycTransfersActive(account)
      } catch (error) {
        logStripeWebhookError({
          metric: "supplier_kyc_day0_email_failed",
          stripeAccountId: account.id,
        })
        captureStripeWebhookException(error, { stripeAccountId: account.id })
      }
      return { orderId: null, status: "success", error: null }
    }
    default:
      return { orderId: null, status: "skipped", error: null }
  }
}

export async function processStripeWebhookEvent(event: Stripe.Event): Promise<WebhookProcessResult> {
  if (event.type === "payment_intent.succeeded") {
    // Outside the DB transaction below (see helper): never let a long fulfilment expire the webhook's transaction.
    await ensureCheckoutFulfilledForPaymentIntent(event.data.object as Stripe.PaymentIntent)
  }

  if (event.type === "checkout.session.completed") {
    const session = event.data.object as Stripe.Checkout.Session
    if (session.mode === "payment" && session.payment_status === "paid") {
      if (await marketplaceCheckoutNeedsFulfillment(session.id)) {
        await ensureMarketplaceCheckoutFulfilled(session)
      } else {
        logStripeWebhookInfo({
          metric: "checkout_fulfill_skipped_already_paid",
          sessionId: session.id,
        })
      }
    }
  }

  const existing = await prisma.processedWebhook.findUnique({ where: { id: event.id } })
  if (existing && isDuplicateWebhookRecord(existing)) {
    logStripeWebhookInfo({
      level: "info",
      metric: "webhook_duplicate",
      eventId: event.id,
      type: event.type,
      orderId: existing.orderId,
    })
    return {
      orderId: existing.orderId,
      duplicate: true,
      handled: true,
      status: existing.status as WebhookStatus,
    }
  }
  if (isReplayableWebhookRecord(existing)) {
    logStripeWebhookInfo({ metric: "webhook_replay_failed_event", eventId: event.id, type: event.type })
  }

  let orderId: string | null = null
  let status: WebhookStatus = "skipped"
  let error: string | null = null

  try {
    await prisma.$transaction(
      async (tx) => {
        const race = await tx.processedWebhook.findUnique({ where: { id: event.id } })
        if (race && isDuplicateWebhookRecord(race)) {
          status = race.status as WebhookStatus
          orderId = race.orderId
          return
        }
        if (race && isReplayableWebhookRecord(race)) {
          // Replay of a previously failed event: claim the row (row lock) so two concurrent Stripe retries can not
          // both process it. The loser sees a non-"failed" status after the winner commits and treats it as a duplicate.
          const claimed = await tx.processedWebhook.updateMany({
            where: { id: event.id, status: "failed" },
            data: { status: "processing", error: null },
          })
          if (claimed.count !== 1) {
            status = "skipped"
            orderId = race.orderId
            return
          }
        }

        try {
          const outcome = await dispatchStripeEvent(event, tx)
          orderId = outcome.orderId
          status = outcome.status
          error = outcome.error
        } catch (err) {
          status = "failed"
          error = err instanceof Error ? err.message : String(err)
          await handleStripeTransferError(err, orderId, tx)
        } finally {
          // upsert: creates the row on first processing, updates the claimed "failed" row on a replay.
          await tx.processedWebhook.upsert({
            where: { id: event.id },
            create: { id: event.id, orderId, status, error },
            update: { orderId, status, error },
          })
        }
      },
      { timeout: 25_000 }
    )
  } catch (err) {
    const code =
      typeof err === "object" && err !== null && "code" in err
        ? String((err as { code: string }).code)
        : ""
    if (code === "P2002") {
      logStripeWebhookInfo({ metric: "webhook_duplicate_race", eventId: event.id })
      return { orderId: null, duplicate: true, handled: true }
    }
    captureStripeWebhookException(err, { eventId: event.id, type: event.type })
    try {
      await prisma.processedWebhook.upsert({
        where: { id: event.id },
        create: {
          id: event.id,
          orderId,
          status: "failed",
          error: err instanceof Error ? err.message : String(err),
        },
        update: { orderId, status: "failed", error: err instanceof Error ? err.message : String(err) },
      })
    } catch {
      // race: already recorded
    }
    return { orderId, duplicate: false, handled: true, status: "failed" }
  }

  logStripeWebhookInfo({
    level: "info",
    metric: "webhook_processed",
    eventId: event.id,
    orderId,
    status,
  })

  return { orderId, duplicate: false, handled: true, status }
}

/** See lib/subscription-state.ts. Exported for tests (`retrieve` / `listByCustomer` replace the Stripe calls). */
export async function applySubscriptionEventFromCurrentState(
  event: Stripe.Event,
  retrieve?: (id: string) => Promise<Stripe.Subscription>,
  listByCustomer?: (customerId: string) => Promise<Stripe.Subscription[]>,
): Promise<"grant_or_refresh" | "remove"> {
  const { decideSubscriptionTransition, logSubscriptionTransition, readCurrentSubscription, otherEntitlingSubscription } =
    await import("@/lib/subscription-state")
  const eventSub = event.data.object as Stripe.Subscription
  const read = retrieve ?? ((id: string) => getStripeClient().subscriptions.retrieve(id))
  const list =
    listByCustomer ??
    (async (customerId: string) => {
      const out: Stripe.Subscription[] = []
      for await (const s of getStripeClient().subscriptions.list({ customer: customerId, status: "all", limit: 100 })) {
        out.push(s)
      }
      return out
    })
  const current = await readCurrentSubscription(eventSub.id, read)
  const transition = decideSubscriptionTransition(current)
  logSubscriptionTransition({
    eventId: event.id,
    eventType: event.type,
    subscriptionId: eventSub.id,
    eventStatus: eventSub.status ?? null,
    current,
    transition,
  })
  const { syncRadarFromSubscription, deactivateRadarFromSubscription, subscriptionHasRadarPrice } = await import(
    "@/lib/stripe-radar"
  )
  const { syncGrowthFromSubscription, deactivateGrowthFromSubscription, subscriptionHasGrowthPrice } = await import(
    "@/lib/stripe-growth"
  )
  const { subscriptionHasProPrice } = await import("@/lib/stripe-pro")
  if (transition === "grant_or_refresh" && current.kind === "current") {
    const sub = current.subscription
    await syncRadarFromSubscription(sub)
    await syncGrowthFromSubscription(sub)
    await syncProFromSubscriptionUpdate(sub)
    return transition
  }

  // Removal uses the freshest copy available (price ids identify which plan to remove). The deactivators match a user
  // by CUSTOMER as well as by subscription id (Pro and Radar even share one stored subscription id), so an old,
  // cancelled subscription would otherwise strip the plan a customer pays for NOW through a newer one (cancel then
  // resubscribe; any late or replayed event of the old one). Before removing a plan, ask Stripe whether this customer
  // still holds another entitling subscription to it: if so, re-apply THAT one instead — the stored state converges on
  // what the customer currently pays for. A failed lookup throws (webhook failed, Stripe retries): removing a paid
  // plan on a guess is worse than acting later.
  const sub = current.kind === "current" ? current.subscription : eventSub
  const customerId = typeof sub.customer === "string" ? sub.customer : (sub.customer?.id ?? null)
  const families = [
    { name: "radar", has: subscriptionHasRadarPrice, off: deactivateRadarFromSubscription, on: syncRadarFromSubscription },
    { name: "growth", has: subscriptionHasGrowthPrice, off: deactivateGrowthFromSubscription, on: syncGrowthFromSubscription },
    { name: "pro", has: subscriptionHasProPrice, off: deactivateProFromSubscription, on: syncProFromSubscriptionUpdate },
  ] as const
  const relevant = families.filter((f) => f.has(sub))
  // Listed only when this subscription carries a plan price at all (one Stripe call on a removal, none otherwise).
  const others = customerId && relevant.length > 0 ? (await list(customerId)).filter((s) => s.id !== sub.id) : []
  for (const f of families) {
    const keep = f.has(sub) ? otherEntitlingSubscription(others, f.has) : null
    if (keep) {
      console.log("[subscription-state]", {
        eventId: event.id,
        subscriptionId: sub.id,
        family: f.name,
        result: "kept_by_other_subscription",
        keptBy: keep.id,
      })
      await f.on(keep)
    } else {
      await f.off(sub)
    }
  }
  return transition
}
